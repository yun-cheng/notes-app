/**
 * Pure domain helpers for Taiwan short-link media hosts (`lurl.cc`, `myppt.cc`, `ppt.cc`,
 * `meee.com.tw`, `duk.tw`, and `risu.io`) frequently shared on Dcard and PTT posts/comments.
 *
 * These URLs point to standalone HTML share pages (often protected by an `MMDD` date password
 * such as `1221` for Dec 21) rather than direct raster images, so they must NEVER be treated
 * as inline `<img>` URLs or auto-fetched without an explicit user click.
 */

import { splitLinks } from './content';
import type { JSONNode } from './types';

export type ShortMediaHost = 'lurl.cc' | 'myppt.cc' | 'ppt.cc' | 'meee.com.tw' | 'duk.tw' | 'risu.io';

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
  'ppt.cc': { host: 'ppt.cc', label: 'ppt.cc' },
  'www.ppt.cc': { host: 'ppt.cc', label: 'ppt.cc' },
  'meee.com.tw': { host: 'meee.com.tw', label: 'meee.com.tw' },
  'www.meee.com.tw': { host: 'meee.com.tw', label: 'meee.com.tw' },
  'duk.tw': { host: 'duk.tw', label: 'duk.tw' },
  'www.duk.tw': { host: 'duk.tw', label: 'duk.tw' },
  'risu.io': { host: 'risu.io', label: 'risu.io' },
  'www.risu.io': { host: 'risu.io', label: 'risu.io' },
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

const MEEE_SUBPATH_PREFIXES = new Set(['a', 'v', 'album', 's', 'p']);

/**
 * Parses and strictly validates an allowlisted short-link media share page URL
 * (`lurl.cc`, `myppt.cc`, `ppt.cc`, `duk.tw`, `risu.io`, and `meee.com.tw` album/video/share routes).
 * Rejects direct raster image paths (e.g. `https://lurl.cc/foo.jpg`), root homepages,
 * non-public ports, embedded credentials, and reserved site routes.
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
  if (u.port && u.port !== '80' && u.port !== '443') return null;

  const mapped = HOST_MAP[u.hostname.toLowerCase()];
  if (!mapped) return null;

  const segments = u.pathname.split('/').filter(Boolean);
  if (mapped.host === 'meee.com.tw') {
    if (segments.length !== 2) return null;
    const prefix = segments[0].toLowerCase();
    const code = segments[1];
    if (!MEEE_SUBPATH_PREFIXES.has(prefix) || !code || RASTER_EXT_RE.test(code) || !SHORT_CODE_RE.test(code)) {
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

/**
 * True when `raw` is a generic link-card / site-hosted preview graphic on an allowlisted short-media host
 * (such as `https://myppt.cc/images/link-card.png` or `https://lurl.cc/...`).
 * Note: direct raster image URLs on image-hosting CDN subdomains (e.g. `https://i.meee.com.tw/abc.jpg` or
 * `https://duk.tw/abc.jpg`) are NOT suppressed so direct uploaded images still render inline!
 */
export function isShortMediaHostedUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'lurl.cc' ||
      h.endsWith('.lurl.cc') ||
      h === 'myppt.cc' ||
      h.endsWith('.myppt.cc') ||
      h === 'risu.io' ||
      h.endsWith('.risu.io')
    ) {
      return true;
    }
    if (h === 'ppt.cc' || h.endsWith('.ppt.cc')) {
      const path = u.pathname.toLowerCase();
      // Keep direct raster images (`https://ppt.cc/<id>@.jpg`) inline; suppress share pages & site assets.
      if (RASTER_EXT_RE.test(path)) {
        return /(?:^|\/)(?:images?|static|assets|og|share|meta|logo|brand|default)\b/i.test(path);
      }
      return true;
    }
    if (h === 'meee.com.tw' || h === 'www.meee.com.tw') {
      const segs = u.pathname.split('/').filter(Boolean);
      // Keep single-segment `meee.com.tw/<id>` direct image links untouched; only flag album/video/share pages or OG assets.
      if (segs.length === 2 && MEEE_SUBPATH_PREFIXES.has(segs[0].toLowerCase())) return true;
      return /(?:^|\/)(?:images?|static|assets|og|share|meta|logo|brand|default)\b/i.test(u.pathname);
    }
    if (h === 'duk.tw' || h === 'www.duk.tw') {
      const path = u.pathname.toLowerCase();
      if (RASTER_EXT_RE.test(path)) {
        return /(?:^|\/)(?:images?|static|assets|og|share|meta|logo|brand|default)\b/i.test(path);
      }
      return true;
    }
    return false;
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
