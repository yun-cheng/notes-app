import { canonicalDcardExternalId, dcardForumDisplayName, parseDcardPostUrl } from './dcardParser';
import type { DcardComment, DcardGender, DcardQuotedPost, FeedPlatform, JSONNode } from './types';

export interface ParsedFeedItem {
  externalId: string;
  title: string;
  markdown: string;
  /** Optional pre-parsed TipTap document preserving rich platform styles (e.g. PTT ANSI colors/highlights). */
  contentDoc?: JSONNode;
  url?: string;
  author?: string;
  publishedAt: number;
  images: string[];
  pttBoard?: string;
  pttPushLabel?: string;
  pttPushScore?: number;
  pttCommentCount?: number;
  dcardForum?: string;
  dcardForumName?: string;
  dcardLikeCount?: number;
  dcardCommentCount?: number;
  dcardCollectionCount?: number;
  dcardImpressions?: number;
  dcardImpressionLabel?: string;
  dcardAuthorGender?: DcardGender;
  dcardAuthorAvatar?: string;
  dcardTopics?: string[];
  dcardQuotedPosts?: DcardQuotedPost[];
  dcardComments?: DcardComment[];
  dcardDetailSyncedAt?: number;
}

export interface ParsedFeed {
  title?: string;
  homeUrl?: string;
  items: ParsedFeedItem[];
}

export const FEED_PLATFORMS: readonly { id: FeedPlatform; label: string }[] = [
  { id: 'instagram', label: 'Instagram' },
  { id: 'threads', label: 'Threads' },
  { id: 'x', label: 'X' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'ptt', label: 'PTT' },
  { id: 'dcard', label: 'Dcard' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'reddit', label: 'Reddit' },
  { id: 'bluesky', label: 'Bluesky' },
  { id: 'mastodon', label: 'Mastodon' },
  { id: 'rss', label: 'RSS' },
  { id: 'web', label: 'Web' },
];

const PLATFORM_SET = new Set<string>(FEED_PLATFORMS.map((p) => p.id));

export function isFeedPlatform(value: unknown): value is FeedPlatform {
  return typeof value === 'string' && PLATFORM_SET.has(value);
}

export function feedPlatformLabel(platform: FeedPlatform | string | undefined): string {
  return FEED_PLATFORMS.find((p) => p.id === platform)?.label ?? 'Feed';
}

/** Infers the social platform from a feed URL (including RSSHub / RSS-Bridge routes) or feed title. */
export function detectFeedPlatform(url: string, title = ''): FeedPlatform {
  const hay = `${url} ${title}`.toLowerCase();
  if (/(?:instagram\.com|\/instagram\/|instagr\.am|\binstagram\b)/.test(hay)) return 'instagram';
  if (/(?:threads\.net|threads\.com|\/threads\/|\bthreads\b)/.test(hay)) return 'threads';
  if (/(?:twitter\.com|\/twitter\/|\/\/x\.com\/|fxtwitter|vxtwitter|\bx\.com\b)/.test(hay)) return 'x';
  if (/(?:facebook\.com|fb\.com|\/facebook\/|\bfacebook\b)/.test(hay)) return 'facebook';
  if (/(?:ptt\.cc|\/bbs\/[a-z0-9_.-]+\/|\bptt\b)/.test(hay)) return 'ptt';
  if (/(?:dcard\.tw|\/dcard\/|\bdcard\b)/.test(hay)) return 'dcard';
  if (/(?:youtube\.com|youtu\.be|\/youtube\/|\byoutube\b)/.test(hay)) return 'youtube';
  if (/(?:reddit\.com|redd\.it|\/reddit\/|\breddit\b)/.test(hay)) return 'reddit';
  if (/(?:bsky\.app|bsky\.social|\/bsky\/|\bbluesky\b)/.test(hay)) return 'bluesky';
  if (/(?:mastodon|\/mastodon\/|activitypub)/.test(hay)) return 'mastodon';
  return 'rss';
}

