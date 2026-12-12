import { fileAttachments, isStickerAnimation, isVideo, mediaItems } from './content';
import { mediaKindOf } from './mediaEntry';
import type { Card } from './types';

/**
 * Sticker picker state & helpers (since 2026-12-11): favorite stickers kept per account in device meta
 * (`stickers:favorites`), custom per-sticker search labels (`stickers:labels`), and recent stickers gathered from
 * the user's own sent stickers in open spaces. Telegram's own packs stay strictly in linked Telegram chats
 * (`src/telegram/stickers.ts`) and are never copied into the app's own spaces.
 */

export const FAVORITE_STICKERS_KEY = 'stickers:favorites';
export const STICKER_LABELS_KEY = 'stickers:labels';
const MAX_FAVORITES = 120;
const MAX_LABEL_LENGTH = 80;

export interface FavoriteSticker {
  /** Primary attachment ID (still image for static/animated stickers, or video attachment ID for video stickers). */
  id: string;
  /** Companion `.tgs` Lottie animation attachment ID for animated stickers. */
  motionId?: string;
  /** True for WebM video stickers. */
  isVideo?: boolean;
  /** Still poster attachment ID for video stickers, when available. */
  poster?: string;
  /** Associated emoji (for search and Telegram `alt`). */
  emoji?: string;
  /** When this sticker was saved to favorites (or sent, for recents). */
  addedAt: number;
}

/** Extracts a reusable sticker descriptor from a card if it is a pure sticker entry, else null. */
export function stickerOfCard(card: Card | undefined): Omit<FavoriteSticker, 'addedAt'> | null {
  if (!card || card.type !== 'note' || card.deleted) return null;
  const kind = mediaKindOf(card);
  if (kind !== 'photo' && kind !== 'video') return null;
  const media = mediaItems(card.content)[0];
  if (!media || media.look !== 'sticker') return null;

  const firstBlock = (card.content.content ?? []).find((n) => n.type === 'photo' || n.type === 'file');
  const emoji = typeof firstBlock?.attrs?.emoji === 'string' && firstBlock.attrs.emoji ? firstBlock.attrs.emoji : undefined;

  if (media.video) {
    const file = fileAttachments(card.content)[0];
    if (!file || !isVideo(file)) return null;
    return {
      id: file.id,
      isVideo: true,
      ...(file.poster ? { poster: file.poster } : {}),
      ...(emoji ? { emoji } : {}),
    };
  }

  const motionId = isStickerAnimation(media.facts?.motion) ? media.facts!.motion!.id : undefined;
  return {
    id: media.id,
    ...(motionId ? { motionId } : {}),
    ...(emoji ? { emoji } : {}),
  };
}

/**
 * Collects unique stickers recently sent by `accountId` across open (unlocked) spaces, newest first.
 * Excludes other people's stickers and locked vaults so Recent reflects only what the user themselves recently used.
 */
export function recentStickers(cards: readonly Card[], accountId: string, lockedVaults: ReadonlySet<string>, limit = 40): FavoriteSticker[] {
  const found: FavoriteSticker[] = [];
  const seen = new Set<string>();
  const sorted = [...cards].sort((a, b) => b.createdAt - a.createdAt);
  for (const card of sorted) {
    if (card.deleted || lockedVaults.has(card.vaultId)) continue;
    if (card.author && card.author.id !== accountId) continue;
    const item = stickerOfCard(card);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    found.push({ ...item, addedAt: card.createdAt });
    if (found.length >= limit) break;
  }
  return found;
}

/** Normalizes raw meta stored under `FAVORITE_STICKERS_KEY`. */
export function readFavoriteStickers(raw: unknown): FavoriteSticker[] {
  if (!Array.isArray(raw)) return [];
  const out: FavoriteSticker[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push({
      id: r.id,
      ...(typeof r.motionId === 'string' && r.motionId ? { motionId: r.motionId } : {}),
      ...(r.isVideo === true ? { isVideo: true } : {}),
      ...(typeof r.poster === 'string' && r.poster ? { poster: r.poster } : {}),
      ...(typeof r.emoji === 'string' && r.emoji ? { emoji: r.emoji } : {}),
      addedAt: typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) ? r.addedAt : 0,
    });
  }
  return out;
}

/** Normalizes raw custom labels stored under `STICKER_LABELS_KEY` (`stickerKey -> label`). */
export function readStickerLabels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val !== 'string') continue;
    const clean = val.trim().slice(0, MAX_LABEL_LENGTH);
    if (key && clean) out[key] = clean;
  }
  return out;
}

/** Returns a new labels map with `key` set to `label` (or removed if blank). */
export function withStickerLabel(labels: Readonly<Record<string, string>>, key: string, label: string): Record<string, string> {
  const next = { ...labels };
  const clean = label.trim().slice(0, MAX_LABEL_LENGTH);
  if (clean) next[key] = clean;
  else delete next[key];
  return next;
}

export const isFavoriteSticker = (list: readonly FavoriteSticker[], id: string): boolean => list.some((s) => s.id === id);

/** Adds a sticker to favorites (at the front) or removes it if already present. */
export function toggleFavoriteSticker(
  list: readonly FavoriteSticker[],
  item: Omit<FavoriteSticker, 'addedAt'>,
  now = Date.now(),
): { list: FavoriteSticker[]; added: boolean } {
  if (list.some((s) => s.id === item.id)) {
    return { list: list.filter((s) => s.id !== item.id), added: false };
  }
  const next: FavoriteSticker = { ...item, addedAt: now };
  return { list: [next, ...list].slice(0, MAX_FAVORITES), added: true };
}

/** Strips emoji presentation variation selectors so `❤` and `❤️` compare equal. */
const normEmoji = (s: string): string => s.replace(/\uFE0F/g, '');

/**
 * Matches a sticker against a search query using:
 * 1. Custom user label (substring of all space-separated terms, case-insensitive)
 * 2. Pack title (when provided, substring of all terms, case-insensitive)
 * 3. Direct emoji match (with variation selector normalization)
 * 4. Resolved emoji list from English keyword lookup (`searchEmoji(query)`)
 */
export function matchesStickerQuery(
  item: { emoji?: string; label?: string; packTitle?: string },
  query: string,
  matchingEmojis: readonly string[] = [],
): boolean {
  const q = query.trim();
  if (!q) return true;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const label = item.label?.toLowerCase() ?? '';
  if (label && terms.every((t) => label.includes(t))) return true;
  const packTitle = item.packTitle?.toLowerCase() ?? '';
  if (packTitle && terms.every((t) => packTitle.includes(t))) return true;
  const emoji = item.emoji ? normEmoji(item.emoji) : '';
  if (!emoji) return false;
  if (emoji.includes(normEmoji(q))) return true;
  return matchingEmojis.some((e) => {
    const ne = normEmoji(e);
    return ne.length > 0 && emoji.includes(ne);
  });
}

/** Filters stickers by emoji, keyword-resolved emojis, custom label, or pack title. */
export function filterStickersByEmoji<T extends { emoji?: string }>(
  list: readonly T[],
  query: string,
  opts?: { matchingEmojis?: readonly string[]; labelOf?: (item: T) => string | undefined; packTitle?: string },
): T[] {
  const q = query.trim();
  if (!q) return [...list];
  const emojis = opts?.matchingEmojis ?? [];
  return list.filter((item) =>
    matchesStickerQuery({ emoji: item.emoji, label: opts?.labelOf?.(item), packTitle: opts?.packTitle }, q, emojis),
  );
}
