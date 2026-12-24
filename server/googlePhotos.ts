import type { Hono } from 'hono';
import { randomToken } from './auth';
import type { AppEnv, Database } from './db';
import type { GoogleFetch } from './drive';
import {
  boundStateHash,
  createNativeOAuthLaunchUrl,
  fetchWithTimeout,
  isBearerRequest,
  parseSafeHttpsUrl,
  redeemNativeOAuthLaunchTicket,
  setOAuthBindingCookie,
  streamBoundedMedia,
  takeOAuthBindingCookie,
} from './integrationUtils';

/**
 * Official Google Photos Picker API integration (`photospicker.mediaitems.readonly`).
 * Reuses the app's Google OAuth client so users pick photos and videos directly without exporting Takeout ZIPs.
 */

export const PHOTOS_PICKER_SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const PROVIDER = 'google_photos';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PICKER_API = 'https://photospicker.googleapis.com/v1';
const STATE_TTL = 15 * 60_000;
const EARLY_REFRESH_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_LIST_PAGES_PER_POLL = 5;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{4,160}$/;
const PHOTOS_CDN_HOST = /^lh\d+\.googleusercontent\.com$/;
const VIDEO_REDIRECT_HOST = /^[a-z0-9-]+\.googlevideo\.com$/;

export interface GooglePickedItem {
  id: string;
  baseUrl: string;
  mimeType: string;
  filename: string;
  createTime: string | null;
  width: number | null;
  height: number | null;
  type: 'PHOTO' | 'VIDEO';
}

function redirectUriFor(reqUrl: string): string {
  return `${new URL(reqUrl).origin}/api/integrations/google-photos/callback`;
}

function emailFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null;
  try {
    const rawPart = idToken.split('.')[1];
    if (!rawPart) return null;
    const base64 = rawPart.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as { email?: unknown };
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

/**
 * Strict allowlist for initial Google Photos Picker `baseUrl` (which receives the OAuth Bearer token):
 * restricts to `lh*.googleusercontent.com` only, blocking attacker-controllable `*.bc.googleusercontent.com` VMs.
 */
export function isAllowedGooglePhotosUrl(raw: string): boolean {
  const u = parseSafeHttpsUrl(raw);
  if (!u || u.search || u.hash) return false;
  return PHOTOS_CDN_HOST.test(u.hostname.toLowerCase());
}

/** Strict allowlist for unauthenticated redirect hops after the initial Photos CDN response. */
export function isAllowedGooglePhotosRedirectUrl(raw: string, base: string): boolean {
  const u = parseSafeHttpsUrl(raw, base);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  return PHOTOS_CDN_HOST.test(host) || host === 'video-downloads.googleusercontent.com' || VIDEO_REDIRECT_HOST.test(host);
}

function buildDownloadUrl(baseUrl: string, isVideo: boolean): string | null {
  const u = parseSafeHttpsUrl(baseUrl);
  if (!u || u.search || u.hash || !PHOTOS_CDN_HOST.test(u.hostname.toLowerCase())) return null;
  const suffix = isVideo ? '=dv' : '=d';
  if (!u.pathname.endsWith('=d') && !u.pathname.endsWith('=dv')) {
    u.pathname += suffix;
  }
  return u.toString();
}

function mapGoogleStatus(status: number): 404 | 409 | 429 | 502 {
  if (status === 401 || status === 403) return 409;
  if (status === 404) return 404;
  if (status === 429) return 429;
  return 502;
}

type PhotosTokenResult =
  | { ok: true; token: string }
  | { ok: false; status: 409 | 429 | 502; error: string; code?: string };

async function getValidAccessToken(
  db: Database,
  fetcher: GoogleFetch,
  clientId: string,
  clientSecret: string,
  userId: string,
  now: number,
  failedToken?: string,
): Promise<PhotosTokenResult> {
  const row = await db
    .prepare(
      `SELECT access_token, refresh_token, access_expires_at FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
    .bind(userId, PROVIDER)
    .first<{ access_token: string; refresh_token: string | null; access_expires_at: number | null }>();
  if (!row) return { ok: false, status: 409, error: 'Reconnect Google Photos to continue', code: 'gphotos_auth_expired' };
  if (row.access_token !== failedToken && row.access_expires_at && row.access_expires_at > now + EARLY_REFRESH_MS) {
    return { ok: true, token: row.access_token };
  }
  if (!row.refresh_token) {
    await db
      .prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ? AND access_token = ?`)
      .bind(userId, PROVIDER, row.access_token)
      .run();
    return { ok: false, status: 409, error: 'Reconnect Google Photos to continue', code: 'gphotos_auth_expired' };
  }

  const res = await fetchWithTimeout(fetcher, TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token',
    }),
  }).catch(() => null);
  if (!res) return { ok: false, status: 502, error: 'Could not reach Google to refresh authorization' };
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant') {
      await db
        .prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ? AND refresh_token = ?`)
        .bind(userId, PROVIDER, row.refresh_token)
        .run();
      return { ok: false, status: 409, error: 'Reconnect Google Photos to continue', code: 'gphotos_auth_expired' };
    }
    if (res.status === 429) return { ok: false, status: 429, error: 'Google Photos rate limit reached. Try again in a moment.' };
    return { ok: false, status: 502, error: 'Refreshing Google Photos authorization failed' };
  }
  const expiresAt = now + (data.expires_in ?? 3600) * 1000;
  await db
    .prepare(
      `UPDATE user_integrations SET access_token = ?, access_expires_at = ? WHERE user_id = ? AND provider = ? AND refresh_token = ?`,
    )
    .bind(data.access_token, expiresAt, userId, PROVIDER, row.refresh_token)
    .run();
  return { ok: true, token: data.access_token };
}

async function fetchPhotosWithRetry(
  db: Database,
  fetcher: GoogleFetch,
  clientId: string,
  clientSecret: string,
  userId: string,
  now: number,
  url: string,
  init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {},
  timeoutMs?: number,
): Promise<{ ok: true; res: Response } | { ok: false; status: 409 | 429 | 502; error: string; code?: string }> {
  const first = await getValidAccessToken(db, fetcher, clientId, clientSecret, userId, now);
  if (!first.ok) return first;
  const send = (token: string) =>
    fetchWithTimeout(
      fetcher,
      url,
      { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } },
      timeoutMs,
    ).catch(() => null);
  let res = await send(first.token);
  if (!res) return { ok: false, status: 502, error: 'Could not reach Google Photos' };
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined);
    const refreshed = await getValidAccessToken(db, fetcher, clientId, clientSecret, userId, now, first.token);
    if (!refreshed.ok) return refreshed;
    res = await send(refreshed.token);
    if (!res) return { ok: false, status: 502, error: 'Could not reach Google Photos' };
  }
  return { ok: true, res };
}

function googlePhotosAuthUrl(reqUrl: string, clientId: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUriFor(reqUrl),
    response_type: 'code',
    scope: `openid email ${PHOTOS_PICKER_SCOPE}`,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Public Google Photos OAuth launch & callback routes (mounted before session auth). */
export function googlePhotosPublicRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/google-photos/launch', async (c) =>
    redeemNativeOAuthLaunchTicket(
      c,
      PROVIDER,
      STATE_TTL,
      now(),
      (state) => {
        const clientId = c.env.GOOGLE_CLIENT_ID;
        const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
        return clientId && clientSecret ? googlePhotosAuthUrl(c.req.url, clientId, state) : null;
      },
      '/settings/data?gphotos=error',
    ),
  );

  app.get('/integrations/google-photos/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const error = c.req.query('error');
    const nonce = takeOAuthBindingCookie(c, PROVIDER);

    if (state && nonce) {
      const stateHash = await boundStateHash(state, nonce);
      const row = await c.env.DB.prepare(
        `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
      )
        .bind(stateHash, PROVIDER)
        .first<{ user_id: string; expires_at: number }>();

      const clientId = c.env.GOOGLE_CLIENT_ID;
      const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
      if (error || !code || !clientId || !clientSecret || !row || row.expires_at < now()) {
        return c.redirect('/settings/data?gphotos=error');
      }

      const res = await fetchWithTimeout(fetcher, TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUriFor(c.req.url),
          grant_type: 'authorization_code',
        }),
      }).catch(() => null);
      if (!res) return c.redirect('/settings/data?gphotos=error');

      const tokens = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        id_token?: string;
      };
      if (!res.ok || !tokens.access_token || !tokens.scope?.split(' ').includes(PHOTOS_PICKER_SCOPE)) {
        return c.redirect('/settings/data?gphotos=error');
      }

      const at = now();
      const email = emailFromIdToken(tokens.id_token);
      await c.env.DB.prepare(
        `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, connected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, provider) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = CASE
             WHEN excluded.refresh_token IS NOT NULL THEN excluded.refresh_token
             WHEN excluded.account_label IS NOT NULL AND excluded.account_label = user_integrations.account_label THEN user_integrations.refresh_token
             ELSE NULL
           END,
           access_expires_at = excluded.access_expires_at,
           account_label = COALESCE(excluded.account_label, user_integrations.account_label),
           connected_at = excluded.connected_at`,
      )
        .bind(
          row.user_id,
          PROVIDER,
          tokens.access_token,
          tokens.refresh_token ?? null,
          at + (tokens.expires_in ?? 3600) * 1000,
          email,
          at,
        )
        .run();

      return c.redirect('/settings/data?gphotos=connected');
    }

    return c.redirect('/settings/data?gphotos=error');
  });
}

