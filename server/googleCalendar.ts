import type { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import type { CalendarEvent } from '../src/domain/calendarImport';
import { randomToken, resolveSessions } from './auth';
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
  takeOAuthBindingCookie,
} from './integrationUtils';
import { isPublicWebUrl } from './unfurl';

/**
 * Google Calendar (`calendar.readonly`) + SSRF-hardened `.ics` / `webcal://` feed sync routes.
 * Reuses the existing Google OAuth client (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) and
 * `user_integrations` / `integration_states` tables with zero additional migrations.
 *
 * Security note: In Cloudflare Workers, platform egress blocks internal/private IP connections even on DNS
 * rebinding; `isPublicHostname` additionally blocks localhost, reserved private suffixes, and raw IP literals.
 */

export const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const PROVIDER = 'google_calendar';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const STATE_TTL = 15 * 60_000;
const EARLY_REFRESH_MS = 60_000;
const MAX_ICS_BYTES = 5 * 1024 * 1024;
const MAX_FEED_URL_LEN = 2048;
const MAX_EVENTS_PER_PULL = 1000;
const MAX_PULL_PAGES = 10;
const IANA_TZ_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,2}$/;

export interface GoogleCalendarItem {
  id: string;
  summary: string;
  primary: boolean;
  backgroundColor: string | null;
  timeZone: string | null;
  accessRole: string;
}

export type PulledCalendarEvent = CalendarEvent;

function redirectUriFor(reqUrl: string): string {
  return `${new URL(reqUrl).origin}/api/integrations/google-calendar/callback`;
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

function mapGoogleStatus(status: number): 404 | 409 | 429 | 502 {
  if (status === 401 || status === 403) return 409;
  if (status === 404) return 404;
  if (status === 429) return 429;
  return 502;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function parseGoogleDateTime(raw: string): { date: string; time: string | null } | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(raw.trim());
  if (!m) return null;
  return { date: m[1], time: m[2] ?? null };
}

/**
 * Normalizes a Google Calendar API event into our cross-platform `CalendarEvent` shape.
 * Uses `raw.id` as `uid` because with `singleEvents=true` all expanded recurring instances share one `iCalUID`
 * while `raw.id` is unique per occurrence and always present on `status: 'cancelled'` stubs.
 */
export function normalizeGoogleCalendarEvent(raw: Record<string, unknown>): CalendarEvent | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const uid = id;
  const cancelled = raw.status === 'cancelled';
  const summary = (typeof raw.summary === 'string' ? raw.summary.trim() : '') || '(No title)';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const location = typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim() : null;
  const htmlLink =
    typeof raw.htmlLink === 'string' && /^https?:\/\//i.test(raw.htmlLink.trim()) ? raw.htmlLink.trim() : null;

  const startObj = raw.start && typeof raw.start === 'object' ? (raw.start as Record<string, unknown>) : null;
  const endObj = raw.end && typeof raw.end === 'object' ? (raw.end as Record<string, unknown>) : null;

  let startDate = '';
  let startTime: string | null = null;
  let endDate = '';
  let endTime: string | null = null;
  let allDay = false;

  if (typeof startObj?.date === 'string') {
    allDay = true;
    startDate = startObj.date.slice(0, 10);
    const rawEnd = typeof endObj?.date === 'string' ? endObj.date.slice(0, 10) : startDate;
    endDate = rawEnd > startDate ? shiftDateKey(rawEnd, -1) : startDate;
  } else if (typeof startObj?.dateTime === 'string') {
    const parsedStart = parseGoogleDateTime(startObj.dateTime);
    if (!parsedStart) return null;
    startDate = parsedStart.date;
    startTime = parsedStart.time;
    const parsedEnd = typeof endObj?.dateTime === 'string' ? parseGoogleDateTime(endObj.dateTime) : null;
    endDate = parsedEnd?.date ?? startDate;
    endTime = parsedEnd?.time ?? null;
    if (endTime === '00:00' && endDate > startDate) {
      endDate = shiftDateKey(endDate, -1);
    }
  } else if (!cancelled) {
    return null;
  }

  const createdAt = typeof raw.created === 'string' && Number.isFinite(Date.parse(raw.created)) ? Date.parse(raw.created) : null;
  const updatedAt = typeof raw.updated === 'string' && Number.isFinite(Date.parse(raw.updated)) ? Date.parse(raw.updated) : null;

  return {
    id,
    uid,
    summary,
    description,
    location,
    htmlLink,
    startDate,
    startTime,
    endDate: endDate || startDate,
    endTime,
    allDay,
    cancelled,
    createdAt,
    updatedAt,
  };
}

