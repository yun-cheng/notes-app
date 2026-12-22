import { Long, Sticker, type StickerSet, type tl } from '@mtcute/web';
import { readSticker } from '../domain/stickerFile';
import { registerTelegramStickerReset } from './status';
import { signedInAs, telegramClient } from './telegramLive';

/**
 * Reading the user's installed Telegram sticker packs (since 2026-12-11), scoped to linked Telegram chats by default
 * (with an opt-in "Use Telegram stickers everywhere" setting): loaded lazily when the Sticker Picker opens where
 * Telegram stickers are allowed, cached in memory per session AND persisted in browser Cache Storage
 * (`telegram-stickers-v1`) so pack icons, thumbnails, and `.tgs`/`.webm` animations load instantaneously across reloads.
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
  /** Current MTProto fileId (used for sending to Telegram; embeds rotating file_reference). */
  fileId: string;
  /** Permanently stable Telegram uniqueFileId (safe to persist in Favorites, Collections, Labels, and disk cache). */
  uniqueId: string;
  /** Raw 64-bit Telegram document ID as string (fallback match for legacy saved entries). */
  docId: string;
  /** Sticker pack ID if known from the sticker's attributes. */
  packId?: string;
  emoji: string;
  sourceType: 'static' | 'animated' | 'video';
  width: number;
  height: number;
  mime: string;
  /** Raw input document handle for Telegram fave/unfave calls. */
  inputDocument?: tl.RawInputDocument;
  downloadThumb: () => Promise<Blob | null>;
  downloadFull: () => Promise<Blob | null>;
  /** Unzipped Lottie JSON for animated `.tgs` stickers, cached across previews. */
  loadAnimationJson: () => Promise<string | null>;
}

const MAX_BLOBS = 120;
const LEGACY_CACHE_NAME = 'telegram-stickers-v1';
const cacheNameFor = (accountId: string) => `${LEGACY_CACHE_NAME}:${accountId}`;
const MAX_PERSISTED_BLOBS = 400;

const packsCache = new Map<string, TelegramStickerPack[]>();
const favedCache = new Map<string, TelegramStickerItem[]>();
const packItemsCache = new Map<string, Promise<TelegramStickerItem[]>>();
const signInChecks = new Map<string, Promise<boolean>>();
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

async function openDiskCache(accountId: string): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(cacheNameFor(accountId));
  } catch {
    return null;
  }
}