/** Authenticated Google Photos Picker API routes. */
export function googlePhotosSessionRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/google-photos/status', async (c) => {
    const row = await c.env.DB.prepare(
      `SELECT account_label FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
      .bind(c.get('user').id, PROVIDER)
      .first<{ account_label: string | null }>();
    return c.json({
      connected: !!row,
      email: row?.account_label ?? null,
      configured: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET),
    });
  });

  app.post('/integrations/google-photos/connect', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Photos is not configured on this server' }, 501);
    const userId = c.get('user').id;
    if (isBearerRequest(c)) {
      const url = await createNativeOAuthLaunchUrl(
        c.env.DB,
        c.req.url,
        userId,
        PROVIDER,
        'google-photos/launch',
        now(),
      );
      return c.json({ url });
    }
    const state = randomToken();
    const nonce = randomToken();
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM integration_states WHERE user_id = ? AND provider = ?`).bind(userId, PROVIDER),
      c.env.DB.prepare(`INSERT INTO integration_states (state_hash, user_id, provider, expires_at) VALUES (?, ?, ?, ?)`).bind(
        await boundStateHash(state, nonce),
        userId,
        PROVIDER,
        now() + STATE_TTL,
      ),
    ]);
    setOAuthBindingCookie(c, PROVIDER, nonce, Math.round(STATE_TTL / 1000));
    return c.json({ url: googlePhotosAuthUrl(c.req.url, clientId, state) });
  });

  app.delete('/integrations/google-photos', async (c) => {
    const row = await c.env.DB.prepare(
      `DELETE FROM user_integrations WHERE user_id = ? AND provider = ? RETURNING refresh_token`,
    )
      .bind(c.get('user').id, PROVIDER)
      .first<{ refresh_token: string | null }>();
    if (row?.refresh_token) {
      const revokeRes = await fetchWithTimeout(
        fetcher,
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(row.refresh_token)}`,
        { method: 'POST' },
      ).catch(() => null);
      await revokeRes?.body?.cancel().catch(() => undefined);
    }
    return c.json({ ok: true as const });
  });

  app.post('/integrations/google-photos/session', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Photos is not configured on this server' }, 501);
    const fetched = await fetchPhotosWithRetry(
      c.env.DB,
      fetcher,
      clientId,
      clientSecret,
      c.get('user').id,
      now(),
      `${PICKER_API}/sessions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    if (!fetched.ok) return c.json({ error: fetched.error, ...(fetched.code ? { code: fetched.code } : {}) }, fetched.status);
    const res = fetched.res;
    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      pickerUri?: string;
      pollingConfig?: { pollInterval?: string };
    };
    if (!res.ok || !data.id || !data.pickerUri) {
      return c.json({ error: 'Could not start Google Photos picker session' }, mapGoogleStatus(res.status));
    }
    const pollSec = Number((data.pollingConfig?.pollInterval ?? '3s').replace(/s$/, ''));
    return c.json({
      id: data.id,
      pickerUri: data.pickerUri,
      pollingIntervalMs: Number.isFinite(pollSec) && pollSec >= 1 ? Math.round(pollSec * 1000) : 3000,
    });
  });

  app.get('/integrations/google-photos/session/:id', async (c) => {
    const sessionId = c.req.param('id');
    if (!SESSION_ID_RE.test(sessionId)) return c.json({ error: 'Invalid session ID' }, 400);
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Photos is not configured' }, 501);
    const userId = c.get('user').id;

    let pageToken = (c.req.query('pageToken') ?? '').trim() || undefined;
    if (!pageToken) {
      const sFetched = await fetchPhotosWithRetry(
        c.env.DB,
        fetcher,
        clientId,
        clientSecret,
        userId,
        now(),
        `${PICKER_API}/sessions/${encodeURIComponent(sessionId)}`,
      );
      if (!sFetched.ok) return c.json({ error: sFetched.error, ...(sFetched.code ? { code: sFetched.code } : {}) }, sFetched.status);
      const sRes = sFetched.res;
      if (!sRes.ok) {
        await sRes.body?.cancel().catch(() => undefined);
        return c.json(
          { error: sRes.status === 404 ? 'Picker session expired or not found' : 'Could not check Google Photos picker session' },
          mapGoogleStatus(sRes.status),
        );
      }
      const session = (await sRes.json().catch(() => ({}))) as { mediaItemsSet?: boolean };
      if (!session.mediaItemsSet) return c.json({ ready: false, items: [] as GooglePickedItem[], nextPageToken: null });
    }

    const items: GooglePickedItem[] = [];
    for (let page = 0; page < MAX_LIST_PAGES_PER_POLL; page++) {
      const qs = new URLSearchParams({ sessionId, pageSize: '100', ...(pageToken ? { pageToken } : {}) });
      const listFetched = await fetchPhotosWithRetry(
        c.env.DB,
        fetcher,
        clientId,
        clientSecret,
        userId,
        now(),
        `${PICKER_API}/mediaItems?${qs}`,
      );
      if (!listFetched.ok) return c.json({ error: listFetched.error, ...(listFetched.code ? { code: listFetched.code } : {}) }, listFetched.status);
      const listRes = listFetched.res;
      if (!listRes.ok) {
        await listRes.body?.cancel().catch(() => undefined);
        return c.json({ error: 'Could not list selected Google Photos items' }, mapGoogleStatus(listRes.status));
      }
      const body = (await listRes.json().catch(() => ({}))) as {
        mediaItems?: {
          id?: string;
          createTime?: string;
          type?: string;
          mediaFile?: {
            baseUrl?: string;
            mimeType?: string;
            filename?: string;
            mediaFileMetadata?: { width?: number; height?: number };
          };
        }[];
        nextPageToken?: string;
      };
      for (const m of body.mediaItems ?? []) {
        const baseUrl = m.mediaFile?.baseUrl;
        if (!m.id || !baseUrl || !isAllowedGooglePhotosUrl(baseUrl)) continue;
        const isVideo = m.type === 'VIDEO';
        items.push({
          id: m.id,
          baseUrl,
          mimeType: m.mediaFile?.mimeType || (isVideo ? 'video/mp4' : 'image/jpeg'),
          filename: m.mediaFile?.filename || `${m.id}.${isVideo ? 'mp4' : 'jpg'}`,
          createTime: m.createTime ?? null,
          width: m.mediaFile?.mediaFileMetadata?.width ?? null,
          height: m.mediaFile?.mediaFileMetadata?.height ?? null,
          type: isVideo ? 'VIDEO' : 'PHOTO',
        });
      }
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }

    return c.json({ ready: true, items, nextPageToken: pageToken ?? null });
  });

  app.delete('/integrations/google-photos/session/:id', async (c) => {
    const sessionId = c.req.param('id');
    if (!SESSION_ID_RE.test(sessionId)) return c.json({ error: 'Invalid session ID' }, 400);
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ ok: true as const });
    const tok = await getValidAccessToken(c.env.DB, fetcher, clientId, clientSecret, c.get('user').id, now());
    if (tok.ok) {
      const delRes = await fetchWithTimeout(fetcher, `${PICKER_API}/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tok.token}` },
      }).catch(() => null);
      await delRes?.body?.cancel().catch(() => undefined);
    }
    return c.json({ ok: true as const });
  });

  app.post('/integrations/google-photos/download', async (c) => {
    const body = await c.req.json<{ baseUrl?: unknown; type?: unknown }>().catch(() => null);
    const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const isVideo = body?.type === 'VIDEO';
    const initialTarget = buildDownloadUrl(baseUrl, isVideo);
    if (!initialTarget) return c.json({ error: 'Invalid Google Photos media URL' }, 400);

    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Photos is not configured' }, 501);
    const userId = c.get('user').id;

    let target = initialTarget;
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      let r: Response | null;
      if (hop === 0) {
        const fetched = await fetchPhotosWithRetry(
          c.env.DB,
          fetcher,
          clientId,
          clientSecret,
          userId,
          now(),
          target,
          { redirect: 'manual' },
          60_000,
        );
        if (!fetched.ok) return c.json({ error: fetched.error, ...(fetched.code ? { code: fetched.code } : {}) }, fetched.status);
        r = fetched.res;
      } else {
        r = await fetchWithTimeout(fetcher, target, { redirect: 'manual' }, 60_000).catch(() => null);
      }
      if (!r) break;
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        await r.body?.cancel().catch(() => undefined);
        if (!loc || !isAllowedGooglePhotosRedirectUrl(loc, target)) {
          return c.json({ error: 'Blocked unsafe redirect' }, 400);
        }
        target = new URL(loc, target).toString();
        continue;
      }
      res = r;
      break;
    }

    if (!res?.ok) {
      await res?.body?.cancel().catch(() => undefined);
      return c.json({ error: 'Could not download media from Google Photos' }, res ? mapGoogleStatus(res.status) : 502);
    }

    return streamBoundedMedia(res, MAX_DOWNLOAD_BYTES, isVideo ? 'video/mp4' : 'image/jpeg');
  });
}