/** Rejects localhost, private/reserved DNS suffixes, double dots, and raw IPv4/IPv6/numeric IP literals. */
function isPublicHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (!h || h.includes('..')) return false;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.localdomain') ||
    h.endsWith('.internal') ||
    h.endsWith('.lan') ||
    h.endsWith('.home') ||
    h.endsWith('.arpa')
  ) {
    return false;
  }
  if (h.startsWith('[') || h.includes(':')) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return false;
  if (/^(?:0x[0-9a-f]+|\d+)$/.test(h)) return false;
  return h.includes('.');
}

/** Normalizes `webcal://`/`webcals://` -> `https://` and validates that the feed URL is a safe public HTTPS host. */
export function normalizeIcsFeedUrl(raw: string, base?: string): string | null {
  if (!raw || raw.length > MAX_FEED_URL_LEN) return null;
  const trimmed = raw.trim().replace(/^webcals?:\/\//i, 'https://');
  const u = parseSafeHttpsUrl(trimmed, base);
  if (!u || !isPublicHostname(u.hostname) || !isPublicWebUrl(u.toString())) return null;
  return u.toString();
}

async function readBoundedText(res: Response, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, tooLarge: true };
    }
  }
  if (!res.body) {
    try {
      const text = await res.text();
      return new TextEncoder().encode(text).byteLength <= maxBytes ? { ok: true, text } : { ok: false, tooLarge: true };
    } catch {
      return { ok: false, tooLarge: false };
    }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, tooLarge: false };
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(out) };
}

type TokenResult =
  | { ok: true; token: string }
  | { ok: false; status: 409 | 429 | 502; error: string };

async function getValidAccessToken(
  db: Database,
  fetcher: GoogleFetch,
  clientId: string,
  clientSecret: string,
  userId: string,
  now: number,
  failedToken?: string,
): Promise<TokenResult> {
  const row = await db
    .prepare(
      `SELECT access_token, refresh_token, access_expires_at FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
    .bind(userId, PROVIDER)
    .first<{ access_token: string; refresh_token: string | null; access_expires_at: number | null }>();
  if (!row) return { ok: false, status: 409, error: 'Google Calendar is not connected' };
  if (row.access_token !== failedToken && row.access_expires_at && row.access_expires_at > now + EARLY_REFRESH_MS) {
    return { ok: true, token: row.access_token };
  }
  if (!row.refresh_token) {
    await db
      .prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ? AND access_token = ?`)
      .bind(userId, PROVIDER, row.access_token)
      .run();
    return { ok: false, status: 409, error: 'Google Calendar authorization expired. Reconnect Google Calendar.' };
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
      return { ok: false, status: 409, error: 'Google Calendar access was revoked. Reconnect Google Calendar.' };
    }
    if (res.status === 429) return { ok: false, status: 429, error: 'Google rate limit reached. Try again in a moment.' };
    return { ok: false, status: 502, error: 'Refreshing Google Calendar authorization failed' };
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