const MAX_IMAGES = 6;
const MAX_PARSED_ITEMS = 100;
const MAX_BODY_CHARS = 8_000;
const MAX_HTML_INPUT_CHARS = 64_000;
const MAX_TITLE_CHARS = 240;
const MAX_URL_CHARS = 2_048;
const MIN_VALID_EPOCH_MS = Date.UTC(1995, 0, 1);

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.0\./,
  /^192\.0\.2\./,
  /^192\.88\.99\./,
  /^192\.168\./,
  /^198\.1[89]\./,
  /^198\.51\.100\./,
  /^203\.0\.113\./,
  /^22[4-9]\./,
  /^2[3-5]\d\./,
];

function isPublicHost(url: URL): boolean {
  if (url.username || url.password || url.href.length > MAX_URL_CHARS) return false;
  if (url.port && url.port !== '80' && url.port !== '443') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host.includes('.') && !host.includes(':')) return false;
  if (
    host === 'localhost' ||
    host === 'metadata.goog' ||
    /\.(localhost|local|localdomain|internal|intranet|corp|lan|home|private|arpa)$/.test(host)
  ) {
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !PRIVATE_V4.some((r) => r.test(host));
  if (host.includes(':')) {
    if (host.includes('%')) return false;
    const first = host.split(':')[0];
    if (!first) return false;
    const h0 = parseInt(first, 16);
    if (!Number.isFinite(h0) || (h0 & 0xe000) !== 0x2000) return false;
    return !/^(2001:db8:|2001:0?0?0?0?:|2002:|3fff:0?)/i.test(host);
  }
  return true;
}

/**
 * Defense-in-depth UI helper for rendering external links: requires `http:` or `https:`, a non-empty hostname,
 * and no embedded credentials (`user:pass@host`) to prevent phishing or `javascript:`/`data:` injection.
 */
export function safeHttpHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return null;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|heic|heif)(?:$|[?#])/i;

function isImageMedia(url: string | undefined, rawType?: string, rawMedium?: string): boolean {
  if (!url) return false;
  const medium = (rawMedium ?? '').trim().toLowerCase();
  const type = (rawType ?? '').trim().toLowerCase();
  if (medium && medium !== 'image') return false;
  if (type) return type.startsWith('image/');
  if (medium === 'image') return true;
  return IMAGE_EXT_RE.test(url);
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
};

const fromCode = (m: string, cp: number) =>
  Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;

export function decodeEntities(raw: string): string {
  // Single-pass decode so sequences like `&amp;lt;` become `&lt;`, never `<`.
  return raw.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex?: string, dec?: string, name?: string) => {
    if (hex) return fromCode(m, parseInt(hex, 16));
    if (dec) return fromCode(m, Number(dec));
    if (name) return ENTITIES[name.toLowerCase()] ?? m;
    return m;
  });
}

function unwrapCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

