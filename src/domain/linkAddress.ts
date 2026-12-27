import { safeHttpHref } from './feedParser';

/** Says who shared a link or where, not what it's to. */
const SHARE_PARAM = /^(?:utm_\w+|fbclid|gclid|igsh|igshid|xmt|slof)$/i;
const NEW_HOST: Record<string, string> = { 'threads.net': 'threads.com', 'twitter.com': 'x.com' };

const hostOf = (u: URL) => {
  // Not `www.com` itself.
  const host = u.hostname.toLowerCase().replace(/^(?:www|m)\.(?=.+\.)/, '');
  return NEW_HOST[host] ?? host;
};

const parse = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/**
 * What two addresses of the same page have in common: without the scheme, `www.`, trailing slash and what a share button
 * adds, and with a site's old host as its new one. A `#hash` counts: it may be another section, or another page.
 */
export function sameLinkKey(raw: string): string | null {
  const u = parse(safeHttpHref(raw) ?? '');
  if (!u) return null;
  // Cut out as written: `searchParams` would write the rest anew, and `a%20b` no longer match itself.
  const query = u.search
    .slice(1)
    .split('&')
    .filter((p) => p && !SHARE_PARAM.test(p.split('=')[0]))
    .join('&');
  return `${hostOf(u)}${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '') || '/'}${query ? `?${query}` : ''}${u.hash}`;
}

/** Sites that give a sign-in page for what they won't show without an account. Elsewhere "Sign in" may be a song or a guide. */
const WALLED = new Set(['threads.com', 'instagram.com', 'facebook.com', 'x.com', 'linkedin.com']);
/** "Log in" as a whole part of the title ("Threads • Log in"), or the whole of it ("Log into Facebook", "Log in to X / X"). */
const LOGIN_TITLE =
  /(?:^|\s[-–—]\s|[•|·])\s*(?:(?:log[ -]?in|sign[ -]?in)(?: or sign[ -]?up)?|登入|登录)\s*(?:$|\s[-–—]\s|[•|·])|^(?:(?:log ?in|sign in) ?to|登入|登录)\s+[\p{L}\d]+(?:\s*[/|]\s*[\p{L}\d]+)?$/iu;
const LOGIN_PATH = /^\/(?:(?:accounts?|users?|auth|session|i\/flow)\/)?(?:log|sign)[-_]?in(?:[/.]|$)/i;
const WALL_PATH = /^\/(?:authwall|checkpoint)(?:[/.]|$)/i;

/**
 * A link that got its site's sign-in or front page instead of what it's to, going by where it led and that page's title:
 * Threads and Instagram do that for some posts. A short link to another site's front page is what it's to.
 */
export function isLoginWall(asked: string, got: string, title?: string): boolean {
  const from = parse(asked);
  const to = parse(got);
  if (!from || !to || hostOf(from) !== hostOf(to) || LOGIN_PATH.test(from.pathname)) return false;
  if (LOGIN_PATH.test(to.pathname)) return true;
  if (WALLED.has(hostOf(to)) && (WALL_PATH.test(to.pathname) || (title && LOGIN_TITLE.test(title.trim())))) return true;
  // One level down it may only be a tidier address, and `?p=123` is a page.
  const front = to.pathname === '/' && (!to.search || to.searchParams.has('error'));
  return front && from.pathname.split('/').filter(Boolean).length > 1;
}
