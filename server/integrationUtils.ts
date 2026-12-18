import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { hashToken } from './auth';
import type { AppEnv } from './db';
import { attachmentHeaders } from './photos';

const OAUTH_COOKIE_PREFIX = 'notes_oauth_';
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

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
