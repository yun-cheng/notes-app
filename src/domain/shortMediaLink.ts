/**
 * Pure domain helpers for Taiwan short-link media hosts (`lurl.cc` and `myppt.cc`) frequently
 * shared on Dcard and PTT posts/comments.
 *
 * These URLs point to standalone HTML share pages (often protected by an `MMDD` date password
 * such as `1221` for Dec 21) rather than direct raster images, so they must NEVER be treated
 * as inline `<img>` URLs or auto-fetched without an explicit user click.
 */

export type ShortMediaHost = 'lurl.cc' | 'myppt.cc';

export interface ParsedShortMediaLink {
  host: ShortMediaHost;
  label: string;
  code: string;
  canonicalUrl: string;
}

const HOST_MAP: Readonly<Record<string, { host: ShortMediaHost; label: string }>> = {
  'lurl.cc': { host: 'lurl.cc', label: 'lurl.cc' },
  'www.lurl.cc': { host: 'lurl.cc', label: 'lurl.cc' },
  'myppt.cc': { host: 'myppt.cc', label: 'myppt.cc' },
  'www.myppt.cc': { host: 'myppt.cc', label: 'myppt.cc' },
};

const RESERVED_PATHS = new Set([
  'about',
  'api',
  'contact',
  'dmca',
  'faq',
  'help',
  'img',
  'index',
  'index.php',
  'login',
  'logout',
  'member',
  'policy',
  'privacy',
  'register',
  'report',
  'robots.txt',
  'service',
  'signin',
  'signup',
  'terms',
  'tos',
  'upload',
  'video',
]);

const SHORT_CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;
const RASTER_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i;
const TRAILING_PUNCT_RE = /[.,;:!?)\]）】」』》。，、；：！？]+$/;

/**
 * Parses and strictly validates a `lurl.cc` or `myppt.cc` share page URL.
 * Rejects direct raster image paths (e.g. `https://lurl.cc/foo.jpg`), root homepages,
 * non-public ports, embedded credentials, and reserved site routes.
 */
export function parseShortMediaLink(raw: string | null | undefined): ParsedShortMediaLink | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(TRAILING_PUNCT_RE, '');
  if (!trimmed || trimmed.length > 512) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;

  const mapped = HOST_MAP[u.hostname.toLowerCase()];
  if (!mapped) return null;

  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) return null;
  const code = segments[0];
  if (!code || RASTER_EXT_RE.test(code) || RESERVED_PATHS.has(code.toLowerCase())) return null;
  if (!SHORT_CODE_RE.test(code)) return null;

  return {
    host: mapped.host,
    label: mapped.label,
    code,
    canonicalUrl: `https://${mapped.host}/${code}`,
  };
}

/** True when `raw` is a `lurl.cc` or `myppt.cc` HTML share page (never a direct raster image). */
export function isShortMediaLinkUrl(raw: string | null | undefined): boolean {
  return parseShortMediaLink(raw) !== null;
}

/**
 * True when `raw` is hosted on `lurl.cc` / `myppt.cc` (including subdomains and site/OG preview images
 * such as `https://myppt.cc/images/link-card.png`). Used to suppress generic link-card thumbnails in
 * feed cards and inline readers while keeping user-triggered `ShortMediaLinkCard` previews untouched.
 */
export function isShortMediaHostedUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'lurl.cc' || h.endsWith('.lurl.cc') || h === 'myppt.cc' || h.endsWith('.myppt.cc');
  } catch {
    return false;
  }
}

/** Formats an epoch timestamp (ms) into Taiwan (`Asia/Taipei`, UTC+8) 4-digit `MMDD` (e.g. `1221`). */
export function formatTaipeiMmdd(epochMs: number): string | null {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return null;
  // Taiwan does not observe DST, so UTC+8 is exact year-round across all JS runtimes/Workers.
  const taipei = new Date(epochMs + 8 * 60 * 60 * 1000);
  if (!Number.isFinite(taipei.getTime())) return null;
  const mm = String(taipei.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(taipei.getUTCDate()).padStart(2, '0');
  return `${mm}${dd}`;
}

/**
 * Builds up to 3 deduplicated Taiwan `MMDD` date password hints (e.g. `1221` for Dec 21)
 * from the post's publish time and the current date.
 */
export function buildDatePasswordCandidates(opts: {
  postCreatedAt?: number | null;
  now?: number;
} = {}): string[] {
  const nowMs = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const out: string[] = [];
  const push = (mmdd: string | null) => {
    if (!mmdd || out.includes(mmdd) || out.length >= 3) return;
    out.push(mmdd);
  };
  if (typeof opts.postCreatedAt === 'number' && Number.isFinite(opts.postCreatedAt) && opts.postCreatedAt > 0) {
    push(formatTaipeiMmdd(opts.postCreatedAt));
  }
  push(formatTaipeiMmdd(nowMs));
  // If postCreatedAt is absent or matches today, also include yesterday (Taipei) in case a post was uploaded late at night.
  if (out.length < 2) {
    push(formatTaipeiMmdd(nowMs - 24 * 60 * 60 * 1000));
  }
  return out;
}
