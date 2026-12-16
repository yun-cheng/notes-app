import type { FeedPlatform } from './types';

export interface ParsedFeedItem {
  externalId: string;
  title: string;
  markdown: string;
  url?: string;
  author?: string;
  publishedAt: number;
  images: string[];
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
  if (/(?:youtube\.com|youtu\.be|\/youtube\/|\byoutube\b)/.test(hay)) return 'youtube';
  if (/(?:reddit\.com|redd\.it|\/reddit\/|\breddit\b)/.test(hay)) return 'reddit';
  if (/(?:bsky\.app|bsky\.social|\/bsky\/|\bbluesky\b)/.test(hay)) return 'bluesky';
  if (/(?:mastodon|\/mastodon\/|activitypub)/.test(hay)) return 'mastodon';
  return 'rss';
}

const MAX_IMAGES = 6;
const MAX_BODY_CHARS = 8_000;
const MAX_TITLE_CHARS = 240;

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

function decodeEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => fromCode(m, parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d: string) => fromCode(m, Number(d)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

function unwrapCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function cleanHttpUrl(raw: string | undefined | null, baseUrl?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed) return undefined;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return undefined;
    if (resolved.username || resolved.password) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

function cleanHttpsImage(raw: string | undefined | null, baseUrl?: string): string | undefined {
  const url = cleanHttpUrl(raw, baseUrl);
  if (!url) return undefined;
  // Reject tiny 1x1 tracking pixels and non-https images for mixed-content safety.
  if (!url.startsWith('https://')) return undefined;
  if (/(?:doubleclick\.net|feedburner\.com\/~|pixel\.wp\.com|\/1x1\.)/i.test(url)) return undefined;
  return url;
}

/** Extracts unique HTTPS image URLs from an HTML fragment (e.g. RSSHub Instagram/Threads/X content). */
export function extractImagesFromHtml(html: string, baseUrl?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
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

/** Converts an RSS/Atom/JSON-Feed HTML snippet into clean readable Markdown (stripping images/scripts). */
export function feedHtmlToMarkdown(html: string, baseUrl?: string): string {
  let src = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:img|video|source|audio|hr)\b[^>]*\/?>/gi, '\n');

  src = src
    .replace(
      /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]{0,600}?)<\/a\s*>/gi,
      (_, a: string | undefined, b: string | undefined, c: string | undefined, inner: string) => {
        const href = cleanHttpUrl(a ?? b ?? c, baseUrl);
        const label = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '');
        if (!label) return '';
        if (!href) return label;
        // Avoid noisy `[https://example.com](https://example.com)` when label equals href.
        if (label === href) return href;
        const safeHref = href.replace(/\(/g, '%28').replace(/\)/g, '%29');
        return `[${label}](${safeHref})`;
      },
    )
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `**${t}**` : '';
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `*${t}*` : '';
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (_, inner: string) => {
      const t = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return t ? `\n\n> ${t}\n\n` : '\n';
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi, (_, inner: string) => {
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
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Handle Unix seconds vs milliseconds.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function cleanTitle(raw: string | undefined): string {
  if (!raw) return '';
  const t = decodeEntities(unwrapCdata(raw).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  return t.length > MAX_TITLE_CHARS ? `${t.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : t;
}

function fallbackExternalId(parts: (string | undefined)[]): string {
  const joined = parts.filter(Boolean).join('|').trim();
  if (!joined) return `anon-${Math.random().toString(36).slice(2, 10)}`;
  // Lightweight deterministic FNV-1a 64-bit hex fingerprint for items missing guid/id/url.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < joined.length; i++) {
    const c = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `h:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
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
        if (typeof a.url === 'string' && (!mime || mime.startsWith('image/'))) imageCandidates.push(a.url);
      }
    }
    if (html) imageCandidates.push(...extractImagesFromHtml(html, url ?? homeUrl ?? feedUrl));
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);

    const rawId = typeof it.id === 'string' || typeof it.id === 'number' ? String(it.id).trim() : '';
    const externalId = (rawId || url || fallbackExternalId([title, markdown, author])).slice(0, 240);
    const publishedAt = parseTimestamp(it.date_published ?? it.date_modified, now);

    if (!title && !markdown && !images.length && !url) continue;
    items.push({ externalId, title, markdown, url, author, publishedAt, images });
  }

  return { title: feedTitle, homeUrl, items };
}