export function cleanHttpUrl(raw: string | undefined | null, baseUrl?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return undefined;
    if (!isPublicHost(resolved)) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

function cleanHttpsImage(raw: string | undefined | null, baseUrl?: string): string | undefined {
  const url = cleanHttpUrl(raw, baseUrl);
  if (!url) return undefined;
  // Reject 1x1 tracking pixels.
  if (/(?:doubleclick\.net|feedburner\.com\/~|pixel\.wp\.com|\/1x1\.)/i.test(url)) return undefined;
  return url;
}

/** Extracts unique HTTPS image URLs from an HTML fragment (e.g. RSSHub Instagram/Threads/X content). */
export function extractImagesFromHtml(html: string, baseUrl?: string): string[] {
  const bounded = html.length > MAX_HTML_INPUT_CHARS ? html.slice(0, MAX_HTML_INPUT_CHARS) : html;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of bounded.matchAll(/<img\b[^>]{0,1000}>/gi)) {
    const tag = m[0];
    if (/\b(?:width|height)\s*=\s*["']?1["']?(?:\s|>|\/)/i.test(tag)) continue;
    const srcMatch = /\b(?:src|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const raw = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    const url = cleanHttpsImage(raw, baseUrl);
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
      if (out.length >= MAX_IMAGES) break;
    }
  }
  return out;
}

/** Strictly 1-to-1 ASCII lowercasing so UTF-16 slice offsets never shift on Unicode case expansions (e.g. `İ`). */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

function stripHtmlCommentsLinear(src: string): string {
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf('<!--', pos);
    if (start < 0) {
      out += src.slice(pos);
      break;
    }
    out += src.slice(pos, start);
    const end = src.indexOf('-->', start + 4);
    if (end < 0) break;
    pos = end + 3;
  }
  return out;
}

function findCloseTagLinear(lower: string, tag: string, from: number, skipCdata = false): { start: number; end: number } | null {
  const needle = `</${tag}`;
  let idx = from;
  while (idx < lower.length) {
    const closeIdx = lower.indexOf(needle, idx);
    if (closeIdx < 0) return null;
    if (skipCdata) {
      const cdataStart = lower.indexOf('<![cdata[', idx);
      if (cdataStart >= 0 && cdataStart < closeIdx) {
        const cdataEnd = lower.indexOf(']]>', cdataStart + 9);
        if (cdataEnd < 0) return null;
        idx = cdataEnd + 3;
        continue;
      }
    }
    let end = closeIdx + needle.length;
    while (end < lower.length && (lower[end] === ' ' || lower[end] === '\t' || lower[end] === '\n' || lower[end] === '\r')) end++;
    if (lower[end] === '>') return { start: closeIdx, end: end + 1 };
    idx = closeIdx + needle.length;
  }
  return null;
}

/** Strips paired/self-closing non-content blocks (`script`, `style`, `iframe`, `noscript`, `svg`) of ANY size in O(N). */
function stripNonContentBlocks(src: string): string {
  const lower = asciiLower(src);
  const openRe = /<(script|style|iframe|noscript|svg)(?=[\s/>])[^<>]*>/gi;
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(src)) !== null) {
    const openStart = m.index;
    const openTag = m[0];
    const openEnd = openStart + openTag.length;
    out += src.slice(pos, openStart);
    if (openTag.endsWith('/>')) {
      pos = openEnd;
      continue;
    }
    const close = findCloseTagLinear(lower, m[1].toLowerCase(), openEnd);
    if (!close) {
      pos = src.length;
      break;
    }
    pos = close.end;
    openRe.lastIndex = close.end;
  }
  if (pos < src.length) out += src.slice(pos);
  return out;
}

