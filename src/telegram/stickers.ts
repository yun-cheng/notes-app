import type { Sticker, StickerSet } from '@mtcute/web';
import { readSticker } from '../domain/stickerFile';
import { signedInAs, telegramClient } from './telegramLive';

/**
 * Reading the user's installed Telegram sticker packs (since 2026-12-11), strictly for use inside linked Telegram
 * chats (`PLAN.md`): Telegram's packs are artists' work published for Telegram and are never copied into the app's
 * own spaces. Loaded lazily only when the Sticker Picker opens inside a linked Telegram chat, cached in memory per
 * session AND persisted in browser Cache Storage (`telegram-stickers-v1`) so pack icons, thumbnails, and `.tgs`/`.webm`
 * animations load instantaneously across reloads.
 */

export interface TelegramStickerPack {
  id: string;
  shortName: string;
  title: string;
  count: number;
  /** Internal handle passed back to `loadTelegramStickerPack`. */
  raw: StickerSet;
  /** Downloads a small raster icon (pack thumbnail or first sticker's thumbnail) for the pack tab. */
  downloadIcon: () => Promise<Blob | null>;
}

export interface TelegramStickerItem {
  fileId: string;
  emoji: string;
  sourceType: 'static' | 'animated' | 'video';
  width: number;
  height: number;
  mime: string;
  downloadThumb: () => Promise<Blob | null>;
  downloadFull: () => Promise<Blob | null>;
  /** Unzipped Lottie JSON for animated `.tgs` stickers, cached across previews. */
  loadAnimationJson: () => Promise<string | null>;
}

const MAX_BLOBS = 120;
const CACHE_NAME = 'telegram-stickers-v1';
const MAX_PERSISTED_BLOBS = 400;

const packsCache = new Map<string, TelegramStickerPack[]>();
const packItemsCache = new Map<string, Promise<TelegramStickerItem[]>>();
const thumbCache = new Map<string, Promise<Blob | null>>();
const fullCache = new Map<string, Promise<Blob | null>>();
const jsonCache = new Map<string, Promise<string | null>>();

const isGzipBytes = (buf: Uint8Array) => buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;

/** Caps concurrent sticker-pack/thumbnail fetches so accounts with dozens of packs don't hit Telegram FLOOD_WAIT. */
const MAX_CONCURRENT_ICON_FETCHES = 4;
let activeIconFetches = 0;
const iconQueue: (() => void)[] = [];
async function withIconSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeIconFetches >= MAX_CONCURRENT_ICON_FETCHES) {
    await new Promise<void>((resolve) => iconQueue.push(resolve));
  }
  activeIconFetches++;
  try {
    return await fn();
  } finally {
    activeIconFetches--;
    iconQueue.shift()?.();
  }
}

/** Browser Cache Storage helpers for persistent cross-reload caching of Telegram sticker media. */
const cacheUrl = (key: string) => `/__tg-sticker-cache/${encodeURIComponent(key)}`;

