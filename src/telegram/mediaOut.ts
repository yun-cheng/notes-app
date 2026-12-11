import type { InputMediaLike } from '@mtcute/web';
import {
  displayPhotoId,
  fileAttachments,
  isAudio,
  isStickerAnimation,
  isVideo,
  mediaLook,
  photoFacts,
  STICKER_ANIMATION_MIME,
  storedPages,
  walk,
  type MediaLook,
} from '../domain/content';
import type { NoteCard, TodoCard } from '../domain/types';
import type { TelegramText } from './toTelegram';

/**
 * Turning an entry's attachments into what Telegram takes (`InputMediaLike`, since 2026-12-11): photos, videos,
 * round video notes, GIFs, OGG/Opus voice messages (with waveforms), audio files, generic documents, and stickers
 * (either native Telegram file IDs, animated `.tgs` files, video stickers, or static WebP/PNG cutouts).
 */

/** Maximum caption length Telegram accepts on media messages. */
export const MAX_TELEGRAM_CAPTION = 1024;
/** Maximum items Telegram accepts in one media group (album). */
export const MAX_ALBUM_ITEMS = 10;
/** Maximum JPEG thumbnail size Telegram accepts for uploaded videos. */
const MAX_VIDEO_THUMB_BYTES = 200 * 1024;

export interface MediaReader {
  blob(id: string): Promise<Blob | null>;
}

export type OutgoingMedia =
  | { kind: 'photo'; id: string }
  | { kind: 'sticker'; id: string; motionId?: string; isVideo?: boolean; tgFileId?: string; emoji?: string; name?: string; mime?: string }
  | { kind: 'video'; id: string; name: string; mime: string; poster: string | null; width: number | null; height: number | null; duration: number | null; look?: MediaLook }
  | { kind: 'voice'; id: string; name: string; mime: string; duration: number | null; peaks: number[] }
  | { kind: 'audio'; id: string; name: string; mime: string; duration: number | null }
  | { kind: 'document'; id: string; name: string; mime: string };

type Entry = NoteCard | TodoCard;

/** Extracts every attachment in an entry (across all pages), in document order. */
export function extractOutgoingMedia(card: Entry): OutgoingMedia[] {
  const out: OutgoingMedia[] = [];
  for (const doc of [card.content, ...storedPages(card)]) {
    walk(doc, (n) => {
      if (n.type === 'photo' && typeof n.attrs?.id === 'string') {
        const facts = photoFacts(n.attrs);
        const look = mediaLook(n.attrs.look);
        const tgFileId = typeof n.attrs.tgFileId === 'string' && n.attrs.tgFileId ? n.attrs.tgFileId : undefined;
        const emoji = typeof n.attrs.emoji === 'string' && n.attrs.emoji ? n.attrs.emoji : undefined;
        const id = displayPhotoId(n.attrs.id, facts);
        if (look === 'sticker') {
          out.push({
            kind: 'sticker',
            id,
            ...(isStickerAnimation(facts.motion) ? { motionId: facts.motion!.id } : {}),
            ...(tgFileId ? { tgFileId } : {}),
            ...(emoji ? { emoji } : {}),
          });
        } else {
          out.push({ kind: 'photo', id });
        }
        return;
      }
      if (n.type === 'file' && typeof n.attrs?.id === 'string') {
        const [file] = fileAttachments(n);
        if (!file) return;
        const tgFileId = typeof n.attrs.tgFileId === 'string' && n.attrs.tgFileId ? n.attrs.tgFileId : undefined;
        const emoji = typeof n.attrs.emoji === 'string' && n.attrs.emoji ? n.attrs.emoji : undefined;
        if (isVideo(file)) {
          if (file.look === 'sticker') {
            out.push({
              kind: 'sticker',
              id: file.id,
              isVideo: true,
              name: file.name,
              mime: file.mime || 'video/webm',
              ...(tgFileId ? { tgFileId } : {}),
              ...(emoji ? { emoji } : {}),
            });
          } else {
            out.push({
              kind: 'video',
              id: file.id,
              name: file.name,
              mime: file.mime || 'video/mp4',
              poster: file.poster ?? null,
              width: file.width ?? null,
              height: file.height ?? null,
              duration: file.duration ?? null,
              ...(file.look ? { look: file.look } : {}),
            });
          }
          return;
        }
        if (isAudio(file)) {
          const mime = (file.mime || '').toLowerCase();
          const isOgg = mime === 'audio/ogg' || /\.ogg$/i.test(file.name);
          if (isOgg) {
            out.push({
              kind: 'voice',
              id: file.id,
              name: file.name,
              mime: 'audio/ogg',
              duration: file.duration ?? null,
              peaks: file.peaks ?? [],
            });
          } else {
            out.push({
              kind: 'audio',
              id: file.id,
              name: file.name,
              mime: file.mime || 'audio/mpeg',
              duration: file.duration ?? null,
            });
          }
          return;
        }
        out.push({
          kind: 'document',
          id: file.id,
          name: file.name,
          mime: file.mime || 'application/octet-stream',
        });
      }
    });
  }
  return out;
}

