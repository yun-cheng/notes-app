import { isLoginWall } from '../src/domain/linkAddress';
import type { Hono } from 'hono';
import { isShortMediaHostedUrl } from '../src/domain/shortMediaLink';
import type { LinkPreview } from '../src/sync/protocol';
import type { AppEnv } from './db';
import { allowlistedShortMediaReferer, isDestructiveShortMediaUrl } from './shortMedia';

/** How a link preview fetches pages, replaced in tests. */
export type WebFetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_URL = 2048;
const MAX_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 5000;
const CACHE_SECONDS = 86_400;
const MAX_TEXT = 300;

/** IPv4 ranges that aren't the public internet: this machine, private networks, link-local, documentation, benchmarking, multicast, and reserved. */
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

/**
 * Strictly parses an IPv6 literal and allows only publicly routable Global Unicast (`2000::/3`),
 * excluding IANA special-purpose/non-routable allocations inside `2000::/3`.
 */
function isPublicIpv6(raw: string): boolean {
  if (!raw || raw.includes('%')) return false;
  const halves = raw.split('::');
  if (halves.length > 2) return false;
  const parsePart = (part: string, allowV4Tail: boolean): number[] | null => {
    if (!part) return [];
    const segs = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (allowV4Tail && i === segs.length - 1 && seg.includes('.')) {
        const octets = seg.split('.');
        if (octets.length !== 4) return null;
        const nums: number[] = [];
        for (const o of octets) {
          if (!/^\d{1,3}$/.test(o)) return null;
          const n = Number(o);
          if (n < 0 || n > 255) return null;
          nums.push(n);
        }
        out.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0], halves.length === 1);
  const right = halves.length === 2 ? parsePart(halves[1], true) : [];
  if (!left || !right) return false;
  let h: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return false;
    h = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return false;
    h = [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  // Must be within Global Unicast 2000::/3 (blocks ::, ::1, ::ffff:*, 64:ff9b::, 100::, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.)
  if ((h[0] & 0xe000) !== 0x2000) return false;
  // Exclude IANA non-routable / special-purpose ranges inside 2000::/3
  if (h[0] === 0x2001 && h[1] === 0x0000) return false; // 2001::/32 Teredo
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return false; // 2001:2::/48 Benchmarking
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0010) return false; // 2001:10::/28 ORCHID
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0020) return false; // 2001:20::/28 ORCHIDv2
  if (h[0] === 0x2001 && h[1] === 0x0db8) return false; // 2001:db8::/32 Documentation
  if (h[0] === 0x2002) return false; // 2002::/16 6to4
  if (h[0] === 0x3fff && (h[1] & 0xf000) === 0x0000) return false; // 3fff::/20 Documentation (RFC 9637)
  return true;
}

/**
 * Only plain web addresses on the public internet are fetched, never this machine or a private network, so a
 * preview can't be used to reach the server's own surroundings. Names that resolve to private addresses are
 * still possible; on Cloudflare a Worker can't reach private networks anyway.
 */
export function isPublicWebUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || raw.length > MAX_URL) return false;
  // WHATWG URL normalizes default ports (:80 on http, :443 on https) to '', so any non-empty port is non-standard or cross-scheme.
  if (url.port) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host.includes('.') && !host.includes(':')) return false;
  if (host === 'localhost' || host === 'metadata.goog' || /\.(localhost|local|localdomain|internal|intranet|corp|lan|home|private|arpa)$/.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !PRIVATE_V4.some((r) => r.test(host));
  if (host.includes(':')) return isPublicIpv6(host);
  return true;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const fromCode = (m: string, cp: number) =>
  Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : m;

function decode(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex?: string, dec?: string, name?: string) => {
    if (hex) return fromCode(m, parseInt(hex, 16));
    if (dec) return fromCode(m, Number(dec));
    return name ? (ENTITIES[name.toLowerCase()] ?? m) : m;
  });
}