async function readDiskBlob(accountId: string, key: string): Promise<Blob | null> {
  const cache = await openDiskCache(accountId);
  if (!cache) return null;
  try {
    const hit = await cache.match(cacheUrl(key));
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}

async function writeDiskBlob(accountId: string, key: string, blob: Blob): Promise<void> {
  const cache = await openDiskCache(accountId);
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
function cachedBlob(accountId: string, map: Map<string, Promise<Blob | null>>, key: string, fetchRemote: () => Promise<Blob | null>): Promise<Blob | null> {
  const scopedKey = `${accountId}:${key}`;
  return lruGet(map, scopedKey, async () => {
    const disk = await readDiskBlob(accountId, key);
    if (disk) return disk;
    const fresh = await fetchRemote();
    if (fresh) void writeDiskBlob(accountId, key, fresh);
    return fresh;
  });
}

function stickerToItem(accountId: string, client: NonNullable<ReturnType<typeof telegramClient>>, s: Sticker, emoji: string, packIdHint?: string): TelegramStickerItem {
  const mime = s.mimeType || (s.sourceType === 'animated' ? 'application/x-tgsticker' : s.sourceType === 'video' ? 'video/webm' : 'image/webp');
  const uniqueId = s.uniqueFileId || s.fileId;
  const docId = s.raw.id.toString();
  const attrSet = s.attr.stickerset;
  const packId = packIdHint ?? (attrSet._ === 'inputStickerSetID' ? attrSet.id.toString() : undefined);
  const inputDocument: tl.RawInputDocument = {
    _: 'inputDocument',
    id: s.raw.id,
    accessHash: s.raw.accessHash,
    fileReference: s.raw.fileReference,
  };
  const downloadFull = () =>
    cachedBlob(accountId, fullCache, `f:${uniqueId}`, async () => {
      try {
        const buf = await client.downloadAsBuffer(s);
        return new Blob([new Uint8Array(buf)], { type: mime });
      } catch {
        return null;
      }
    });

  return {
    fileId: s.fileId,
    uniqueId,
    docId,
    ...(packId ? { packId } : {}),
    emoji: emoji || s.emoji || '',
    sourceType: s.sourceType,
    width: s.width || 512,
    height: s.height || 512,
    mime,
    inputDocument,
    downloadThumb: () =>
      cachedBlob(accountId, thumbCache, `t:${uniqueId}`, async () => {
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
      return lruGet(jsonCache, `${accountId}:j:${uniqueId}`, async () => {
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

/** Synchronously returns cached Telegram faved stickers for `accountId` if loaded this session. */
export function cachedTelegramFavedStickers(accountId: string): TelegramStickerItem[] | null {
  return favedCache.get(accountId) ?? null;
}

/** Clears in-memory and persistent sticker caches for an account (e.g. after Telegram sign-out). */
export function clearTelegramStickerCache(accountId: string): void {
  const prefix = `${accountId}:`;
  packsCache.delete(accountId);
  favedCache.delete(accountId);
  signInChecks.delete(accountId);
  for (const key of packItemsCache.keys()) {
    if (key.startsWith(prefix)) packItemsCache.delete(key);
  }
  for (const key of thumbCache.keys()) {
    if (key.startsWith(prefix)) thumbCache.delete(key);
  }
  for (const key of fullCache.keys()) {
    if (key.startsWith(prefix)) fullCache.delete(key);
  }
  for (const key of jsonCache.keys()) {
    if (key.startsWith(prefix)) jsonCache.delete(key);
  }
  if (typeof caches !== 'undefined') {
    void caches.delete(cacheNameFor(accountId)).catch(() => undefined);
    void caches.delete(LEGACY_CACHE_NAME).catch(() => undefined);
  }
}

registerTelegramStickerReset(clearTelegramStickerCache);

/** Deduplicates concurrent `signedInAs` calls when packs and favorites load in parallel; transient errors propagate. */
function ensureSignedIn(accountId: string, client: NonNullable<ReturnType<typeof telegramClient>>): Promise<boolean> {
  const existing = signInChecks.get(accountId);
  if (existing) return existing;
  const p = signedInAs(client)
    .then((me) => Boolean(me))
    .finally(() => {
      if (signInChecks.get(accountId) === p) signInChecks.delete(accountId);
    });
  signInChecks.set(accountId, p);
  return p;
}

/** Lists the user's favorite stickers from Telegram (`messages.getFavedStickers`), or null if not connected. */
export async function listTelegramFavedStickers(accountId: string, refresh = false): Promise<TelegramStickerItem[] | null> {
  if (!refresh && favedCache.has(accountId)) return favedCache.get(accountId)!;
  const client = telegramClient(accountId);
  if (!client) return null;
  if (!(await ensureSignedIn(accountId, client))) return null;
  const res = await client.call({ _: 'messages.getFavedStickers', hash: Long.ZERO });
  if (res._ !== 'messages.favedStickers') return favedCache.get(accountId) ?? [];
  const items: TelegramStickerItem[] = [];
  for (const rawDoc of res.stickers) {
    if (rawDoc._ !== 'document') continue;
    const stickerAttr = rawDoc.attributes.find(
      (a): a is tl.RawDocumentAttributeSticker | tl.RawDocumentAttributeCustomEmoji =>
        a._ === 'documentAttributeSticker' || a._ === 'documentAttributeCustomEmoji',
    );
    if (!stickerAttr) continue;
    const sizeAttr = rawDoc.attributes.find(
      (a): a is tl.RawDocumentAttributeImageSize | tl.RawDocumentAttributeVideo =>
        a._ === 'documentAttributeImageSize' || a._ === 'documentAttributeVideo',
    );
    const s = new Sticker(rawDoc, stickerAttr, sizeAttr);
    items.push(stickerToItem(accountId, client, s, stickerAttr.alt || s.emoji || ''));
  }
  if (telegramClient(accountId) === client) favedCache.set(accountId, items);
  return items;
}

/** Adds or removes a sticker in Telegram's own favorites list (`messages.faveSticker`). */
export async function setTelegramStickerFaved(accountId: string, item: TelegramStickerItem, faved: boolean): Promise<boolean> {
  const client = telegramClient(accountId);
  if (!client || !item.inputDocument) return false;
  try {
    await client.call({ _: 'messages.faveSticker', id: item.inputDocument, unfave: !faved });
    const prev = favedCache.get(accountId);
    if (prev) {
      const next = faved
        ? [item, ...prev.filter((x) => x.uniqueId !== item.uniqueId)]
        : prev.filter((x) => x.uniqueId !== item.uniqueId && x.fileId !== item.fileId);
      favedCache.set(accountId, next);
    }
    return true;
  } catch {
    return false;
  }
}

/** Lists installed regular Telegram sticker packs for the signed-in Telegram account, or null if not connected. */
export async function listTelegramStickerPacks(accountId: string, refresh = false): Promise<TelegramStickerPack[] | null> {
  if (!refresh && packsCache.has(accountId)) return packsCache.get(accountId)!;
  const client = telegramClient(accountId);
  if (!client) return null;
  if (!(await ensureSignedIn(accountId, client))) return null;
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
          cachedBlob(accountId, thumbCache, `pack:${packId}`, () =>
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
  if (telegramClient(accountId) === client) packsCache.set(accountId, packs);
  return packs;
}

/** Loads all stickers inside one installed Telegram sticker pack (deduplicated & cached per session). */
export function loadTelegramStickerPack(accountId: string, pack: TelegramStickerPack, refresh = false): Promise<TelegramStickerItem[]> {
  const key = `${accountId}:${pack.id}`;
  if (!refresh) {
    const cached = packItemsCache.get(key);
    if (cached) return cached;
  } else {
    packItemsCache.delete(key);
  }
  const client = telegramClient(accountId);
  if (!client) return Promise.reject(new Error('Telegram is not connected.'));
  const p = client
    .getStickerSet(pack.raw)
    .then((full) => full.stickers.map((info) => stickerToItem(accountId, client, info.sticker, info.alt || info.emoji, pack.id)))
    .catch((err) => {
      if (packItemsCache.get(key) === p) packItemsCache.delete(key);
      throw err;
    });
  packItemsCache.set(key, p);
  return p;
}