/** Whether an attachment can be grouped into a Telegram media album (`sendMediaGroup`). */
export const isAlbumMedia = (m: OutgoingMedia): boolean => m.kind === 'photo' || (m.kind === 'video' && !m.look);

/** Whether an attachment can carry a Telegram caption directly. */
export const supportsCaption = (m: OutgoingMedia): boolean => m.kind !== 'sticker' && !(m.kind === 'video' && m.look === 'round');

/** Scales our 0–100 loudness peaks to Telegram's 0–31 waveform integers. */
export function telegramWaveform(peaks: readonly number[]): number[] | undefined {
  if (!peaks.length) return undefined;
  return peaks.map((p) => Math.max(0, Math.min(31, Math.round((p / 100) * 31))));
}

/**
 * Builds the `InputMediaLike` payload for one attachment by reading its blob from `reader`.
 * Returns `null` if the blob isn't available locally or on the server yet (caller retries later).
 */
export async function buildInputMedia(item: OutgoingMedia, reader: MediaReader, caption?: TelegramText): Promise<InputMediaLike | null> {
  const cap = caption?.text && supportsCaption(item) ? { caption } : {};

  if (item.kind === 'sticker') {
    if (item.tgFileId) return { type: 'sticker', file: item.tgFileId };
    if (item.motionId) {
      const blob = await reader.blob(item.motionId);
      if (!blob) return null;
      return { type: 'sticker', file: blob, fileName: 'sticker.tgs', fileMime: STICKER_ANIMATION_MIME, isAnimated: true };
    }
    const blob = await reader.blob(item.id);
    if (!blob) return null;
    if (item.isVideo) {
      return { type: 'sticker', file: blob, fileName: item.name || 'sticker.webm', fileMime: item.mime || 'video/webm', ...(item.emoji ? { alt: item.emoji } : {}) };
    }
    return { type: 'sticker', file: blob, fileName: 'sticker.webp', fileMime: blob.type || 'image/webp', ...(item.emoji ? { alt: item.emoji } : {}) };
  }

  const blob = await reader.blob(item.id);
  if (!blob) return null;

  if (item.kind === 'photo') {
    const mime = blob.type || 'image/jpeg';
    const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
    return { type: 'photo', file: blob, fileName: `photo.${ext}`, fileMime: mime, ...cap };
  }

  if (item.kind === 'video') {
    let thumb: Blob | undefined;
    if (item.poster) {
      const posterBlob = await reader.blob(item.poster).catch(() => null);
      if (posterBlob && posterBlob.size > 0 && posterBlob.size <= MAX_VIDEO_THUMB_BYTES && (!posterBlob.type || posterBlob.type === 'image/jpeg')) {
        thumb = posterBlob;
      }
    }
    return {
      type: 'video',
      file: blob,
      fileName: item.name,
      fileMime: item.mime,
      supportsStreaming: true,
      ...(item.width ? { width: Math.round(item.width) } : {}),
      ...(item.height ? { height: Math.round(item.height) } : {}),
      ...(item.duration ? { duration: Math.round(item.duration) } : {}),
      ...(item.look === 'gif' ? { isAnimated: true } : {}),
      ...(item.look === 'round' ? { isRound: true } : {}),
      ...(thumb ? { thumb } : {}),
      ...cap,
    };
  }

  if (item.kind === 'voice') {
    const waveform = telegramWaveform(item.peaks);
    return {
      type: 'voice',
      file: blob,
      fileName: item.name,
      fileMime: item.mime,
      ...(item.duration ? { duration: Math.round(item.duration) } : {}),
      ...(waveform ? { waveform } : {}),
      ...cap,
    };
  }

  if (item.kind === 'audio') {
    return {
      type: 'audio',
      file: blob,
      fileName: item.name,
      fileMime: item.mime,
      ...(item.duration ? { duration: Math.round(item.duration) } : {}),
      ...cap,
    };
  }

  return { type: 'document', file: blob, fileName: item.name, fileMime: item.mime, ...cap };
}
