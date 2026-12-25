/**
 * Pure domain helpers for Taiwan short-link media hosts (`lurl.cc`, `myppt.cc`, `ppt.cc`,
 * `meee.com.tw`, `duk.tw`, `risu.io`, `drrop.cc`, `oktw.cc`, `liurl.cc`, and `urlo.cc`) frequently shared on Dcard and PTT posts/comments.
 *
 * These URLs point to standalone HTML share pages (often protected by an `MMDD` date password
 * such as `1221` for Dec 21) rather than direct raster images, so they must NEVER be treated
 * as inline `<img>` URLs or auto-fetched without an explicit user click.
 */

import { splitLinks } from './content';
import type { JSONNode } from './types';

export type ShortMediaHost =
  | 'lurl.cc'
  | 'myppt.cc'
  | 'ppt.cc'
  | 'meee.com.tw'
  | 'duk.tw'
  | 'risu.io'
  | 'drrop.cc'
  | 'oktw.cc'
  | 'liurl.cc'
  | 'urlo.cc';

export interface ParsedShortMediaLink {
  host: ShortMediaHost;
  label: string;
  code: string;
  canonicalUrl: string;
}

const HOST_MAP: ReadonlyMap<string, { host: ShortMediaHost; label: string }> = new Map([
  ['lurl.cc', { host: 'lurl.cc', label: 'lurl.cc' }],
  ['www.lurl.cc', { host: 'lurl.cc', label: 'lurl.cc' }],
  ['myppt.cc', { host: 'myppt.cc', label: 'myppt.cc' }],
  ['www.myppt.cc', { host: 'myppt.cc', label: 'myppt.cc' }],
  ['ppt.cc', { host: 'ppt.cc', label: 'ppt.cc' }],
  ['www.ppt.cc', { host: 'ppt.cc', label: 'ppt.cc' }],
  ['meee.com.tw', { host: 'meee.com.tw', label: 'meee.com.tw' }],
  ['www.meee.com.tw', { host: 'meee.com.tw', label: 'meee.com.tw' }],
  ['duk.tw', { host: 'duk.tw', label: 'duk.tw' }],
  ['www.duk.tw', { host: 'duk.tw', label: 'duk.tw' }],
  ['risu.io', { host: 'risu.io', label: 'risu.io' }],
  ['www.risu.io', { host: 'risu.io', label: 'risu.io' }],
  ['drrop.cc', { host: 'drrop.cc', label: 'drrop.cc' }],
  ['www.drrop.cc', { host: 'drrop.cc', label: 'drrop.cc' }],
  ['oktw.cc', { host: 'oktw.cc', label: 'oktw.cc' }],
  ['www.oktw.cc', { host: 'oktw.cc', label: 'oktw.cc' }],
  ['liurl.cc', { host: 'liurl.cc', label: 'liurl.cc' }],
  ['www.liurl.cc', { host: 'liurl.cc', label: 'liurl.cc' }],
  ['urlo.cc', { host: 'urlo.cc', label: 'urlo.cc' }],
  ['www.urlo.cc', { host: 'urlo.cc', label: 'urlo.cc' }],
]);

const SHORT_MEDIA_ROOT_HOSTS: readonly ShortMediaHost[] = [
  'lurl.cc',
  'myppt.cc',
  'ppt.cc',
  'meee.com.tw',
  'duk.tw',
  'risu.io',
  'drrop.cc',
  'oktw.cc',
  'liurl.cc',
  'urlo.cc',
];

const RESERVED_PATHS = new Set([
  'about',
  'abuse',
  'account',
  'admin',
  'api',
  'contact',
  'dashboard',
  'del',
  'delete',
  'destroy',
  'dmca',
  'edit',
  'faq',
  'help',
  'img',
  'index',
  'index.php',
  'login',
  'logout',
  'manage',
  'member',
  'policy',
  'privacy',
  'profile',
  'register',
  'remove',
  'report',
  'revoke',
  'robots.txt',
  'service',
  'settings',
  'signin',
  'signup',
  'terms',
  'tos',
  'upload',
  'video',
]);

