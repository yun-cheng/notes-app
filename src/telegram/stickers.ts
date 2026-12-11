import type { Sticker, StickerSet } from '@mtcute/web';
import { signedInAs, telegramClient } from './telegramLive';

/**
 * Reading the user's installed Telegram sticker packs (since 2026-12-11), strictly for use inside linked Telegram
 * chats (`PLAN.md`): Telegram's packs are artists' work published for Telegram and are never copied into the app's
 * own spaces. Loaded lazily only when the Sticker Picker opens inside a linked Telegram chat.
 */

export interface TelegramStickerPack {
  id: string;
  shortName: string;
  title: string;
  count: number;
  /** Internal handle passed back to `loadTelegramStickerPack`. */
  raw: StickerSet;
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
}

const thumbCache = new Map<string, Promise<Blob | null>>();

function stickerToItem(client: NonNullable<ReturnType<typeof telegramClient>>, s: Sticker, emoji: string): TelegramStickerItem {
  const mime = s.mimeType || (s.sourceType === 'animated' ? 'application/x-tgsticker' : s.sourceType === 'video' ? 'video/webm' : 'image/webp');
  return {
    fileId: s.fileId,
    emoji: emoji || s.emoji || '',
    sourceType: s.sourceType,
    width: s.width || 512,
    height: s.height || 512,
    mime,
    downloadThumb: () => {
      const key = `t:${s.fileId}`;
      let hit = thumbCache.get(key);
      if (!hit) {
        hit = (async () => {
          try {
            // Prefer a small raster thumbnail so the picker grid stays fast (works for static, animated, and video).
            const thumb = s.thumbnails.find((t) => t.type !== 'i' && t.type !== 'j') ?? s.thumbnails[0];
            const loc = thumb ?? (s.sourceType === 'static' ? s : null);
            if (!loc) return null;
            const buf = await client.downloadAsBuffer(loc);
            return new Blob([new Uint8Array(buf)], { type: thumb ? 'image/webp' : mime });
          } catch {
            return null;
          }
        })();
        thumbCache.set(key, hit);
      }
      return hit;
    },
    downloadFull: async () => {
      try {
        const buf = await client.downloadAsBuffer(s);
        return new Blob([new Uint8Array(buf)], { type: mime });
      } catch {
        return null;
      }
    },
  };
}

/** Lists installed regular Telegram sticker packs for the signed-in Telegram account, or null if not connected. */
export async function listTelegramStickerPacks(accountId: string): Promise<TelegramStickerPack[] | null> {
  const client = telegramClient(accountId);
  if (!client) return null;
  const me = await signedInAs(client).catch(() => null);
  if (!me) return null;
  const sets = await client.getInstalledStickers();
  return sets
    .filter((s) => s.type === 'sticker' && !s.isArchived)
    .map((s) => ({
      id: s.brief.id.toString(),
      shortName: s.shortName,
      title: s.title,
      count: s.count,
      raw: s,
    }));
}

/** Loads all stickers inside one installed Telegram sticker pack. */
export async function loadTelegramStickerPack(accountId: string, pack: TelegramStickerPack): Promise<TelegramStickerItem[]> {
  const client = telegramClient(accountId);
  if (!client) return [];
  const full = await client.getStickerSet(pack.raw);
  return full.stickers.map((info) => stickerToItem(client, info.sticker, info.alt || info.emoji));
}
