import type { Hono } from 'hono';
import { randomToken } from './auth';
import type { AppEnv, Database } from './db';
import type { GoogleFetch } from './drive';
import {
  boundStateHash,
  fetchWithTimeout,
  parseSafeHttpsUrl,
  setOAuthBindingCookie,
  takeOAuthBindingCookie,
} from './integrationUtils';

/**
 * Google Calendar (`calendar.readonly`) + SSRF-hardened `.ics` / `webcal://` feed sync routes.
 * Reuses the existing Google OAuth client (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) and
 * `user_integrations` / `integration_states` tables with zero additional migrations.
 */

export const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const PROVIDER = 'google_calendar';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const STATE_TTL = 15 * 60_000;
const EARLY_REFRESH_MS = 60_000;
const MAX_ICS_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS_PER_PULL = 500;
const MAX_PULL_PAGES = 5;

export interface GoogleCalendarItem {
  id: string;
  summary: string;
  primary: boolean;
  backgroundColor: string | null;
  timeZone: string | null;
  accessRole: string;
}

export interface PulledCalendarEvent {
  id: string;
  uid: string;
  summary: string;
  description: string;
  location: string | null;
  htmlLink: string | null;
  /** Local YYYY-MM-DD start date. */
  startDate: string;
  /** Optional HH:MM start time (null for all-day events). */
  startTime: string | null;
  /** Inclusive YYYY-MM-DD end date. */
  endDate: string;
  /** Optional HH:MM end time (null for all-day events). */
  endTime: string | null;
  allDay: boolean;
  cancelled: boolean;
  createdAt: number | null;
  updatedAt: number | null;
}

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

/** Shifts a `YYYY-MM-DD` date key by `deltaDays` (UTC calendar arithmetic). */
function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

/** Extracts `YYYY-MM-DD` and optional `HH:MM` directly from a Google Calendar RFC 3339 timestamp string. */
function parseGoogleDateTime(raw: string): { date: string; time: string | null } | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(raw.trim());
  if (!m) return null;
  return { date: m[1], time: m[2] ?? null };
}

/** Normalizes a Google Calendar API event into our cross-platform `PulledCalendarEvent` shape. */
export function normalizeGoogleCalendarEvent(raw: Record<string, unknown>): PulledCalendarEvent | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const uid = (typeof raw.iCalUID === 'string' && raw.iCalUID.trim()) || id;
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
    // Google Calendar all-day end.date is exclusive; convert to inclusive endDate.
    endDate = rawEnd > startDate ? shiftDateKey(rawEnd, -1) : startDate;
  } else if (typeof startObj?.dateTime === 'string') {
    const parsedStart = parseGoogleDateTime(startObj.dateTime);
    if (!parsedStart) return null;
    startDate = parsedStart.date;
    startTime = parsedStart.time;
    const parsedEnd = typeof endObj?.dateTime === 'string' ? parseGoogleDateTime(endObj.dateTime) : null;
    endDate = parsedEnd?.date ?? startDate;
    endTime = parsedEnd?.time ?? null;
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

/** Rejects localhost, `.local`/`.internal`, and raw IPv4/IPv6 literals to prevent SSRF to internal networks. */
function isPublicHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  // Block bracketed IPv6 literals and bare IPv4 / numeric IP literals (including hex/octal/decimal forms).
  if (h.startsWith('[') || h.includes(':')) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return false;
  if (/^(?:0x[0-9a-f]+|\d+)$/.test(h)) return false;
  return h.includes('.');
}

/** Normalizes `webcal://` -> `https://` and validates that the feed URL is a safe public HTTPS host (no SSRF). */
export function normalizeIcsFeedUrl(raw: string, base?: string): string | null {
  const trimmed = raw.trim().replace(/^webcal:\/\//i, 'https://');
  const u = parseSafeHttpsUrl(trimmed, base);
  if (!u || !isPublicHostname(u.hostname)) return null;
  return u.toString();
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void res.body?.cancel();
      return null;
    }
  }
  if (!res.body) {
    const text = await res.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(out);
}