async function fetchCalendarWithRetry(
  db: Database,
  fetcher: GoogleFetch,
  clientId: string,
  clientSecret: string,
  userId: string,
  now: number,
  url: string,
): Promise<{ ok: true; res: Response } | { ok: false; status: 409 | 429 | 502; error: string }> {
  const first = await getValidAccessToken(db, fetcher, clientId, clientSecret, userId, now);
  if (!first.ok) return first;
  let res = await fetchWithTimeout(fetcher, url, {
    headers: { Authorization: `Bearer ${first.token}` },
  }).catch(() => null);
  if (!res) return { ok: false, status: 502, error: 'Could not reach Google Calendar' };
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined);
    const refreshed = await getValidAccessToken(db, fetcher, clientId, clientSecret, userId, now, first.token);
    if (!refreshed.ok) return refreshed;
    res = await fetchWithTimeout(fetcher, url, {
      headers: { Authorization: `Bearer ${refreshed.token}` },
    }).catch(() => null);
    if (!res) return { ok: false, status: 502, error: 'Could not reach Google Calendar' };
  }
  return { ok: true, res };
}

function googleCalendarAuthUrl(reqUrl: string, clientId: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUriFor(reqUrl),
    response_type: 'code',
    scope: `${CALENDAR_READONLY_SCOPE} openid email`,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/** Public Google Calendar OAuth launch & callback routes (mounted before session auth). */
export function googleCalendarPublicRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/google-calendar/launch', async (c) =>
    redeemNativeOAuthLaunchTicket(
      c,
      PROVIDER,
      STATE_TTL,
      now(),
      (state) => {
        const clientId = c.env.GOOGLE_CLIENT_ID;
        const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
        return clientId && clientSecret ? googleCalendarAuthUrl(c.req.url, clientId, state) : null;
      },
      '/settings/data?gcal=error',
    ),
  );

  app.get('/integrations/google-calendar/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const error = c.req.query('error');
    const cookieNonce = takeOAuthBindingCookie(c, PROVIDER);

    if (state) {
      let row: { user_id: string; expires_at: number } | null = null;
      if (cookieNonce) {
        // Browser OAuth: strict CSRF cookie-bound state verification.
        const stateHash = await boundStateHash(state, cookieNonce);
        row = await c.env.DB.prepare(
          `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
        )
          .bind(stateHash, PROVIDER)
          .first<{ user_id: string; expires_at: number }>();
      }
      if (!row) {
        // Native Bearer-initiated OAuth: fall through even if a stale web binding cookie exists in Custom Tabs,
        // while requiring the callback browser to ALSO hold a valid Notes session for the exact same user_id.
        const rawTokens = [...new Set((getCookie(c, 'session') ?? '').split('.').filter(Boolean))].slice(0, 5);
        const sessions = rawTokens.length ? await resolveSessions(c.env.DB, rawTokens, now()) : [];
        if (sessions.length > 0) {
          const sessionHash = await boundStateHash(state, 'session');
          const candidate = await c.env.DB.prepare(
            `SELECT user_id, expires_at FROM integration_states WHERE state_hash = ? AND provider = ?`,
          )
            .bind(sessionHash, PROVIDER)
            .first<{ user_id: string; expires_at: number }>();
          if (candidate && sessions.some((s) => s.user.id === candidate.user_id)) {
            row = await c.env.DB.prepare(
              `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
            )
              .bind(sessionHash, PROVIDER)
              .first<{ user_id: string; expires_at: number }>();
          }
        }
      }

      const clientId = c.env.GOOGLE_CLIENT_ID;
      const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
      if (error || !code || !clientId || !clientSecret || !row || row.expires_at < now()) {
        return c.redirect('/settings/data?gcal=error');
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
      if (!res) return c.redirect('/settings/data?gcal=error');

      const tokens = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        id_token?: string;
      };
      if (!res.ok || !tokens.access_token || !tokens.scope?.split(' ').includes(CALENDAR_READONLY_SCOPE)) {
        return c.redirect('/settings/data?gcal=error');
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

      return c.redirect('/settings/data?gcal=connected');
    }

    return c.redirect('/settings/data?gcal=error');
  });
}

