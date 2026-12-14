import type { Hono } from 'hono';
import type { LinkPreview } from '../src/sync/protocol';
import type { AppEnv } from './db';

/** How a link preview fetches pages, replaced in tests. */
export type WebFetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_URL = 2048;
const MAX_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 5000;
const CACHE_SECONDS = 86_400;
const MAX_TEXT = 300;

/** IPv4 ranges that aren't the public internet: this machine, private networks, link-local, and so on. */
const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^22[4-9]\./, /^2[3-5]\d\./];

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
  if (url.port && url.port !== '80' && url.port !== '443') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host.includes('.') && !host.includes(':')) return false;
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !PRIVATE_V4.some((r) => r.test(host));
  if (host.includes(':')) return !/^(::|::1|fc|fd|fe[89ab]|ff|::ffff:|64:ff9b:|100:|2001:db8:|2001:0?0?0?0?:|2002:)/.test(host);
  return true;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const fromCode = (m: string, cp: number) => (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m);

function decode(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => fromCode(m, parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d: string) => fromCode(m, Number(d)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

const tidy = (text: string | undefined) => {
  const clean = text && decode(text).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1).trimEnd()}…` : clean;
};

/** Reads a page's title, description, image and site name from its Open Graph tags, falling back to `<title>`. */
export function parsePreview(html: string, pageUrl: string): LinkPreview {
  const meta = new Map<string, string>();
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = new Map<string, string>();
    for (const a of tag[0].matchAll(/([a-z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) attrs.set(a[1].toLowerCase(), a[3] ?? a[4] ?? a[5] ?? '');
    const key = (attrs.get('property') ?? attrs.get('name'))?.toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const title = meta.get('og:title') ?? meta.get('twitter:title') ?? html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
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
    image: image && /^https:\/\//.test(image) && isPublicWebUrl(image) ? image : undefined,
    site: tidy(meta.get('og:site_name')),
  };
}

/** A response body up to `limit` bytes, and whether there was more. */
async function readUpTo(res: Response, limit: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; more: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), more: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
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
  await reader.cancel().catch(() => undefined);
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
async function fetchPublic(url: string, fetcher: WebFetch, accept: string, type: RegExp, timeout: number): Promise<{ res: Response; url: string } | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isPublicWebUrl(current)) return null;
    const res = await fetcher(current, {
      redirect: 'manual',
      headers: { accept, 'user-agent': 'Mozilla/5.0 (compatible; notes-app link preview)' },
      signal: AbortSignal.timeout(timeout),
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
  const page = await fetchPublic(url, fetcher, 'text/html,application/xhtml+xml', /html/i, TIMEOUT_MS);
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
    const resolved = new URL(decode(raw.trim()), baseUrl).href;
    return /^https?:\/\//i.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

const STRIP_SELF_CLOSING_IN_ARTICLE = /<(?:script|style|noscript|svg|template|nav|footer|aside|form|button|iframe)\b[^>]*\/>/gi;
const STRIP_PAIRED_IN_ARTICLE = /<(script|style|noscript|svg|template|nav|footer|aside|form|button|iframe)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const STRIP_SELF_CLOSING_FULL = /<(?:script|style|noscript|svg|template|nav|footer|aside|header|form|button|iframe)\b[^>]*\/>/gi;
const STRIP_PAIRED_FULL = /<(script|style|noscript|svg|template|nav|footer|aside|header|form|button|iframe)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

/** Extracts readable Markdown from an HTML document, preferring `<article>` / `<main>` and stripping boilerplate. */
export function htmlToReadableMarkdown(html: string, pageUrl: string): string {
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  const articleBody = articleMatch?.[1] && articleMatch[1].length > 200 ? articleMatch[1] : null;
  const mainMatch = articleBody ? null : /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  const mainBody = mainMatch?.[1] && mainMatch[1].length > 200 ? mainMatch[1] : null;
  const bodyMatch = articleBody || mainBody ? null : /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let src = articleBody ?? mainBody ?? bodyMatch?.[1] ?? html;

  // Strip non-content boilerplate (self-closing tags first so `<svg ... />` cannot eat the rest of the doc).
  // Keep <header> inside <article> so article titles/bylines survive.
  src = src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(articleBody ? STRIP_SELF_CLOSING_IN_ARTICLE : STRIP_SELF_CLOSING_FULL, ' ')
    .replace(articleBody ? STRIP_PAIRED_IN_ARTICLE : STRIP_PAIRED_FULL, '\n');

  // Stash <pre> code blocks behind placeholders so subsequent tag-stripping and whitespace collapsing preserve code verbatim.
  const codeBlocks: string[] = [];
  src = src.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_, inner: string) => {
    const code = decode(inner.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '');
    if (!code) return '\n';
    const fence = code.includes('```') ? '~~~' : '```';
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
    codeBlocks.push(`${fence}\n${code}\n${fence}`);
    return `\n\n${token}\n\n`;
  });

  // Inline links & formatting (bounded inner match prevents ReDoS or spanning across unclosed <a> tags;
  // single-pass entity decode happens once at the end to avoid double-decoding).
  src = src
    .replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([^<]{0,500}(?:<(?!\/a\b)[^>]*>[^<]{0,500})*)<\/a\s*>/gi, (_, a, b, c, inner: string) => {
      const href = resolveHref(a ?? b ?? c ?? '', pageUrl);
      const label = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().replace(/[\[\]]/g, '');
      if (!label) return '';
      if (!href) return label;
      const safeUrl = href.replace(/\(/g, '%28').replace(/\)/g, '%29');
      return `[${label}](${safeUrl})`;
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `**${t}**` : '';
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, __, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `*${t}*` : '';
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, '').trim();
      return t ? `\`${t}\`` : '';
    });

  // Block structure: headings, blockquotes, list items, paragraphs, line breaks.
  src = src
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, lvl: string, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return text ? `\n\n${'#'.repeat(Number(lvl))} ${text}\n\n` : '\n';
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (_, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return text ? `\n\n> ${text}\n\n` : '\n';
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi, (_, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return text ? `\n- ${text}` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|tr|h[1-6]|ul|ol|figure|figcaption)\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');

  let cleaned = decode(src)
    .replace(/\r\n|\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Restore stashed <pre> blocks verbatim after whitespace normalization (preserving blank lines inside code).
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
  if (!isPublicWebUrl(url)) return null;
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
    if (!isPublicWebUrl(url)) return c.json({ error: 'That address can’t be clipped.' }, 400);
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

    const cache = edgeCache();
    const key = new Request(`https://link-preview.invalid/${encodeURIComponent(url)}`);
    const hit = await cache?.match(key);
    if (hit) return c.json((await hit.json()) as LinkPreview);

    let preview: LinkPreview = { url };
    let cacheable = true;
    try {
      const page = await fetchPage(url, fetcher);
      if (page) preview = { ...parsePreview(page.html, page.url), url };
    } catch {
      // Unreachable or too slow: the card shows just the address, without poisoning the 24h cache.
      cacheable = false;
    }
    if (cacheable) await cache?.put(key, new Response(JSON.stringify(preview), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_SECONDS}` } }));
    return c.json(preview);
  });
}

/** Pictures a device can shrink and keep: not SVG, which is code as much as a picture. */
const RASTER = /^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff)\b/i;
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
    if (!isPublicWebUrl(url)) return c.json({ error: 'That picture’s address can’t be fetched.' }, 400);
    try {
      const image = await fetchPublic(url, fetcher, 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8', RASTER, IMAGE_TIMEOUT_MS);
      if (!image) return c.json({ error: 'There’s no picture this app can keep at that address.' }, 422);
      const { bytes, more } = await readUpTo(image.res, MAX_IMAGE_BYTES);
      if (more) return c.json({ error: 'That picture is larger than 10 MB.' }, 413);
      return new Response(bytes, {
        headers: {
          'content-type': image.res.headers.get('content-type')!.split(';')[0].trim(),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch {
      return c.json({ error: 'That picture’s site couldn’t be reached.' }, 502);
    }
  });
}