/** Converts an RSS/Atom/JSON-Feed HTML snippet into clean readable Markdown (stripping images/scripts). */
export function feedHtmlToMarkdown(html: string, baseUrl?: string): string {
  let src = html.length > MAX_HTML_INPUT_CHARS ? html.slice(0, MAX_HTML_INPUT_CHARS) : html;
  // Strip comments and non-content blocks of any size (even > 20 KB) in strict O(N) time.
  src = stripNonContentBlocks(stripHtmlCommentsLinear(src)).replace(/<(?:img|video|source|audio|hr)\b[^<>]{0,1000}\/?>/gi, '\n');

  // Keep entity decoding to a single final pass so `&lt;...&gt;` inside links/blockquotes is never stripped as HTML.
  // Require whitespace before `href=` so `data-href=` is never misread as the link target.
  src = src
    .replace(
      /<a\b[^<>]{0,600}?\s+href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+))[^<>]{0,400}>([^<]{0,500}(?:<(?!\/a\b)[^<>]{0,200}>[^<]{0,500}){0,8})<\/a\s*>/gi,
      (_, a: string | undefined, b: string | undefined, c: string | undefined, inner: string) => {
        const href = cleanHttpUrl(a ?? b ?? c, baseUrl);
        const label = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '');
        if (!label) return '';
        if (!href) return label;
        if (decodeEntities(label) === href) return href;
        const safeHref = href.replace(/\(/g, '%28').replace(/\)/g, '%29');
        return `[${label}](${safeHref})`;
      },
    )
    .replace(/<(strong|b)\b[^>]{0,200}>([^<]{0,500}(?:<(?!\/\1\b)[^>]{0,200}>[^<]{0,500}){0,4})<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `**${t}**` : '';
    })
    .replace(/<(em|i)\b[^>]{0,200}>([^<]{0,500}(?:<(?!\/\1\b)[^>]{0,200}>[^<]{0,500}){0,4})<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `*${t}*` : '';
    })
    .replace(/<blockquote\b[^>]{0,200}>([\s\S]{0,4000}?)<\/blockquote\s*>/gi, (_, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return t ? `\n\n> ${t}\n\n` : '\n';
    })
    .replace(/<li\b[^>]{0,200}>([\s\S]{0,1500}?)<\/li\s*>/gi, (_, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return t ? `\n- ${t}` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|h[1-6]|ul|ol|figure|figcaption|tr)\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  const cleaned = decodeEntities(src)
    .replace(/\r\n|\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (cleaned.length <= MAX_BODY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_BODY_CHARS).trimEnd()}…`;
}

function parseTimestamp(raw: unknown, fallback: number): number {
  let ms = NaN;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    ms = raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  } else if (typeof raw === 'string' && raw.trim()) {
    ms = Date.parse(raw.trim());
  }
  return Number.isFinite(ms) && ms >= MIN_VALID_EPOCH_MS ? ms : fallback;
}

function cleanTitle(raw: string | undefined): string {
  if (!raw) return '';
  const t = decodeEntities(unwrapCdata(raw).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  return t.length > MAX_TITLE_CHARS ? `${t.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : t;
}

function fallbackExternalId(parts: (string | undefined)[]): string {
  const joined = parts.filter(Boolean).join('|').trim();
  if (!joined) return '';
  // Deterministic FNV-1a 64-bit hex fingerprint for items missing guid/id/url.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < joined.length; i++) {
    const c = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `h:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Normalizes a feed item's externalId to ≤ 240 chars without prefix-truncation collisions (e.g. Google News RSS
 * URLs > 260 chars whose unique token sits near the end): preserves short IDs verbatim and appends a 64-bit hash
 * suffix for long IDs.
 */
export function normalizeExternalId(raw: string | undefined): string {
  const cleaned = decodeEntities(unwrapCdata(raw ?? '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= 240) return cleaned;
  return `${cleaned.slice(0, 220)}#${fallbackExternalId([cleaned])}`;
}

function dedupeImages(candidates: (string | undefined)[], baseUrl?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const url = cleanHttpsImage(c, baseUrl);
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
      if (out.length >= MAX_IMAGES) break;
    }
  }
  return out;
}

/** Linear-time XML element extractor (`<item>...</item>` or `<entry>...</entry>`) skipping CDATA sections (zero ReDoS). */
function extractTagBlocks(xml: string, tagName: 'item' | 'entry', limit: number): string[] {
  const lower = asciiLower(xml);
  const openNeedle = `<${tagName}`;
  const blocks: string[] = [];
  let pos = 0;
  while (blocks.length < limit && pos < xml.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) break;
    // Skip any CDATA section occurring before this candidate open tag.
    const cdataStart = lower.indexOf('<![cdata[', pos);
    if (cdataStart >= 0 && cdataStart < start) {
      const cdataEnd = lower.indexOf(']]>', cdataStart + 9);
      if (cdataEnd < 0) break;
      pos = cdataEnd + 3;
      continue;
    }
    const afterName = lower[start + openNeedle.length];
    if (afterName !== '>' && afterName !== ' ' && afterName !== '\t' && afterName !== '\n' && afterName !== '\r' && afterName !== '/') {
      pos = start + openNeedle.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start + openNeedle.length);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }
    const close = findCloseTagLinear(lower, tagName, openEnd + 1, true);
    if (!close) break;
    blocks.push(xml.slice(openEnd + 1, close.start));
    pos = close.end;
  }
  return blocks;
}