/** Authenticated Google Calendar & `.ics` feed routes. */
export function googleCalendarSessionRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/google-calendar/status', async (c) => {
    const userId = c.get('user').id;
    const [row, linkRow] = await Promise.all([
      c.env.DB.prepare(`SELECT account_label FROM user_integrations WHERE user_id = ? AND provider = ?`)
        .bind(userId, PROVIDER)
        .first<{ account_label: string | null }>(),
      c.env.DB.prepare(
        `SELECT 1 AS has_one FROM integration_synced_links WHERE user_id = ? AND provider IN ('google_calendar', 'ics') AND deleted = 0 LIMIT 1`,
      )
        .bind(userId)
        .first<{ has_one: number }>(),
    ]);
    return c.json({
      connected: !!row,
      email: row?.account_label ?? null,
      configured: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET),
      hasLinks: !!linkRow,
    });
  });

  app.post('/integrations/google-calendar/connect', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Calendar is not configured on this server' }, 501);
    const userId = c.get('user').id;
    if (isBearerRequest(c)) {
      const url = await createNativeOAuthLaunchUrl(
        c.env.DB,
        c.req.url,
        userId,
        PROVIDER,
        'google-calendar/launch',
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
    return c.json({ url: googleCalendarAuthUrl(c.req.url, clientId, state) });
  });

  app.delete('/integrations/google-calendar', async (c) => {
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `DELETE FROM user_integrations WHERE user_id = ? AND provider = ? RETURNING refresh_token`,
    )
      .bind(userId, PROVIDER)
      .first<{ refresh_token: string | null }>();
    if (row?.refresh_token) {
      const revokeRes = await fetchWithTimeout(
        fetcher,
        `${REVOKE_URL}?token=${encodeURIComponent(row.refresh_token)}`,
        { method: 'POST' },
        5_000,
      ).catch(() => null);
      await revokeRes?.body?.cancel().catch(() => undefined);
    }
    return c.json({ ok: true });
  });

  app.get('/integrations/google-calendar/calendars', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Calendar is not configured' }, 501);
    const fetched = await fetchCalendarWithRetry(
      c.env.DB,
      fetcher,
      clientId,
      clientSecret,
      c.get('user').id,
      now(),
      `${CALENDAR_API}/users/me/calendarList?maxResults=100`,
    );
    if (!fetched.ok) return c.json({ error: fetched.error }, fetched.status);
    const res = fetched.res;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return c.json({ error: 'Google Calendar rejected the request' }, mapGoogleStatus(res.status));
    }

    const data = (await res.json().catch(() => ({}))) as { items?: Record<string, unknown>[] };
    const calendars: GoogleCalendarItem[] = [];
    for (const item of data.items ?? []) {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      calendars.push({
        id,
        summary:
          (typeof item.summaryOverride === 'string' && item.summaryOverride.trim()) ||
          (typeof item.summary === 'string' && item.summary.trim()) ||
          id,
        primary: item.primary === true,
        backgroundColor: typeof item.backgroundColor === 'string' ? item.backgroundColor : null,
        timeZone: typeof item.timeZone === 'string' ? item.timeZone : null,
        accessRole: typeof item.accessRole === 'string' ? item.accessRole : 'reader',
      });
    }
    calendars.sort((a, b) => (a.primary === b.primary ? a.summary.localeCompare(b.summary) : a.primary ? -1 : 1));
    return c.json({ calendars });
  });

  app.post('/integrations/google-calendar/pull', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Calendar is not configured' }, 501);
    const userId = c.get('user').id;

    const body = await c.req
      .json<{ calendarId?: unknown; daysBack?: unknown; daysAhead?: unknown; timeZone?: unknown; pageToken?: unknown }>()
      .catch(() => null);
    const calendarId = typeof body?.calendarId === 'string' ? body.calendarId.trim() : '';
    if (!calendarId || calendarId.length > 256) return c.json({ error: 'Invalid calendarId' }, 400);

    const daysBack =
      typeof body?.daysBack === 'number' && Number.isFinite(body.daysBack)
        ? Math.max(0, Math.min(365, Math.round(body.daysBack)))
        : 30;
    const daysAhead =
      typeof body?.daysAhead === 'number' && Number.isFinite(body.daysAhead)
        ? Math.max(1, Math.min(365, Math.round(body.daysAhead)))
        : 180;
    const timeZone =
      typeof body?.timeZone === 'string' && IANA_TZ_RE.test(body.timeZone.trim()) ? body.timeZone.trim() : null;
    const initialPageToken =
      typeof body?.pageToken === 'string' && body.pageToken.trim() && body.pageToken.trim().length <= 2048
        ? body.pageToken.trim()
        : undefined;

    const at = now();
    const timeMin = new Date(at - daysBack * 86_400_000).toISOString();
    const timeMax = new Date(at + daysAhead * 86_400_000).toISOString();

    const events: CalendarEvent[] = [];
    let pageToken: string | undefined = initialPageToken;
    let nextPageToken: string | null = null;
    for (let page = 0; page < MAX_PULL_PAGES && events.length < MAX_EVENTS_PER_PULL; page++) {
      const qs = new URLSearchParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        showDeleted: 'true',
        maxResults: String(Math.min(250, MAX_EVENTS_PER_PULL - events.length)),
        timeMin,
        timeMax,
      });
      if (timeZone) qs.set('timeZone', timeZone);
      if (pageToken) qs.set('pageToken', pageToken);

      const url = `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`;
      const fetched = await fetchCalendarWithRetry(c.env.DB, fetcher, clientId, clientSecret, userId, now(), url);
      if (!fetched.ok) return c.json({ error: fetched.error }, fetched.status);
      const res = fetched.res;
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return c.json({ error: 'Could not pull events from Google Calendar' }, mapGoogleStatus(res.status));
      }

      const data = (await res.json().catch(() => ({}))) as {
        items?: Record<string, unknown>[];
        nextPageToken?: string;
      };
      for (const raw of data.items ?? []) {
        const normalized = normalizeGoogleCalendarEvent(raw);
        if (normalized) events.push(normalized);
      }
      nextPageToken = data.nextPageToken ?? null;
      if (!nextPageToken) break;
      pageToken = nextPageToken;
    }

    return c.json({ events, nextPageToken, truncated: nextPageToken !== null });
  });

  /** SSRF-hardened proxy for fetching external `.ics` / `webcal://` calendar feeds (up to 5 MB). */
  app.post('/integrations/ics/fetch', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const rawUrl = typeof body?.url === 'string' ? body.url : '';
    const safeUrl = normalizeIcsFeedUrl(rawUrl);
    const selfOrigin = new URL(c.req.url).origin;
    if (!safeUrl || new URL(safeUrl).origin === selfOrigin) {
      return c.json({ error: 'Enter a valid public https:// or webcal:// calendar URL.' }, 400);
    }

    let currentUrl = safeUrl;
    let finalRes: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetchWithTimeout(fetcher, currentUrl, {
        method: 'GET',
        headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1' },
        redirect: 'manual',
      }).catch(() => null);
      if (!res) return c.json({ error: 'Could not reach that calendar feed.' }, 502);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!loc) return c.json({ error: 'Calendar feed returned an invalid redirect.' }, 502);
        const resolved = normalizeIcsFeedUrl(loc, currentUrl);
        if (!resolved || new URL(resolved).origin === selfOrigin) {
          return c.json({ error: 'Calendar feed redirected to an unsafe address.' }, 400);
        }
        currentUrl = resolved;
        continue;
      }
      finalRes = res;
      break;
    }
    if (!finalRes) return c.json({ error: 'Too many redirects from calendar feed.' }, 502);
    if (!finalRes.ok) {
      await finalRes.body?.cancel().catch(() => undefined);
      return c.json({ error: `Calendar feed returned HTTP ${finalRes.status}.` }, 502);
    }

    const read = await readBoundedText(finalRes, MAX_ICS_BYTES);
    if (!read.ok) {
      return read.tooLarge
        ? c.json({ error: 'Calendar feed is too large (limit 5 MB).' }, 413)
        : c.json({ error: 'Could not reach that calendar feed.' }, 502);
    }
    if (!read.text.includes('BEGIN:VCALENDAR')) {
      return c.json({ error: 'That URL did not return a valid iCalendar (.ics) file.' }, 400);
    }
    return c.json({ ics: read.text });
  });
}