async function getValidAccessToken(
  db: Database,
  fetcher: GoogleFetch,
  clientId: string,
  clientSecret: string,
  userId: string,
  now: number,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT access_token, refresh_token, access_expires_at FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
    .bind(userId, PROVIDER)
    .first<{ access_token: string; refresh_token: string | null; access_expires_at: number | null }>();
  if (!row) return null;
  if (row.access_expires_at && row.access_expires_at > now + EARLY_REFRESH_MS) {
    return row.access_token;
  }
  if (!row.refresh_token) return null;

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
  if (!res) return null;
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant') {
      await db
        .prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ? AND refresh_token = ?`)
        .bind(userId, PROVIDER, row.refresh_token)
        .run();
    }
    return null;
  }
  const expiresAt = now + (data.expires_in ?? 3600) * 1000;
  await db
    .prepare(
      `UPDATE user_integrations SET access_token = ?, access_expires_at = ? WHERE user_id = ? AND provider = ? AND refresh_token = ?`,
    )
    .bind(data.access_token, expiresAt, userId, PROVIDER, row.refresh_token)
    .run();
  return data.access_token;
}

/** Public Google Calendar OAuth callback route (mounted before session auth). */
export function googleCalendarPublicRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/google-calendar/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const error = c.req.query('error');
    const cookieNonce = takeOAuthBindingCookie(c, PROVIDER);

    if (state) {
      // Browser OAuth uses its CSRF cookie nonce; native bearer-authenticated apps open the system browser
      // (separate cookie jar) and bind with the constant `'native'` nonce.
      const candidateNonces = cookieNonce ? [cookieNonce] : ['native'];
      let row: { user_id: string; expires_at: number } | null = null;
      for (const nonce of candidateNonces) {
        const stateHash = await boundStateHash(state, nonce);
        const found = await c.env.DB.prepare(
          `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
        )
          .bind(stateHash, PROVIDER)
          .first<{ user_id: string; expires_at: number }>();
        if (found) {
          row = found;
          break;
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

  app.post('/integrations/google-calendar/connect', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Calendar is not configured on this server' }, 501);
    const userId = c.get('user').id;
    const isNative = /^Bearer\s+/i.test(c.req.header('Authorization') ?? '');
    const state = randomToken();
    const nonce = isNative ? 'native' : randomToken();
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM integration_states WHERE user_id = ? AND provider = ?`).bind(userId, PROVIDER),
      c.env.DB.prepare(`INSERT INTO integration_states (state_hash, user_id, provider, expires_at) VALUES (?, ?, ?, ?)`).bind(
        await boundStateHash(state, nonce),
        userId,
        PROVIDER,
        now() + STATE_TTL,
      ),
    ]);
    if (!isNative) setOAuthBindingCookie(c, PROVIDER, nonce, Math.round(STATE_TTL / 1000));
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUriFor(c.req.url),
      response_type: 'code',
      scope: `${CALENDAR_READONLY_SCOPE} openid email`,
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    return c.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
  });

  app.delete('/integrations/google-calendar', async (c) => {
    await c.env.DB.prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ?`)
      .bind(c.get('user').id, PROVIDER)
      .run();
    return c.json({ ok: true });
  });

  app.get('/integrations/google-calendar/calendars', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Google Calendar is not configured' }, 501);
    const token = await getValidAccessToken(c.env.DB, fetcher, clientId, clientSecret, c.get('user').id, now());
    if (!token) return c.json({ error: 'Google Calendar is not connected' }, 409);

    const res = await fetchWithTimeout(fetcher, `${CALENDAR_API}/users/me/calendarList?maxResults=100`, {
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (!res) return c.json({ error: 'Could not reach Google Calendar' }, 502);
    if (!res.ok) return c.json({ error: 'Google Calendar rejected the request' }, mapGoogleStatus(res.status));

    const data = (await res.json().catch(() => ({}))) as { items?: Record<string, unknown>[] };
    const calendars: GoogleCalendarItem[] = [];
    for (const item of data.items ?? []) {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      calendars.push({
        id,
        summary: (typeof item.summaryOverride === 'string' && item.summaryOverride.trim()) ||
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
    const token = await getValidAccessToken(c.env.DB, fetcher, clientId, clientSecret, c.get('user').id, now());
    if (!token) return c.json({ error: 'Google Calendar is not connected' }, 409);

    const body = await c.req
      .json<{ calendarId?: unknown; daysBack?: unknown; daysAhead?: unknown }>()
      .catch(() => null);
    const calendarId = typeof body?.calendarId === 'string' ? body.calendarId.trim() : '';
    if (!calendarId || calendarId.length > 256) return c.json({ error: 'Invalid calendarId' }, 400);

    const daysBack = typeof body?.daysBack === 'number' && Number.isFinite(body.daysBack)
      ? Math.max(0, Math.min(365, Math.round(body.daysBack)))
      : 30;
    const daysAhead = typeof body?.daysAhead === 'number' && Number.isFinite(body.daysAhead)
      ? Math.max(1, Math.min(365, Math.round(body.daysAhead)))
      : 180;

    const at = now();
    const timeMin = new Date(at - daysBack * 86_400_000).toISOString();
    const timeMax = new Date(at + daysAhead * 86_400_000).toISOString();

    const events: PulledCalendarEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PULL_PAGES && events.length < MAX_EVENTS_PER_PULL; page++) {
      const qs = new URLSearchParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        showDeleted: 'true',
        maxResults: String(Math.min(250, MAX_EVENTS_PER_PULL - events.length)),
        timeMin,
        timeMax,
      });
      if (pageToken) qs.set('pageToken', pageToken);

      const url = `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`;
      const res = await fetchWithTimeout(fetcher, url, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null);
      if (!res) return c.json({ error: 'Could not reach Google Calendar' }, 502);
      if (!res.ok) return c.json({ error: 'Could not pull events from Google Calendar' }, mapGoogleStatus(res.status));

      const data = (await res.json().catch(() => ({}))) as {
        items?: Record<string, unknown>[];
        nextPageToken?: string;
      };
      for (const raw of data.items ?? []) {
        const normalized = normalizeGoogleCalendarEvent(raw);
        if (normalized) events.push(normalized);
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    return c.json({ events });
  });

  /** SSRF-hardened proxy for fetching external `.ics` / `webcal://` calendar feeds (up to 5 MB). */
  app.post('/integrations/ics/fetch', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const rawUrl = typeof body?.url === 'string' ? body.url : '';
    const safeUrl = normalizeIcsFeedUrl(rawUrl);
    if (!safeUrl) return c.json({ error: 'Enter a valid public https:// or webcal:// calendar URL.' }, 400);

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
        if (!loc) return c.json({ error: 'Calendar feed returned an invalid redirect.' }, 502);
        const resolved = normalizeIcsFeedUrl(loc, currentUrl);
        if (!resolved) return c.json({ error: 'Calendar feed redirected to an unsafe address.' }, 400);
        currentUrl = resolved;
        continue;
      }
      finalRes = res;
      break;
    }
    if (!finalRes) return c.json({ error: 'Too many redirects from calendar feed.' }, 502);
    if (!finalRes.ok) return c.json({ error: `Calendar feed returned HTTP ${finalRes.status}.` }, 502);

    const text = await readBoundedText(finalRes, MAX_ICS_BYTES);
    if (text === null) return c.json({ error: 'Calendar feed is too large (limit 5 MB).' }, 413);
    if (!text.includes('BEGIN:VCALENDAR')) {
      return c.json({ error: 'That URL did not return a valid iCalendar (.ics) file.' }, 400);
    }
    return c.json({ ics: text });
  });
}