function readTag(xml: string, names: string[]): string | undefined {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}\\s*>`, 'i');
    const m = re.exec(xml);
    if (m?.[1] !== undefined) return unwrapCdata(m[1]).trim();
  }
  return undefined;
}

function readAttrs(tag: string): Map<string, string> {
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
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = readAttrs(m[0]);
    const rel = (attrs.get('rel') ?? 'alternate').toLowerCase();
    if (rel === 'alternate' && attrs.get('href')) {
      homeUrl = cleanHttpUrl(attrs.get('href'), feedUrl);
      if (homeUrl) break;
    }
  }

  const items: ParsedFeedItem[] = [];
  for (const entryMatch of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry\s*>/gi)) {
    const block = entryMatch[1];
    const title = cleanTitle(readTag(block, ['title']));
    let url: string | undefined;
    const imageCandidates: (string | undefined)[] = [];
    for (const lm of block.matchAll(/<link\b[^>]*>/gi)) {
      const attrs = readAttrs(lm[0]);
      const rel = (attrs.get('rel') ?? 'alternate').toLowerCase();
      const href = attrs.get('href');
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (rel === 'enclosure' && type.startsWith('image/')) {
        imageCandidates.push(href);
      } else if (!url && (rel === 'alternate' || !attrs.has('rel')) && href) {
        url = cleanHttpUrl(href, homeUrl ?? feedUrl);
      }
    }
    for (const mm of block.matchAll(/<media:(?:content|thumbnail)\b[^>]*>/gi)) {
      const attrs = readAttrs(mm[0]);
      const medium = (attrs.get('medium') ?? '').toLowerCase();
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (!type || type.startsWith('image/') || medium === 'image' || mm[0].toLowerCase().startsWith('<media:thumbnail')) {
        imageCandidates.push(attrs.get('url'));
      }
    }

    const rawBody = readTag(block, ['content', 'summary', 'media:description']) ?? '';
    const decodedBody = rawBody.includes('&lt;') && !rawBody.includes('<') ? decodeEntities(rawBody) : rawBody;
    imageCandidates.push(...extractImagesFromHtml(decodedBody, url ?? homeUrl ?? feedUrl));
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);
    const markdown = feedHtmlToMarkdown(decodedBody, url ?? homeUrl ?? feedUrl);

    const authorBlock = readTag(block, ['author']) ?? '';
    const author = cleanTitle(readTag(authorBlock, ['name']) ?? readTag(block, ['dc:creator'])) || undefined;
    const id = cleanTitle(readTag(block, ['id']));
    const publishedAt = parseTimestamp(readTag(block, ['published', 'updated', 'dc:date']), now);
    const externalId = (id || url || fallbackExternalId([title, markdown, author])).slice(0, 240);

    if (!title && !markdown && !images.length && !url) continue;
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
  for (const itemMatch of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)) {
    const block = itemMatch[1];
    const title = cleanTitle(readTag(block, ['title']));
    const url = cleanHttpUrl(readTag(block, ['link']), homeUrl ?? feedUrl);
    const imageCandidates: (string | undefined)[] = [];

    for (const em of block.matchAll(/<enclosure\b[^>]*>/gi)) {
      const attrs = readAttrs(em[0]);
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (!type || type.startsWith('image/')) imageCandidates.push(attrs.get('url'));
    }
    for (const mm of block.matchAll(/<media:(?:content|thumbnail)\b[^>]*>/gi)) {
      const attrs = readAttrs(mm[0]);
      const medium = (attrs.get('medium') ?? '').toLowerCase();
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (!type || type.startsWith('image/') || medium === 'image' || mm[0].toLowerCase().startsWith('<media:thumbnail')) {
        imageCandidates.push(attrs.get('url'));
      }
    }

    const rawBody = readTag(block, ['content:encoded', 'description', 'media:description']) ?? '';
    const decodedBody = rawBody.includes('&lt;') && !rawBody.includes('<') ? decodeEntities(rawBody) : rawBody;
    imageCandidates.push(...extractImagesFromHtml(decodedBody, url ?? homeUrl ?? feedUrl));
    const images = dedupeImages(imageCandidates, url ?? homeUrl ?? feedUrl);
    const markdown = feedHtmlToMarkdown(decodedBody, url ?? homeUrl ?? feedUrl);

    const author = cleanTitle(readTag(block, ['dc:creator', 'author', 'itunes:author'])) || undefined;
    const guid = cleanTitle(readTag(block, ['guid']));
    const publishedAt = parseTimestamp(readTag(block, ['pubDate', 'dc:date', 'published', 'updated']), now);
    const externalId = (guid || url || fallbackExternalId([title, markdown, author])).slice(0, 240);

    if (!title && !markdown && !images.length && !url) continue;
    items.push({ externalId, title, markdown, url, author, publishedAt, images });
  }

  return { title: feedTitle || undefined, homeUrl, items };
}

/** Parses RSS 2.0, Atom 1.0, or JSON Feed 1.x text into normalized items. Returns null if unrecognized. */
export function parseFeedDocument(text: string, feedUrl: string, now = Date.now()): ParsedFeed | null {
  const trimmed = text.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return parseJsonFeed(trimmed, feedUrl, now);
  }
  if (/<feed(?:\s|>)/i.test(trimmed) && !/<rss(?:\s|>)/i.test(trimmed)) {
    return parseAtomFeed(trimmed, feedUrl, now);
  }
  if (/<(?:rss|rdf:RDF|channel|item)(?:\s|>)/i.test(trimmed)) {
    return parseRssFeed(trimmed, feedUrl, now);
  }
  return null;
}