const tidy = (text: string | undefined) => {
  const clean = text && decode(text).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1).trimEnd()}…` : clean;
};

/** Reads a page's title, description, image and site name from its Open Graph tags, falling back to `<title>`. */
export function parsePreview(html: string, pageUrl: string): LinkPreview {
  const meta = new Map<string, string>();
  for (const tag of html.matchAll(/<meta\b[^<>]*>/gi)) {
    const attrs = new Map<string, string>();
    // Optional value group prevents quadratic backtracking on long `<meta aaaa...>` inputs without `=`.
    for (const a of tag[0].matchAll(/([a-z:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi)) {
      const val = a[2] ?? a[3] ?? a[4];
      if (val !== undefined) attrs.set(a[1].toLowerCase(), val);
    }
    const key = (attrs.get('property') ?? attrs.get('name'))?.toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const title = meta.get('og:title') ?? meta.get('twitter:title') ?? html.match(/<title\b[^<>]*>([^<]*)<\/title\s*>/i)?.[1];
  const description = meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description');
  let image = meta.get('og:image') ?? meta.get('og:image:url') ?? meta.get('twitter:image');
  try {
    image = image ? new URL(decode(image), pageUrl).href : undefined;
  } catch {
    image = undefined;
  }
  return {
    url: pageUrl,
    title: tidy(title),
    description: tidy(description),
    image:
      image &&
      /^https:\/\//.test(image) &&
      isPublicWebUrl(image) &&
      !isDestructiveShortMediaUrl(image) &&
      !isShortMediaHostedUrl(image)
        ? image
        : undefined,
    site: tidy(meta.get('og:site_name')),
  };
}

/** A response body up to `limit` bytes, and whether there was more. */
async function readUpTo(res: Response, limit: number, discardOnExceed = false): Promise<{ bytes: Uint8Array<ArrayBuffer>; more: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), more: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > limit) {
        more = true;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (more && discardOnExceed) return { bytes: new Uint8Array(), more: true };
  const capped = Math.min(size, limit);
  const bytes = new Uint8Array(capped);
  let at = 0;
  for (const c of chunks) {
    if (at >= capped) break;
    const slice = at + c.byteLength > capped ? c.subarray(0, capped - at) : c;
    bytes.set(slice, at);
    at += slice.byteLength;
  }
  return { bytes, more };
}

/**
 * Fetches a public address, following a few redirects itself and checking each one, rather than letting fetch
 * follow them anywhere. Null for an address that isn't public, or a response that failed or isn't of `type`.
 */
async function fetchPublic(
  url: string,
  fetcher: WebFetch,
  accept: string,
  type: RegExp,
  timeout: number,
  opts: { allowShortMediaReferer?: boolean; blockShortMediaHosted?: boolean } = {},
): Promise<{ res: Response; url: string } | null> {
  const signal = AbortSignal.timeout(timeout);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isPublicWebUrl(current) || isDestructiveShortMediaUrl(current)) return null;
    if (opts.blockShortMediaHosted && isShortMediaHostedUrl(current)) return null;
    const headers: Record<string, string> = { accept, 'user-agent': 'Mozilla/5.0 (compatible; notes-app link preview)' };
    if (opts.allowShortMediaReferer) {
      const ref = allowlistedShortMediaReferer(current);
      if (ref) headers.referer = ref;
    }
    const res = await fetcher(current, {
      redirect: 'manual',
      headers,
      signal,
    });
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel().catch(() => undefined);
      try {
        current = new URL(next, current).href;
      } catch {
        return null;
      }
      continue;
    }
    if (res.status >= 500 || res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok || !type.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    return { res, url: current };
  }
  return null;
}

async function fetchPage(url: string, fetcher: WebFetch): Promise<{ html: string; url: string } | null> {
  const page = await fetchPublic(url, fetcher, 'text/html,application/xhtml+xml', /html/i, TIMEOUT_MS, {
    blockShortMediaHosted: true,
  });
  return page && { html: new TextDecoder().decode((await readUpTo(page.res, MAX_BYTES)).bytes), url: page.url };
}

/** The Workers cache, when there is one. Tests and some local setups have none. */
const edgeCache = (): Cache | null => (typeof caches !== 'undefined' && 'default' in caches ? (caches as unknown as { default: Cache }).default : null);

const MAX_CLIP_BYTES = 512 * 1024;
const MAX_CLIP_MARKDOWN = 30_000;

export interface ClippedArticle extends LinkPreview {
  markdown: string;
}

function resolveHref(raw: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(decode(raw.trim()), baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    if (resolved.username || resolved.password) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

const BOILERPLATE_IN_ARTICLE = ['script', 'style', 'noscript', 'svg', 'template', 'nav', 'footer', 'aside', 'form', 'button', 'iframe'] as const;
const BOILERPLATE_FULL = [...BOILERPLATE_IN_ARTICLE, 'header'] as const;

const stripTags = (s: string) => s.replace(/<[^<>]+>/g, '');

/** Removes HTML comments in strict O(N) time without regex backtracking. */
function stripHtmlComments(src: string): string {
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf('<!--', pos);
    if (start === -1) {
      out += src.slice(pos);
      break;
    }
    out += src.slice(pos, start);
    const end = src.indexOf('-->', start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

/** Finds the closing `</tag ...>` starting at or after `from` in a lowercased HTML string. */
function findCloseTag(lower: string, tag: string, from: number): { start: number; end: number } | null {
  const needle = `</${tag}`;
  let idx = from;
  while (true) {
    const start = lower.indexOf(needle, idx);
    if (start === -1) return null;
    let end = start + needle.length;
    while (end < lower.length && (lower[end] === ' ' || lower[end] === '\t' || lower[end] === '\n' || lower[end] === '\r')) end++;
    if (lower[end] === '>') return { start, end: end + 1 };
    idx = start + needle.length;
  }
}

/** Strictly 1-to-1 ASCII lowercasing so UTF-16 indices never shift on Unicode case expansions (e.g. Turkish `İ`). */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

/**
 * Replaces paired HTML elements in strict O(N) time (even on adversarial unclosed tags):
 * - Open tags use `[^<>]*>` so no backtracking occurs across `<`.
 * - If a closing tag is absent anywhere in the remainder, `noClose` prevents O(N^2) rescanning.
 */
function replacePairedTags(
  src: string,
  tags: readonly string[],
  replacer: (tag: string, openTag: string, inner: string) => string,
  options: { consumeUnclosed?: boolean; replaceSelfClosing?: string } = {},
): string {
  const lower = asciiLower(src);
  const openRe = new RegExp(`<(${tags.join('|')})(?=[\\s/>])[^<>]*>`, 'gi');
  const noClose = new Set<string>();
  let out = '';
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(src)) !== null) {
    const openStart = match.index;
    const openTag = match[0];
    const openEnd = openStart + openTag.length;
    const tag = match[1].toLowerCase();
    out += src.slice(pos, openStart);
    if (openTag.endsWith('/>')) {
      out += options.replaceSelfClosing !== undefined ? options.replaceSelfClosing : openTag;
      pos = openEnd;
      continue;
    }
    if (noClose.has(tag)) {
      if (options.consumeUnclosed) {
        out += replacer(tag, openTag, src.slice(openEnd));
        pos = src.length;
        break;
      }
      out += openTag;
      pos = openEnd;
      continue;
    }
    const close = findCloseTag(lower, tag, openEnd);
    if (!close) {
      noClose.add(tag);
      if (options.consumeUnclosed) {
        out += replacer(tag, openTag, src.slice(openEnd));
        pos = src.length;
        break;
      }
      out += openTag;
      pos = openEnd;
      continue;
    }
    out += replacer(tag, openTag, src.slice(openEnd, close.start));
    pos = close.end;
    openRe.lastIndex = close.end;
  }
  if (pos < src.length) out += src.slice(pos);
  return out;
}

/** Extracts the inner HTML of the first matched `<tag>...</tag>` in O(N) time. */
function extractTagBody(html: string, tag: string): string | null {
  const openRe = new RegExp(`<${tag}(?=[\\s/>])[^<>]*>`, 'i');
  const m = openRe.exec(html);
  if (!m || m[0].endsWith('/>')) return null;
  const start = m.index + m[0].length;
  const close = findCloseTag(asciiLower(html), tag.toLowerCase(), start);
  return close ? html.slice(start, close.start) : null;
}

function extractHrefAttr(openTag: string): string | null {
  const m = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+))/i.exec(openTag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/** Extracts readable Markdown from an HTML document, preferring `<article>` / `<main>` and stripping boilerplate. */
export function htmlToReadableMarkdown(html: string, pageUrl: string): string {
  const rawArticle = extractTagBody(html, 'article');
  const articleBody = rawArticle && rawArticle.length > 200 ? rawArticle : null;
  const rawMain = articleBody ? null : extractTagBody(html, 'main');
  const mainBody = rawMain && rawMain.length > 200 ? rawMain : null;
  const rawBody = articleBody || mainBody ? null : extractTagBody(html, 'body');
  // Strip NUL bytes up front so untrusted HTML can never forge internal placeholder sentinels.
  let src = (articleBody ?? mainBody ?? rawBody ?? html).replace(/\u0000/g, '');

  // Strip non-content boilerplate in strict O(N) time. Keep <header> inside <article> so titles/bylines survive.
  src = stripHtmlComments(src);
  src = replacePairedTags(src, articleBody ? BOILERPLATE_IN_ARTICLE : BOILERPLATE_FULL, () => '\n', {
    consumeUnclosed: true,
    replaceSelfClosing: ' ',
  });

  // Stash <pre> code blocks behind placeholders so subsequent tag-stripping and whitespace collapsing preserve code verbatim.
  const codeBlocks: string[] = [];
  src = replacePairedTags(src, ['pre'], (_tag, _open, inner) => {
    const code = decode(stripTags(inner)).replace(/^\n+|\n+$/g, '');
    if (!code) return '\n';
    let fence: string;
    if (!code.includes('```')) {
      fence = '```';
    } else if (!code.includes('~~~')) {
      fence = '~~~';
    } else {
      let maxRun = 2;
      for (const m of code.matchAll(/`+/g)) {
        if (m[0].length > maxRun) maxRun = m[0].length;
      }
      fence = '`'.repeat(maxRun + 1);
    }
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
    codeBlocks.push(`${fence}\n${code}\n${fence}`);
    return `\n\n${token}\n\n`;
  });

  // Stash resolved Markdown links behind placeholders so the final entity decode never double-decodes URLs or labels.
  const links: string[] = [];
  src = replacePairedTags(src, ['a'], (_tag, open, inner) => {
    const rawHref = extractHrefAttr(open);
    if (rawHref === null) return inner;
    const href = resolveHref(rawHref, pageUrl);
    const label = decode(stripTags(inner)).replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '');
    if (!label) return '';
    if (!href) return label;
    const safeUrl = href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    const token = `\u0000LINK_${links.length}\u0000`;
    links.push(`[${label}](${safeUrl})`);
    return token;
  });

  src = replacePairedTags(src, ['strong', 'b'], (_tag, _open, inner) => {
    const t = stripTags(inner).trim();
    return t ? `**${t}**` : '';
  });
  src = replacePairedTags(src, ['em', 'i'], (_tag, _open, inner) => {
    const t = stripTags(inner).trim();
    return t ? `*${t}*` : '';
  });
  src = replacePairedTags(src, ['code'], (_tag, _open, inner) => {
    const t = stripTags(inner).trim();
    return t ? `\`${t}\`` : '';
  });

  // Block structure: headings, blockquotes, list items, paragraphs, line breaks.
  src = replacePairedTags(src, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'], (tag, _open, inner) => {
    const text = stripTags(inner).replace(/\s+/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n` : '\n';
  });
  src = replacePairedTags(src, ['blockquote'], (_tag, _open, inner) => {
    const text = stripTags(inner).replace(/\s+/g, ' ').trim();
    return text ? `\n\n> ${text}\n\n` : '\n';
  });
  src = replacePairedTags(src, ['li'], (_tag, _open, inner) => {
    const text = stripTags(inner).replace(/\s+/g, ' ').trim();
    return text ? `\n- ${text}` : '';
  });
  src = src
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|tr|h[1-6]|ul|ol|figure|figcaption)\s*>/gi, '\n\n')
    .replace(/<[^<>]+>/g, ' ');

  let cleaned = decode(src)
    .replace(/\r\n|\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Restore stashed links and <pre> blocks verbatim after entity decoding and whitespace normalization.
  if (links.length > 0) {
    cleaned = cleaned.replace(/\u0000LINK_(\d+)\u0000/g, (_, idx: string) => links[Number(idx)] ?? '');
  }
  if (codeBlocks.length > 0) {
    cleaned = cleaned
      .replace(/\n*\u0000CODEBLOCK_(\d+)\u0000\n*/g, (_, idx: string) => `\n\n${codeBlocks[Number(idx)] ?? ''}\n\n`)
      .trim();
  }

  if (cleaned.length <= MAX_CLIP_MARKDOWN) return cleaned;
  return `${cleaned.slice(0, MAX_CLIP_MARKDOWN).trimEnd()}\n\n…`;
}

/** Fetches a public webpage and returns its Open Graph preview plus readable Markdown body. */
export async function clipWebUrl(url: string, fetcher: WebFetch): Promise<ClippedArticle | null> {
  if (!isPublicWebUrl(url) || isDestructiveShortMediaUrl(url)) return null;
  const page = await fetchPublic(url, fetcher, 'text/html,application/xhtml+xml,text/plain;q=0.8', /(?:html|text\/plain)/i, 8_000);
  if (!page) return null;
  const { bytes } = await readUpTo(page.res, MAX_CLIP_BYTES);
  const raw = new TextDecoder().decode(bytes);
  const ct = page.res.headers.get('content-type') ?? '';
  if (/text\/plain/i.test(ct) && !/html/i.test(ct)) {
    return {
      url: page.url,
      title: new URL(page.url).hostname,
      markdown: raw.trim().slice(0, MAX_CLIP_MARKDOWN),
    };
  }
  const preview = parsePreview(raw, page.url);
  const markdown = htmlToReadableMarkdown(raw, page.url);
  return { ...preview, url: page.url, markdown };
}

/**
 * Authenticated `POST /clip-url` (readable article Markdown extraction) and `POST /unfurl` (Open Graph preview).
 * Both take the URL in the request body so it stays out of access logs.
 */
export function unfurlRoutes(app: Hono<AppEnv>, fetcher: WebFetch) {
  app.post('/clip-url', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!isPublicWebUrl(url) || isDestructiveShortMediaUrl(url)) return c.json({ error: 'That address can’t be clipped.' }, 400);
    try {
      const clipped = await clipWebUrl(url, fetcher);
      if (!clipped) return c.json({ error: 'Could not read that webpage.' }, 422);
      return c.json(clipped);
    } catch {
      return c.json({ error: 'That webpage couldn’t be reached right now.' }, 502);
    }
  });

  app.post('/unfurl', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!isPublicWebUrl(url)) return c.json({ error: 'That address can’t be previewed' }, 400);
    // Never auto-fetch short-media share pages or destructive/management endpoints (e.g. drrop.cc/d/<token>) via /unfurl.
    if (isShortMediaHostedUrl(url) || isDestructiveShortMediaUrl(url)) return c.json({ url });

    const cache = edgeCache();
    // `v2`: those kept before could be a sign-in page's.
    const key = new Request(`https://link-preview.invalid/v2/${encodeURIComponent(url)}`);
    const hit = await cache?.match(key);
    if (hit) return c.json((await hit.json()) as LinkPreview);

    let preview: LinkPreview = { url };
    let cacheable = true;
    try {
      const page = await fetchPage(url, fetcher);
      if (page) {
        const read = parsePreview(page.html, page.url);
        if (!isLoginWall(url, page.url, read.title)) preview = { ...read, url };
      }
    } catch {
      // Unreachable or too slow: the card shows just the address, without poisoning the 24h cache.
      cacheable = false;
    }
    if (cacheable) await cache?.put(key, new Response(JSON.stringify(preview), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_SECONDS}` } }));
    return c.json(preview);
  });
}

/** Pictures a device can shrink and keep: not SVG or `+xml` polyglots, which are executable documents. */
const RASTER = /^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff)(?:$|;|\s)/i;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;

/**
 * `POST /fetch-image {url}` returns a picture from the web, for one pasted as an address in a page's HTML (copied
 * from a web page, or from an app that copies pictures that way). Most sites don't let a page fetch their pictures,
 * so the server does. The address goes in the body, so it stays out of request logs.
 */
export function imageRoutes(app: Hono<AppEnv>, fetcher: WebFetch) {
  app.post('/fetch-image', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!isPublicWebUrl(url) || isDestructiveShortMediaUrl(url)) return c.json({ error: 'That picture’s address can’t be fetched.' }, 400);
    try {
      const image = await fetchPublic(
        url,
        fetcher,
        'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
        RASTER,
        IMAGE_TIMEOUT_MS,
        { allowShortMediaReferer: true },
      );
      if (!image) return c.json({ error: 'There’s no picture this app can keep at that address.' }, 422);
      const ctMatch = RASTER.exec((image.res.headers.get('content-type') ?? '').trim());
      if (!ctMatch) {
        await image.res.body?.cancel().catch(() => undefined);
        return c.json({ error: 'There’s no picture this app can keep at that address.' }, 422);
      }
      const declaredLen = Number(image.res.headers.get('content-length'));
      if (Number.isFinite(declaredLen) && declaredLen > MAX_IMAGE_BYTES) {
        await image.res.body?.cancel().catch(() => undefined);
        return c.json({ error: 'That picture is larger than 10 MB.' }, 413);
      }
      const { bytes, more } = await readUpTo(image.res, MAX_IMAGE_BYTES, true);
      if (more) return c.json({ error: 'That picture is larger than 10 MB.' }, 413);
      return new Response(bytes, {
        headers: {
          'content-type': `image/${ctMatch[1].toLowerCase()}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        },
      });
    } catch {
      return c.json({ error: 'That picture’s site couldn’t be reached.' }, 502);
    }
  });
}
