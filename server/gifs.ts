import type { Context, Hono } from 'hono';
import type { GifItem, GifSearchResponse } from '../src/sync/protocol';
import type { AppEnv, Bindings } from './db';
import { isPublicWebUrl, type WebFetch } from './unfurl';

const MAX_LIMIT = 40;
const DEFAULT_LIMIT = 24;
const MAX_GIF_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;
const ALLOWED_MIME = /^(?:image\/gif|image\/webp|video\/mp4)(?:;|$)/i;
const TRUSTED_GIF_HOST = /(?:^|\.)(?:tenor\.com|giphy\.com|klipy\.com|media\.tenor\.com|media\d*\.giphy\.com|static\.klipy\.com)$/i;

/** Magic-byte verification so `/gifs/fetch` never proxies disguised HTML/JS/arbitrary binaries. */
function sniffGifMime(bytes: Uint8Array): 'image/gif' | 'image/webp' | 'video/mp4' | null {
  if (bytes.byteLength >= 6) {
    // GIF87a or GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return 'image/gif';
    }
  }
  if (bytes.byteLength >= 12) {
    // RIFF....WEBP
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    // ISO BMFF / MP4: `ftyp` at offset 4
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      return 'video/mp4';
    }
  }
  return null;
}

function isAllowedGifFetchUrl(raw: string, hasProvider: boolean): boolean {
  if (!raw.startsWith('https://') || !isPublicWebUrl(raw)) return false;
  if (!hasProvider) return true;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return TRUSTED_GIF_HOST.test(host);
  } catch {
    return false;
  }
}

type GifProvider = 'tenor' | 'klipy' | 'giphy';

function activeProvider(env: Bindings): { provider: GifProvider; apiKey: string; clientKey?: string } | null {
  if (env.TENOR_API_KEY?.trim()) {
    return { provider: 'tenor', apiKey: env.TENOR_API_KEY.trim(), clientKey: env.TENOR_CLIENT_KEY?.trim() || 'notes-app' };
  }
  if (env.KLIPY_API_KEY?.trim()) {
    return { provider: 'klipy', apiKey: env.KLIPY_API_KEY.trim(), clientKey: 'notes-app' };
  }
  if (env.GIPHY_API_KEY?.trim()) {
    return { provider: 'giphy', apiKey: env.GIPHY_API_KEY.trim() };
  }
  return null;
}

interface TenorMediaFormat {
  url?: string;
  dims?: [number, number];
}

interface TenorResult {
  id?: string;
  content_description?: string;
  title?: string;
  media_formats?: Record<string, TenorMediaFormat>;
}

function parseTenorItems(data: { results?: TenorResult[]; next?: string }): { items: GifItem[]; next: string | null } {
  const items: GifItem[] = [];
  for (const r of data.results ?? []) {
    const mf = r.media_formats ?? {};
    const full = mf.mp4 ?? mf.gif ?? mf.tinygif;
    const preview = mf.tinygif ?? mf.nanogif ?? mf.gif ?? full;
    if (!full?.url || !preview?.url || !isPublicWebUrl(full.url) || !isPublicWebUrl(preview.url)) continue;
    const isMp4 = full === mf.mp4 && !!mf.mp4?.url;
    const dims = full.dims ?? preview.dims ?? [320, 240];
    items.push({
      id: String(r.id ?? full.url),
      title: (r.content_description || r.title || 'GIF').slice(0, 120),
      previewUrl: preview.url,
      url: full.url,
      mime: isMp4 ? 'video/mp4' : 'image/gif',
      width: Number(dims[0]) > 0 ? Number(dims[0]) : 320,
      height: Number(dims[1]) > 0 ? Number(dims[1]) : 240,
    });
  }
  return { items, next: typeof data.next === 'string' && data.next ? data.next : null };
}

interface GiphyImage {
  url?: string;
  mp4?: string;
  width?: string;
  height?: string;
}

interface GiphyResult {
  id?: string;
  title?: string;
  images?: {
    fixed_width?: GiphyImage;
    fixed_width_small?: GiphyImage;
    downsized_medium?: GiphyImage;
    original?: GiphyImage;
  };
}

function parseGiphyItems(
  data: { data?: GiphyResult[]; pagination?: { offset?: number; count?: number; total_count?: number } },
  offset: number,
): { items: GifItem[]; next: string | null } {
  const items: GifItem[] = [];
  for (const r of data.data ?? []) {
    const imgs = r.images ?? {};
    const previewUrl = imgs.fixed_width_small?.url || imgs.fixed_width?.url || imgs.original?.url;
    const fullMp4 = imgs.original?.mp4 || imgs.fixed_width?.mp4;
    const fullGif = imgs.downsized_medium?.url || imgs.fixed_width?.url || imgs.original?.url;
    const url = fullMp4 || fullGif;
    if (!url || !previewUrl || !isPublicWebUrl(url) || !isPublicWebUrl(previewUrl)) continue;
    const width = Number(imgs.fixed_width?.width || imgs.original?.width || 320);
    const height = Number(imgs.fixed_width?.height || imgs.original?.height || 240);
    items.push({
      id: String(r.id ?? url),
      title: (r.title || 'GIF').slice(0, 120),
      previewUrl,
      url,
      mime: fullMp4 && url === fullMp4 ? 'video/mp4' : 'image/gif',
      width: Number.isFinite(width) && width > 0 ? width : 320,
      height: Number.isFinite(height) && height > 0 ? height : 240,
    });
  }
  const pg = data.pagination;
  const nextOffset = offset + (pg?.count ?? items.length);
  const next = pg && typeof pg.total_count === 'number' && nextOffset < pg.total_count ? String(nextOffset) : null;
  return { items, next };
}

