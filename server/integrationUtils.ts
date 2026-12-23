import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { hashToken, randomToken } from './auth';
import type { AppEnv, Database } from './db';
import { attachmentHeaders } from './photos';

const OAUTH_COOKIE_PREFIX = 'notes_oauth_';
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const NATIVE_LAUNCH_TTL_MS = 2 * 60_000;

function isHttpsRequest(reqUrl: string): boolean {
  try {
    return new URL(reqUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Parses a URL and enforces strict HTTPS without userinfo or non-standard ports,
 * preventing SSRF tricks like `https://allowed.com@evil.com` or `:8443`.
 */
export function parseSafeHttpsUrl(raw: string, base?: string): URL | null {
  try {
    const u = base ? new URL(raw, base) : new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (u.port && u.port !== '443') return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Sets a SameSite=Lax HttpOnly cookie binding the OAuth `state` to the browser that started the flow,
 * blocking cross-account OAuth CSRF / consent phishing on top-level callback redirects.
 */
export function setOAuthBindingCookie(c: Context<AppEnv>, provider: string, nonce: string, ttlSeconds: number, path = '/api/integrations') {
  setCookie(c, `${OAUTH_COOKIE_PREFIX}${provider}`, nonce, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttpsRequest(c.req.url),
    path,
    maxAge: ttlSeconds,
  });
}

/** Reads and clears the OAuth browser-binding nonce cookie on callback. */
export function takeOAuthBindingCookie(c: Context<AppEnv>, provider: string, path = '/api/integrations'): string | null {
  const name = `${OAUTH_COOKIE_PREFIX}${provider}`;
  const nonce = getCookie(c, name) ?? null;
  deleteCookie(c, name, { path });
  return nonce;
}

/** Combines OAuth `state` and browser `nonce` into the stored lookup hash. */
export function boundStateHash(state: string, nonce: string): Promise<string> {
  return hashToken(`${state}:${nonce}`);
}

/** True when the caller authenticated via an Authorization Bearer header (native iOS/Android/macOS client). */
export function isBearerRequest(c: Context<AppEnv>): boolean {
  return /^Bearer\s+/i.test(c.req.header('Authorization') ?? '');
}

/**
 * Mints a short-lived single-use launch ticket so native apps can hand off OAuth to an external browser
 * (`ASWebAuthenticationSession` / Chrome Custom Tabs) which receives the SameSite=Lax HttpOnly binding cookie
 * directly on top-level redirect before hitting the upstream OAuth provider.
 */
export async function createNativeOAuthLaunchUrl(
  db: Database,
  reqUrl: string,
  userId: string,
  provider: string,
  launchPath: string,
  at: number,
): Promise<string> {
  const launchProvider = `${provider}:launch`;
  const ticket = randomToken();
  await db.batch([
    db.prepare(`DELETE FROM integration_states WHERE user_id = ? AND provider = ?`).bind(userId, launchProvider),
    db.prepare(`INSERT INTO integration_states (state_hash, user_id, provider, expires_at) VALUES (?, ?, ?, ?)`).bind(
      await hashToken(ticket),
      userId,
      launchProvider,
      at + NATIVE_LAUNCH_TTL_MS,
    ),
  ]);
  const origin = new URL(reqUrl).origin;
  return `${origin}/api/integrations/${launchPath}?ticket=${encodeURIComponent(ticket)}`;
}

/**
 * Atomically redeems a single-use native OAuth launch ticket, binds a fresh OAuth `state` to the browser via
 * an HttpOnly cookie, and redirects the browser to the upstream OAuth authorization URL.
 */
export async function redeemNativeOAuthLaunchTicket(
  c: Context<AppEnv>,
  provider: string,
  stateTtlMs: number,
  at: number,
  buildAuthUrl: (state: string) => string | null,
  errorRedirect: string,
): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const ticket = (c.req.query('ticket') ?? '').trim();
  if (!ticket || ticket.length > 256) return c.redirect(errorRedirect);
  const launchProvider = `${provider}:launch`;
  const row = await c.env.DB.prepare(
    `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
  )
    .bind(await hashToken(ticket), launchProvider)
    .first<{ user_id: string; expires_at: number }>();
  if (!row || row.expires_at < at) return c.redirect(errorRedirect);

  const state = randomToken();
  const authUrl = buildAuthUrl(state);
  if (!authUrl) return c.redirect(errorRedirect);

  const nonce = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM integration_states WHERE user_id = ? AND provider = ?`).bind(row.user_id, provider),
    c.env.DB.prepare(`INSERT INTO integration_states (state_hash, user_id, provider, expires_at) VALUES (?, ?, ?, ?)`).bind(
      await boundStateHash(state, nonce),
      row.user_id,
      provider,
      at + stateTtlMs,
    ),
  ]);
  setOAuthBindingCookie(c, provider, nonce, Math.round(stateTtlMs / 1000));
  return c.redirect(authUrl);
}

/** Wraps an upstream fetch with an AbortSignal timeout so hung external APIs fail fast. */
export function fetchWithTimeout(
  fetcher: (input: string, init: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetcher(url, { ...init, ...(signal && !init.signal ? { signal } : {}) });
}

/**
 * Streams an upstream media response directly to the client while enforcing a hard byte cap
 * even when upstream omits `Content-Length` (chunked transfer), without buffering in Worker RAM.
 */
export function streamBoundedMedia(res: Response, maxBytes: number, fallbackMime: string): Response {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void res.body?.cancel();
      return Response.json({ error: `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit` }, { status: 413 });
    }
  }

  const rawMime = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || fallbackMime;
  const headers = new Headers(attachmentHeaders(rawMime, 'no-store'));
  if (lenHeader && /^\d+$/.test(lenHeader)) headers.set('content-length', lenHeader);

  if (!res.body) {
    return new Response(null, { status: 200, headers });
  }

  let seen = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        controller.error(new Error('Media stream exceeded byte limit'));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  return new Response(res.body.pipeThrough(limiter), { status: 200, headers });
}