function parseJsonFeed(text: string, feedUrl: string, now: number): ParsedFeed | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!Array.isArray(obj.items)) return null;

  const homeUrl = cleanHttpUrl(typeof obj.home_page_url === 'string' ? obj.home_page_url : undefined, feedUrl);
  const feedTitle = typeof obj.title === 'string' ? cleanTitle(obj.title) : undefined;
  const items: ParsedFeedItem[] = [];

  for (const rawItem of obj.items) {
    if (items.length >= MAX_PARSED_ITEMS) break;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const it = rawItem as Record<string, unknown>;
    const url = cleanHttpUrl(typeof it.url === 'string' ? it.url : typeof it.external_url === 'string' ? it.external_url : undefined, homeUrl ?? feedUrl);
    const title = cleanTitle(typeof it.title === 'string' ? it.title : '');
    const html = typeof it.content_html === 'string' ? it.content_html : '';
    const plain = typeof it.content_text === 'string' ? it.content_text.trim() : typeof it.summary === 'string' ? it.summary.trim() : '';
    const markdown = html ? feedHtmlToMarkdown(html, url ?? homeUrl ?? feedUrl) : plain.slice(0, MAX_BODY_CHARS);

    let author: string | undefined;
    if (Array.isArray(it.authors) && it.authors.length > 0) {
      const first = it.authors[0] as Record<string, unknown> | null;
      if (first && typeof first.name === 'string' && first.name.trim()) author = first.name.trim().slice(0, 120);
    } else if (it.author && typeof it.author === 'object') {
      const name = (it.author as Record<string, unknown>).name;
      if (typeof name === 'string' && name.trim()) author = name.trim().slice(0, 120);
    }

    const imageCandidates: (string | undefined)[] = [];
    if (typeof it.image === 'string') imageCandidates.push(it.image);
    if (typeof it.banner_image === 'string') imageCandidates.push(it.banner_image);
    if (Array.isArray(it.attachments)) {
      for (const att of it.attachments) {
        if (!att || typeof att !== 'object') continue;
        const a = att as Record<string, unknown>;
        const mime = typeof a.mime_type === 'string' ? a.mime_type : '';
        if (typeof a.url === 'string' && isImageMedia(a.url, mime)) imageCandidates.push(a.url);
      }
    }
    if (html) imageCandidates.push(...extractImagesFromHtml(html, url ?? homeUrl ?? feedUrl));
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);

    const rawId = typeof it.id === 'string' || typeof it.id === 'number' ? String(it.id).trim() : '';
    const rawDate = typeof it.date_published === 'string' ? it.date_published : typeof it.date_modified === 'string' ? it.date_modified : undefined;
    const externalId = normalizeExternalId(rawId) || normalizeExternalId(url) || fallbackExternalId([title, markdown, author, rawDate, ...images]);
    const publishedAt = parseTimestamp(it.date_published ?? it.date_modified, now);

    if (!externalId || (!title && !markdown && !images.length && !url)) continue;
    items.push({ externalId, title, markdown, url, author, publishedAt, images });
  }

  return { title: feedTitle, homeUrl, items };
}