async function queryProvider(
  cfg: { provider: GifProvider; apiKey: string; clientKey?: string },
  query: string | null,
  pos: string,
  limit: number,
  webFetch: WebFetch,
): Promise<GifSearchResponse> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  if (cfg.provider === 'tenor' || cfg.provider === 'klipy') {
    const base = cfg.provider === 'tenor' ? 'https://tenor.googleapis.com/v2' : 'https://api.klipy.com/v2';
    const endpoint = query ? `${base}/search` : `${base}/featured`;
    const qs = new URLSearchParams({
      key: cfg.apiKey,
      client_key: cfg.clientKey ?? 'notes-app',
      limit: String(limit),
      media_filter: 'mp4,gif,tinygif,nanogif',
      contentfilter: 'medium',
    });
    if (query) qs.set('q', query);
    if (pos) qs.set('pos', pos);
    const res = await webFetch(`${endpoint}?${qs.toString()}`, { method: 'GET', signal });
    if (!res.ok) throw new Error(`GIF upstream failed (${res.status})`);
    const parsed = parseTenorItems((await res.json()) as { results?: TenorResult[]; next?: string });
    return { configured: true, provider: cfg.provider, ...parsed };
  }
  const offset = Math.max(0, Math.min(4999, Number.parseInt(pos || '0', 10) || 0));
  const endpoint = query ? 'https://api.giphy.com/v1/gifs/search' : 'https://api.giphy.com/v1/gifs/trending';
  const qs = new URLSearchParams({
    api_key: cfg.apiKey,
    limit: String(limit),
    offset: String(offset),
    rating: 'pg-13',
  });
  if (query) qs.set('q', query);
  const res = await webFetch(`${endpoint}?${qs.toString()}`, { method: 'GET', signal });
  if (!res.ok) throw new Error(`GIF upstream failed (${res.status})`);
  const parsed = parseGiphyItems(
    (await res.json()) as { data?: GiphyResult[]; pagination?: { offset?: number; count?: number; total_count?: number } },
    offset,
  );
  return { configured: true, provider: 'giphy', ...parsed };
}

async function readBoundedBytes(res: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Proxies GIF trending/search and SSRF-safe GIF downloads so clients upload real `look: 'gif'` Drive media. */
export function gifRoutes(app: Hono<AppEnv>, webFetch: WebFetch) {
  const handleQuery = async (c: Context<AppEnv>, isSearch: boolean) => {
    const cfg = activeProvider(c.env);
    if (!cfg) {
      return c.json<GifSearchResponse>({ configured: false, provider: null, next: null, items: [] });
    }
    const rawLimit = Number(c.req.query('limit') ?? DEFAULT_LIMIT);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(rawLimit))) : DEFAULT_LIMIT;
    const pos = (c.req.query('pos') ?? '').slice(0, 200);
    const q = isSearch ? (c.req.query('q') ?? '').trim().slice(0, 120) : null;
    if (isSearch && !q) {
      return c.json<GifSearchResponse>({ configured: true, provider: cfg.provider, next: null, items: [] });
    }
    try {
      const data = await queryProvider(cfg, q, pos, limit, webFetch);
      return c.json<GifSearchResponse>(data);
    } catch {
      return c.json({ error: 'Could not load GIFs right now' }, 502);
    }
  };

  app.get('/gifs/trending', (c) => handleQuery(c, false));
  app.get('/gifs/search', (c) => handleQuery(c, true));

  app.post('/gifs/fetch', async (c) => {
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    const hasProvider = !!activeProvider(c.env);
    const maxBytes = hasProvider ? MAX_GIF_BYTES : 6 * 1024 * 1024;
    if (!rawUrl || !isAllowedGifFetchUrl(rawUrl, hasProvider)) {
      return c.json({ error: 'Invalid GIF URL' }, 400);
    }
    let current = rawUrl;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedGifFetchUrl(current, hasProvider)) {
        return c.json({ error: 'Invalid GIF URL' }, 400);
      }
      try {
        res = await webFetch(current, {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: 'image/gif,image/webp,video/mp4,*/*;q=0.1' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        return c.json({ error: 'Could not download GIF' }, 502);
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!loc || hop === MAX_REDIRECTS) return c.json({ error: 'Too many redirects' }, 502);
        try {
          current = new URL(loc, current).href;
        } catch {
          return c.json({ error: 'Invalid redirect URL' }, 502);
        }
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      await res?.body?.cancel().catch(() => undefined);
      return c.json({ error: 'Could not download GIF' }, 502);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!ALLOWED_MIME.test(contentType)) {
      await res.body?.cancel().catch(() => undefined);
      return c.json({ error: 'Unsupported GIF media type' }, 400);
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return c.json({ error: 'GIF is too large' }, 413);
    }
    const bytes = await readBoundedBytes(res, maxBytes);
    if (!bytes) return c.json({ error: 'GIF is too large' }, 413);
    const sniffed = sniffGifMime(bytes);
    if (!sniffed) return c.json({ error: 'Invalid GIF file format' }, 400);
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': sniffed,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
}