async function openDiskCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function readDiskBlob(key: string): Promise<Blob | null> {
  const cache = await openDiskCache();
  if (!cache) return null;
  try {
    const hit = await cache.match(cacheUrl(key));
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}

async function writeDiskBlob(key: string, blob: Blob): Promise<void> {
  const cache = await openDiskCache();
  if (!cache) return;
  try {
    await cache.put(cacheUrl(key), new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream' } }));
    const keys = await cache.keys();
    if (keys.length > MAX_PERSISTED_BLOBS) {
      const drop = keys.slice(0, keys.length - MAX_PERSISTED_BLOBS);
      await Promise.all(drop.map((req) => cache.delete(req)));
    }
  } catch {
    // Quota or private-browsing refusal: in-memory cache still works.
  }
}

function lruGet<V>(map: Map<string, Promise<V | null>>, key: string, make: () => Promise<V | null>): Promise<V | null> {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
    return hit;
  }
  const p = make().then((val) => {
    if (val === null) map.delete(key);
    return val;
  });
  map.set(key, p);
  while (map.size > MAX_BLOBS) map.delete(map.keys().next().value!);
  return p;
}

/** Checks in-memory LRU -> persistent Cache Storage -> Telegram download, persisting hits for future reloads. */
function cachedBlob(map: Map<string, Promise<Blob | null>>, key: string, fetchRemote: () => Promise<Blob | null>): Promise<Blob | null> {
  return lruGet(map, key, async () => {
    const disk = await readDiskBlob(key);
    if (disk) return disk;
    const fresh = await fetchRemote();
    if (fresh) void writeDiskBlob(key, fresh);
    return fresh;
  });
}

function stickerToItem(client: NonNullable<ReturnType<typeof telegramClient>>, s: Sticker, emoji: string): TelegramStickerItem {
  const mime = s.mimeType || (s.sourceType === 'animated' ? 'application/x-tgsticker' : s.sourceType === 'video' ? 'video/webm' : 'image/webp');
  const downloadFull = () =>
    cachedBlob(fullCache, `f:${s.fileId}`, async () => {
      try {
        const buf = await client.downloadAsBuffer(s);
        return new Blob([new Uint8Array(buf)], { type: mime });
      } catch {
        return null;
      }
    });

  return {
    fileId: s.fileId,
    emoji: emoji || s.emoji || '',
    sourceType: s.sourceType,
    width: s.width || 512,
    height: s.height || 512,
    mime,
    downloadThumb: () =>
      cachedBlob(thumbCache, `t:${s.fileId}`, async () => {
        try {
          // Prefer a small raster thumbnail so the picker grid shows immediately while full animation loads.
          const thumb = s.thumbnails.find((t) => t.type !== 'i' && t.type !== 'j') ?? s.thumbnails[0];
          const loc = thumb ?? (s.sourceType === 'static' ? s : null);
          if (!loc) return null;
          const buf = await client.downloadAsBuffer(loc);
          return new Blob([new Uint8Array(buf)], { type: thumb ? 'image/webp' : mime });
        } catch {
          return null;
        }
      }),
    downloadFull,
    loadAnimationJson: () => {
      if (s.sourceType !== 'animated') return Promise.resolve(null);
      return lruGet(jsonCache, `j:${s.fileId}`, async () => {
        const blob = await downloadFull();
        return blob ? readSticker(blob) : null;
      });
    },
  };
}

/** Synchronously returns cached Telegram sticker packs for `accountId` if loaded this session. */
export function cachedTelegramStickerPacks(accountId: string): TelegramStickerPack[] | null {
  return packsCache.get(accountId) ?? null;
}

/** Clears in-memory and persistent sticker caches for an account (e.g. after Telegram sign-out). */
export function clearTelegramStickerCache(accountId: string): void {
  packsCache.delete(accountId);
  for (const key of packItemsCache.keys()) {
    if (key.startsWith(`${accountId}:`)) packItemsCache.delete(key);
  }
  if (typeof caches !== 'undefined') void caches.delete(CACHE_NAME).catch(() => undefined);
}

/** Lists installed regular Telegram sticker packs for the signed-in Telegram account, or null if not connected. */
export async function listTelegramStickerPacks(accountId: string, refresh = false): Promise<TelegramStickerPack[] | null> {
  if (!refresh && packsCache.has(accountId)) return packsCache.get(accountId)!;
  const client = telegramClient(accountId);
  if (!client) return null;
  const me = await signedInAs(client).catch(() => null);
  if (!me) return null;
  const sets = await client.getInstalledStickers();
  const packs: TelegramStickerPack[] = sets
    .filter((s) => s.type === 'sticker' && !s.isArchived)
    .map((s) => {
      const packId = s.brief.id.toString();
      const pack: TelegramStickerPack = {
        id: packId,
        shortName: s.shortName,
        title: s.title,
        count: s.count,
        raw: s,
        downloadIcon: () =>
          cachedBlob(thumbCache, `pack:${accountId}:${packId}`, () =>
            withIconSlot(async () => {
              try {
                // Use the pack's small raster thumbnail when available (skipping stripped/outline/video/gzipped TGS thumbs).
                const thumb = s.thumbnails.find((t) => !t.isVideo && (t.type === 's' || t.type === 'm'));
                if (thumb) {
                  const buf = new Uint8Array(await client.downloadAsBuffer(thumb));
                  if (buf.length && !isGzipBytes(buf)) return new Blob([buf], { type: 'image/webp' });
                }
                // Fall back to the first sticker in the pack (standard Telegram behavior when a pack has no custom thumb).
                const items = await loadTelegramStickerPack(accountId, pack);
                return (await items[0]?.downloadThumb()) ?? null;
              } catch {
                return null;
              }
            }),
          ),
      };
      return pack;
    });
  packsCache.set(accountId, packs);
  return packs;
}

/** Loads all stickers inside one installed Telegram sticker pack (deduplicated & cached per session). */
export function loadTelegramStickerPack(accountId: string, pack: TelegramStickerPack): Promise<TelegramStickerItem[]> {
  const key = `${accountId}:${pack.id}`;
  const cached = packItemsCache.get(key);
  if (cached) return cached;
  const client = telegramClient(accountId);
  if (!client) return Promise.resolve([]);
  const p = client
    .getStickerSet(pack.raw)
    .then((full) => full.stickers.map((info) => stickerToItem(client, info.sticker, info.alt || info.emoji)))
    .catch((err) => {
      packItemsCache.delete(key);
      throw err;
    });
  packItemsCache.set(key, p);
  return p;
}