function readTagWithAttrs(xml: string, names: string[]): { value: string; attrs: Map<string, string> } | undefined {
  const lower = asciiLower(xml);
  for (const name of names) {
    const lowerName = name.toLowerCase();
    const openNeedle = `<${lowerName}`;
    let pos = 0;
    while (pos < xml.length) {
      const start = lower.indexOf(openNeedle, pos);
      if (start < 0) break;
      const cdataStart = lower.indexOf('<![cdata[', pos);
      if (cdataStart >= 0 && cdataStart < start) {
        const cdataEnd = lower.indexOf(']]>', cdataStart + 9);
        if (cdataEnd < 0) break;
        pos = cdataEnd + 3;
        continue;
      }
      const afterName = lower[start + openNeedle.length];
      if (afterName !== '>' && afterName !== ' ' && afterName !== '\t' && afterName !== '\n' && afterName !== '\r' && afterName !== '/') {
        pos = start + openNeedle.length;
        continue;
      }
      const openEnd = xml.indexOf('>', start + openNeedle.length);
      if (openEnd < 0) break;
      const rawAttrs = xml.slice(start + openNeedle.length, openEnd);
      // Skip self-closing empty tags like `<summary/>` or `<summary type="html" />` so fallback tags can still match.
      if (rawAttrs.trimEnd().endsWith('/')) {
        pos = openEnd + 1;
        continue;
      }
      const close = findCloseTagLinear(lower, lowerName, openEnd + 1, true);
      if (!close) break;
      return {
        value: unwrapCdata(xml.slice(openEnd + 1, close.start)).trim(),
        attrs: rawAttrs.trim() ? readAttrs(rawAttrs) : new Map(),
      };
    }
  }
  return undefined;
}

function readTag(xml: string, names: string[]): string | undefined {
  return readTagWithAttrs(xml, names)?.value;
}

export function readAttrs(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const a of tag.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? '');
  }
  return attrs;
}

function parseAtomFeed(xml: string, feedUrl: string, now: number): ParsedFeed {
  const firstEntryIdx = xml.search(/<entry(?:\s|>)/i);
  const head = firstEntryIdx >= 0 ? xml.slice(0, firstEntryIdx) : xml;
  const feedTitle = cleanTitle(readTag(head, ['title']));
  let homeUrl: string | undefined;
  for (const m of head.matchAll(/<link\b[^>]{0,500}>/gi)) {
    const attrs = readAttrs(m[0]);
    const rel = (attrs.get('rel') ?? 'alternate').toLowerCase();
    if (rel === 'alternate' && attrs.get('href')) {
      homeUrl = cleanHttpUrl(attrs.get('href'), feedUrl);
      if (homeUrl) break;
    }
  }

  const items: ParsedFeedItem[] = [];
  for (const block of extractTagBlocks(xml, 'entry', MAX_PARSED_ITEMS)) {
    const title = cleanTitle(readTag(block, ['title']));
    let url: string | undefined;
    const imageCandidates: (string | undefined)[] = [];
    for (const lm of block.matchAll(/<link\b[^>]{0,600}>/gi)) {
      const attrs = readAttrs(lm[0]);
      const rel = (attrs.get('rel') ?? 'alternate').toLowerCase();
      const href = attrs.get('href');
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (rel === 'enclosure' && isImageMedia(href, type)) {
        imageCandidates.push(href);
      } else if (!url && (rel === 'alternate' || !attrs.has('rel')) && href) {
        url = cleanHttpUrl(href, homeUrl ?? feedUrl);
      }
    }
    for (const mm of block.matchAll(/<media:(?:content|thumbnail)\b[^>]{0,600}>/gi)) {
      const attrs = readAttrs(mm[0]);
      const mediaUrl = attrs.get('url');
      const isThumb = mm[0].toLowerCase().startsWith('<media:thumbnail');
      const type = attrs.get('type');
      const medium = attrs.get('medium');
      if (isThumb ? !type || type.toLowerCase().startsWith('image/') : isImageMedia(mediaUrl, type, medium)) {
        imageCandidates.push(mediaUrl);
      }
    }

    const bodyTag = readTagWithAttrs(block, ['content', 'summary', 'media:description']);
    const bodyType = (bodyTag?.attrs.get('type') ?? '').toLowerCase();
    const rawBody = bodyTag?.value ?? '';
    let markdown: string;
    if (bodyType === 'text') {
      markdown = decodeEntities(rawBody).replace(/\r\n|\r/g, '\n').trim().slice(0, MAX_BODY_CHARS);
    } else {
      const decodedBody = rawBody.includes('&lt;') && !rawBody.includes('<') ? decodeEntities(rawBody) : rawBody;
      imageCandidates.push(...extractImagesFromHtml(decodedBody, url ?? homeUrl ?? feedUrl));
      markdown = feedHtmlToMarkdown(decodedBody, url ?? homeUrl ?? feedUrl);
    }
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);

    const authorBlock = readTag(block, ['author']) ?? '';
    const author = cleanTitle(readTag(authorBlock, ['name']) ?? readTag(block, ['dc:creator'])) || undefined;
    const id = normalizeExternalId(readTag(block, ['id']));
    const rawDate = readTag(block, ['published', 'updated', 'dc:date']);
    const publishedAt = parseTimestamp(rawDate, now);
    const externalId = id || normalizeExternalId(url) || fallbackExternalId([title, markdown, author, rawDate, ...images]);

    if (!externalId || (!title && !markdown && !images.length && !url)) continue;
    items.push({ externalId, title, markdown, url, author, publishedAt, images });
  }

  return { title: feedTitle || undefined, homeUrl, items };
}