export const DESTRUCTIVE_SHORT_MEDIA_PATH_RE =
  /(?:^|[/\\])(?:(?:d|del|edit)(?:[/\\;.]|$)|(?:delete|remove|destroy|revoke|manage|admin|report|abuse|logout)(?:[/\\;._-]|$)|del[_-](?:file|item|link|media|post|img|image|video|url|token|key|id)\b)/i;

export const DESTRUCTIVE_SHORT_MEDIA_QUERY_RE =
  /(?:^|[?&])(?:action|mode|op|cmd|do|act|method|task)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)(?:$|&|=|[_-]?(?:token|key|id|code|hash|file|link|url)\b)/i;

const DESTRUCTIVE_QUERY_KEY_RE =
  /^(?:delete|del|remove|destroy|revoke|manage)(?:$|[_-]?(?:token|key|id|code|hash|file|link|url))$/i;
const DESTRUCTIVE_ACTION_KEY_RE = /^(?:action|mode|op|cmd|do|act|method|task)$/i;
const DESTRUCTIVE_ACTION_VAL_RE = /^(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)$/i;

const SHORT_CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;
const RASTER_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i;
const TRAILING_PUNCT_RE = /[.,;:!?)\]｝}）】」』》"'”’>…，。、；：！？]+$/;

function safeDecodePercentOnce(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%[0-9A-Fa-f]{2}/g, (hex) => {
        const code = parseInt(hex.slice(1), 16);
        return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : hex;
      });
    }
  });
}

function safeDecodePercent(raw: string, maxPasses = 3): string {
  let cur = raw;
  for (let i = 0; i < maxPasses; i++) {
    const next = safeDecodePercentOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const MEEE_SUBPATH_PREFIXES = new Set(['a', 'v', 'album', 's', 'p']);
// Note: intentionally excludes `'d'` (`drrop.cc/d/<token>` is the uploader's self-serve delete link).
const DRROP_SUBPATH_PREFIXES = new Set(['v', 'l', 'f', 'i', 'p', 's', 'a']);

/**
 * Parses and strictly validates an allowlisted short-link media share page URL
 * (`lurl.cc`, `myppt.cc`, `ppt.cc`, `duk.tw`, `risu.io`, `drrop.cc`, `oktw.cc`, and `meee.com.tw` album/video/share routes).
 * Rejects direct raster image paths (e.g. `https://lurl.cc/foo.jpg`), root homepages,
 * non-public ports, embedded credentials, delete/management URLs (such as `drrop.cc/d/<token>`), and reserved site routes.
 * Note: single-segment `https://meee.com.tw/<id>` URLs remain direct inline image links (`i.meee.com.tw/<id>.jpg`).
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
  if (u.port) return null;
  if (isShortMediaDestructiveUrl(trimmed)) return null;

  const mapped = HOST_MAP.get(u.hostname.toLowerCase());
  if (!mapped) return null;

  const segments = u.pathname.split('/').filter(Boolean);
  if (mapped.host === 'meee.com.tw') {
    if (segments.length !== 2) return null;
    const prefix = segments[0].toLowerCase();
    const code = segments[1];
    if (
      !MEEE_SUBPATH_PREFIXES.has(prefix) ||
      !code ||
      RASTER_EXT_RE.test(code) ||
      RESERVED_PATHS.has(code.toLowerCase()) ||
      !SHORT_CODE_RE.test(code)
    ) {
      return null;
    }
    return {
      host: mapped.host,
      label: mapped.label,
      code,
      canonicalUrl: `https://${mapped.host}/${prefix}/${code}`,
    };
  }
  if (
    (mapped.host === 'drrop.cc' || mapped.host === 'liurl.cc' || mapped.host === 'urlo.cc') &&
    segments.length === 2
  ) {
    const prefix = segments[0].toLowerCase();
    const code = segments[1];
    if (
      !DRROP_SUBPATH_PREFIXES.has(prefix) ||
      !code ||
      RASTER_EXT_RE.test(code) ||
      RESERVED_PATHS.has(code.toLowerCase()) ||
      !SHORT_CODE_RE.test(code)
    ) {
      return null;
    }
    return {
      host: mapped.host,
      label: mapped.label,
      code,
      canonicalUrl: `https://${mapped.host}/${prefix}/${code}`,
    };
  }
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

function isShortMediaHostFamily(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  return SHORT_MEDIA_ROOT_HOSTS.some((root) => h === root || h.endsWith(`.${root}`));
}

function checkParsedDestructiveUrl(u: URL): boolean {
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (!isShortMediaHostFamily(u.hostname)) return false;

  const decodedPath = safeDecodePercent(u.pathname);
  if (DESTRUCTIVE_SHORT_MEDIA_PATH_RE.test(u.pathname) || DESTRUCTIVE_SHORT_MEDIA_PATH_RE.test(decodedPath)) {
    return true;
  }

  if (u.search) {
    const decodedSearch = safeDecodePercent(u.search);
    if (DESTRUCTIVE_SHORT_MEDIA_QUERY_RE.test(u.search) || DESTRUCTIVE_SHORT_MEDIA_QUERY_RE.test(decodedSearch)) {
      return true;
    }
    for (const [rawK, rawV] of u.searchParams.entries()) {
      const k = safeDecodePercent(rawK).trim();
      const v = safeDecodePercent(rawV).trim();
      if (DESTRUCTIVE_QUERY_KEY_RE.test(k)) return true;
      if (DESTRUCTIVE_ACTION_KEY_RE.test(k) && DESTRUCTIVE_ACTION_VAL_RE.test(v)) return true;
    }
  }

  if (u.hash && u.hash.length > 1) {
    const hashBody = u.hash.slice(1);
    const decodedHash = safeDecodePercent(hashBody);
    if (
      DESTRUCTIVE_SHORT_MEDIA_PATH_RE.test(hashBody) ||
      DESTRUCTIVE_SHORT_MEDIA_PATH_RE.test(decodedHash) ||
      DESTRUCTIVE_SHORT_MEDIA_QUERY_RE.test(hashBody) ||
      DESTRUCTIVE_SHORT_MEDIA_QUERY_RE.test(decodedHash)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * True when `raw` targets a destructive/management endpoint on an allowlisted short-media host
 * (such as `drrop.cc/d/<token>` self-serve delete links, `/delete/...`, `/manage/...`, `?action=delete`,
 * percent-encoded/double-encoded variants, or SPA hash delete routes).
 * Callers (`unfurl`, `clip-url`, `fetch-image`, `shortMedia`, `LinkCard`) must NEVER fetch or submit to these URLs.
 */
export function isShortMediaDestructiveUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(TRAILING_PUNCT_RE, '');
  const candidates = cleaned && cleaned !== trimmed ? [cleaned, trimmed] : [trimmed];
  for (const candidate of candidates) {
    try {
      if (checkParsedDestructiveUrl(new URL(candidate))) return true;
    } catch {
      // Try next candidate.
    }
  }
  return false;
}

const SITE_ASSET_PATH_RE =
  /(?:^|\/)(?:img|images?|static|assets|public|og|share|meta|logo|brand|default|preview|card|banner|cover|thumb|icons?|site|ui|_next|_nuxt)\b/i;

/**
 * True when `raw` is a share page, destructive/delete URL, or site-hosted link-card/preview graphic on an
 * allowlisted short-media host (such as `https://myppt.cc/images/link-card.png`, `https://oktw.cc/img/og.png`,
 * or `https://drrop.cc/...`).
 *
 * Default-suppress design: EVERY allowlisted short-media host (and its subdomains) returns `true` automatically
 * so newly added hosts can NEVER leak site link-card graphics into feed photos. Only the three hosts that
 * natively double as direct inline image URLs (`ppt.cc/<id>@.jpg`, `meee.com.tw/<id>` / `i.meee.com.tw/<id>.jpg`,
 * and `duk.tw/<id>.jpg`) carry narrow direct-raster exemptions outside site-asset paths (and never for destructive URLs).
 */
export function isShortMediaHostedUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Never treat any destructive/delete URL on a short-media host family as an auto-loaded inline image.
  if (isShortMediaDestructiveUrl(trimmed)) return true;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (!isShortMediaHostFamily(h)) return false;

    const rawPath = u.pathname;
    const decodedPath = safeDecodePercent(rawPath);
    const isSiteAsset = SITE_ASSET_PATH_RE.test(rawPath) || SITE_ASSET_PATH_RE.test(decodedPath);
    const isDirectRaster = RASTER_EXT_RE.test(rawPath) && RASTER_EXT_RE.test(decodedPath);

    if (h === 'ppt.cc' || h.endsWith('.ppt.cc')) {
      // Keep direct raster images (`https://ppt.cc/<id>@.jpg`) inline; suppress share pages & site assets.
      return isDirectRaster ? isSiteAsset : true;
    }
    if (h === 'meee.com.tw' || h.endsWith('.meee.com.tw')) {
      if (h === 'i.meee.com.tw') {
        // Direct CDN raster images (`i.meee.com.tw/<id>.jpg`) stay inline unless under a site-asset path.
        return isDirectRaster ? isSiteAsset : true;
      }
      if (h !== 'meee.com.tw' && h !== 'www.meee.com.tw') {
        // Non-CDN subdomains (`assets.meee.com.tw`, etc.) default-suppress.
        return true;
      }
      if (isSiteAsset) return true;
      const segs = decodedPath.split('/').filter(Boolean);
      // Only allow single-segment non-reserved image IDs (`meee.com.tw/<id>` or `meee.com.tw/<id>.jpg`)
      // and non-site-asset direct raster URLs; suppress homepage, reserved routes, album/video pages, and multi-segment paths.
      if (segs.length === 1 && !RESERVED_PATHS.has(segs[0].toLowerCase())) return false;
      return !isDirectRaster || segs.length === 0 || MEEE_SUBPATH_PREFIXES.has(segs[0].toLowerCase());
    }
    if (h === 'duk.tw' || h.endsWith('.duk.tw')) {
      return isDirectRaster ? isSiteAsset : true;
    }
    // All other allowlisted short-media hosts (`lurl.cc`, `myppt.cc`, `risu.io`, `drrop.cc`, `oktw.cc`, and any future host)
    // suppress all hosted URLs/subdomains from raw feed photos so link-card/OG graphics never leak.
    return true;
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
 * Builds up to 4 deduplicated Taiwan `MMDD` date password hints (e.g. `1221` for Dec 21)
 * from the entry/post publish time, today, and yesterday (Taipei UTC+8).
 */
export function buildDatePasswordCandidates(opts: {
  postCreatedAt?: number | null;
  now?: number;
} = {}): string[] {
  const nowMs = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const out: string[] = [];
  const push = (mmdd: string | null) => {
    if (!mmdd || out.includes(mmdd) || out.length >= 4) return;
    out.push(mmdd);
  };
  if (typeof opts.postCreatedAt === 'number' && Number.isFinite(opts.postCreatedAt) && opts.postCreatedAt > 0) {
    push(formatTaipeiMmdd(opts.postCreatedAt));
  }
  push(formatTaipeiMmdd(nowMs));
  push(formatTaipeiMmdd(nowMs - 24 * 60 * 60 * 1000));
  return out;
}

/**
 * Extracts all unique `lurl.cc` / `myppt.cc` share links from a ProseMirror document (or array of pages)
 * plus optional plain-text fields (such as `card.title` on single-line todos) across personal notes,
 * todos, chat entries, and feed posts (capped at `maxLinks`).
 */
export function extractShortMediaLinksFromDocs(
  docs: readonly (JSONNode | null | undefined)[],
  maxLinks = 12,
  extraTexts?: readonly (string | null | undefined)[],
): ParsedShortMediaLink[] {
  const out: ParsedShortMediaLink[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    if (out.length >= maxLinks) return;
    const parsed = parseShortMediaLink(raw);
    if (!parsed || seen.has(parsed.canonicalUrl)) return;
    seen.add(parsed.canonicalUrl);
    out.push(parsed);
  };
  if (extraTexts) {
    for (const txt of extraTexts) {
      if (typeof txt !== 'string' || !txt.trim() || out.length >= maxLinks) continue;
      for (const part of splitLinks(txt)) {
        if (part.href) add(part.href);
      }
    }
  }
  const walk = (node: JSONNode | null | undefined) => {
    if (!node || out.length >= maxLinks) return;
    if (node.type === 'codeBlock') return;
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      add(node.attrs.src);
      return;
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        add(String(linkMark.attrs?.href ?? ''));
      } else {
        for (const part of splitLinks(node.text)) {
          if (part.href) add(part.href);
        }
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  };
  for (const doc of docs) walk(doc);
  return out;
}