function parseRssFeed(xml: string, feedUrl: string, now: number): ParsedFeed {
  const firstItemIdx = xml.search(/<item(?:\s|>)/i);
  const head = firstItemIdx >= 0 ? xml.slice(0, firstItemIdx) : xml;
  const feedTitle = cleanTitle(readTag(head, ['title']));
  const homeUrl = cleanHttpUrl(readTag(head, ['link']), feedUrl);

  const items: ParsedFeedItem[] = [];
  for (const block of extractTagBlocks(xml, 'item', MAX_PARSED_ITEMS)) {
    const title = cleanTitle(readTag(block, ['title']));
    const url = cleanHttpUrl(readTag(block, ['link']), homeUrl ?? feedUrl);
    const imageCandidates: (string | undefined)[] = [];

    for (const em of block.matchAll(/<enclosure\b[^>]{0,600}>/gi)) {
      const attrs = readAttrs(em[0]);
      const encUrl = attrs.get('url');
      if (isImageMedia(encUrl, attrs.get('type'))) imageCandidates.push(encUrl);
    }
    for (const mm of block.matchAll(/<media:(?:content|thumbnail)\b[^>]{0,600}>/gi)) {
      const attrs = readAttrs(mm[0]);
      const mediaUrl = attrs.get('url');
      const isThumb = mm[0].toLowerCase().startsWith('<media:thumbnail');
      const type = attrs.get('type');
      const medium = attrs.get('medium');
      if (isThumb ? !type || type.toLowerCase().startsWith('image/') : isImageMedia(mediaUrl, type, medium)) {
        imageCandidates.push(mediaUrl);
      }
    }

    const rawBody = readTag(block, ['content:encoded', 'description', 'media:description']) ?? '';
    const decodedBody = rawBody.includes('&lt;') && !rawBody.includes('<') ? decodeEntities(rawBody) : rawBody;
    imageCandidates.push(...extractImagesFromHtml(decodedBody, url ?? homeUrl ?? feedUrl));
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);
    const markdown = feedHtmlToMarkdown(decodedBody, url ?? homeUrl ?? feedUrl);

    const author = cleanTitle(readTag(block, ['dc:creator', 'author', 'itunes:author'])) || undefined;
    const guid = normalizeExternalId(readTag(block, ['guid']));
    const rawDate = readTag(block, ['pubDate', 'dc:date', 'published', 'updated']);
    const publishedAt = parseTimestamp(rawDate, now);
    const externalId = guid || normalizeExternalId(url) || fallbackExternalId([title, markdown, author, rawDate, ...images]);

    if (!externalId || (!title && !markdown && !images.length && !url)) continue;
    items.push({ externalId, title, markdown, url, author, publishedAt, images });
  }

  return { title: feedTitle || undefined, homeUrl, items };
}

function enrichDcardItems(feed: ParsedFeed | null): ParsedFeed | null {
  if (!feed) return null;
  return {
    ...feed,
    items: feed.items.map((item) => {
      const parsed = item.url ? parseDcardPostUrl(item.url) : null;
      if (!parsed) return item;
      const dcardForum = item.dcardForum ?? parsed.forum;
      const dcardForumName = dcardForum ? dcardForumDisplayName(dcardForum, item.dcardForumName) : item.dcardForumName;
      const canonicalId = canonicalDcardExternalId(parsed.postId, dcardForum);
      return {
        ...item,
        externalId: canonicalId || item.externalId,
        url: parsed.canonicalUrl,
        ...(dcardForum ? { dcardForum } : {}),
        ...(dcardForumName ? { dcardForumName } : {}),
      };
    }),
  };
}

/** Parses RSS 2.0, Atom 1.0, or JSON Feed 1.x text into normalized items. Returns null if unrecognized. */
export function parseFeedDocument(text: string, feedUrl: string, now = Date.now()): ParsedFeed | null {
  const trimmed = text.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return enrichDcardItems(parseJsonFeed(trimmed, feedUrl, now));
  }
  // Never misclassify an HTML webpage (whose inline scripts/comments mention `<item>` or `<feed>`) as RSS/Atom —
  // returning null allows Feedly-style `<link rel="alternate">` auto-discovery to run.
  if (/^(?:<!doctype\s+html\b|<html(?:\s|>))/i.test(trimmed)) {
    return null;
  }
  if (/<feed(?:\s|>)/i.test(trimmed) && !/<rss(?:\s|>)/i.test(trimmed)) {
    return enrichDcardItems(parseAtomFeed(trimmed, feedUrl, now));
  }
  if (/<(?:rss|rdf:RDF|channel|item)(?:\s|>)/i.test(trimmed)) {
    return enrichDcardItems(parseRssFeed(trimmed, feedUrl, now));
  }
  return null;
}

const FEED_MIME_PRIORITY: Record<string, number> = {
  'application/feed+json': 3,
  'application/atom+xml': 3,
  'application/rss+xml': 3,
  'application/xml': 2,
  'text/xml': 2,
  // Generic `application/json` (e.g. WordPress `wp-json`) is ranked last so real RSS/Atom/JSON Feed links win.
  'application/json': 1,
};

/**
 * Discovers `<link rel="alternate" type="application/rss+xml|atom+xml|feed+json">` feed URLs
 * from a regular webpage HTML document (Feedly-style URL auto-discovery).
 */
export function discoverFeedLinks(
  html: string,
  pageUrl: string,
): { url: string; title?: string; type: string }[] {
  // Feed alternate links live inside <head>; bounding scan avoids parsing huge HTML bodies.
  const headEnd = html.search(/<\/head\s*>/i);
  const rawHead = headEnd > 0 ? html.slice(0, Math.min(headEnd, 64_000)) : html.slice(0, 64_000);
  const head = rawHead.replace(/<!--[\s\S]*?-->/g, '');
  const found: { url: string; title?: string; type: string; rank: number }[] = [];
  const normalizedPage = cleanHttpUrl(pageUrl);
  const seen = new Set<string>(normalizedPage ? [normalizedPage] : []);

  for (const m of head.matchAll(/<link\b[^>]{0,800}>/gi)) {
    const attrs = readAttrs(m[0]);
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    if (!rel.includes('alternate')) continue;
    const rawType = (attrs.get('type') ?? '').split(';')[0].trim().toLowerCase();
    const rank = FEED_MIME_PRIORITY[rawType];
    if (!rank) continue;
    const href = cleanHttpUrl(attrs.get('href'), pageUrl);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const title = cleanTitle(attrs.get('title')) || undefined;
    found.push({ url: href, title, type: rawType, rank });
    if (found.length >= 10) break;
  }

  found.sort((a, b) => b.rank - a.rank);
  return found.map(({ url, title, type }) => ({ url, ...(title ? { title } : {}), type }));
}
