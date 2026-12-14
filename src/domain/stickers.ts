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
export const STICKER_COLLECTIONS_KEY = 'stickers:collections';
export const TELEGRAM_STICKERS_EVERYWHERE_KEY = 'stickers:tgEverywhere';

/** Normalizes the opt-in setting allowing connected Telegram sticker packs in non-Telegram spaces (off by default). */
export const readTelegramStickersEverywhere = (raw: unknown): boolean => raw === true;
const MAX_FAVORITES = 120;
const MAX_COLLECTIONS = 30;
const MAX_COLLECTION_STICKERS = 120;
const MAX_LABEL_LENGTH = 80;
const MAX_COLLECTION_NAME = 40;

export interface FavoriteSticker {
  /** Primary attachment ID for local stickers, or `fileId` for Telegram pack stickers (when `tgPackId` is set). */
  id: string;
  /** Canonical sticker identity shared across sent copies (`tg:<fileId>` or original sticker ID) for deduplication. */
  sourceId?: string;
  /** Companion `.tgs` Lottie animation attachment ID for animated stickers. */
  motionId?: string;
  /** True for WebM video stickers. */
  isVideo?: boolean;
  /** Still poster attachment ID for video stickers, when available. */
  poster?: string;
  /** Associated emoji (for search and Telegram `alt`). */
  emoji?: string;
  /** Telegram pack ID when saved from a Telegram pack; strictly shown only inside linked Telegram chats unless opted in. */
  tgPackId?: string;
  /** True when a Telegram-sourced favorite/collection item has been backed up as a Google Drive attachment so devices without Telegram can display and send it. */
  driveBacked?: boolean;
  /** When this sticker was saved to favorites/collection (or sent, for recents). */
  addedAt: number;
}

export interface StickerCollection {
  id: string;
  name: string;
  createdAt: number;
  stickers: FavoriteSticker[];
}

export const isTelegramSavedSticker = (s: Pick<FavoriteSticker, 'tgPackId'>): boolean => !!s.tgPackId;

/** True when `s.id` is a Google Drive attachment ID playable without a live Telegram connection. */
export const isDriveBackedSticker = (s: Pick<FavoriteSticker, 'tgPackId' | 'driveBacked'>): boolean =>
  !s.tgPackId || s.driveBacked === true;

/** Filters saved stickers so Telegram pack stickers never appear outside linked Telegram chats. */
export function visibleSavedStickers(list: readonly FavoriteSticker[], isLinkedTelegram: boolean): FavoriteSticker[] {
  return isLinkedTelegram ? [...list] : list.filter((s) => !s.tgPackId);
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
  const tgFileId = typeof firstBlock?.attrs?.tgFileId === 'string' && firstBlock.attrs.tgFileId ? firstBlock.attrs.tgFileId : undefined;
  const stickerKey = typeof firstBlock?.attrs?.stickerKey === 'string' && firstBlock.attrs.stickerKey ? firstBlock.attrs.stickerKey : undefined;
  const sourceId = tgFileId ? `tg:${tgFileId}` : stickerKey;

  if (media.video) {
    const file = fileAttachments(card.content)[0];
    if (!file || !isVideo(file)) return null;
    return {
      id: file.id,
      ...(sourceId ? { sourceId } : {}),
      isVideo: true,
      ...(file.poster ? { poster: file.poster } : {}),
      ...(emoji ? { emoji } : {}),
    };
  }

  const motionId = isStickerAnimation(media.facts?.motion) ? media.facts!.motion!.id : undefined;
  return {
    id: media.id,
    ...(sourceId ? { sourceId } : {}),
    ...(motionId ? { motionId } : {}),
    ...(emoji ? { emoji } : {}),
  };
}

/** Computes a deduplication key for a sticker card so resending the same sticker never creates duplicates in Recent. */
function recentStickerKey(card: Card, item: Omit<FavoriteSticker, 'addedAt'>): string {
  if (item.sourceId) return `src:${item.sourceId}`;
  const firstBlock = (card.content.content ?? []).find((n) => n.type === 'photo' || n.type === 'file');
  const attrs = firstBlock?.attrs;
  const w = typeof attrs?.width === 'number' ? attrs.width : 0;
  const h = typeof attrs?.height === 'number' ? attrs.height : 0;
  if (item.isVideo) {
    const file = fileAttachments(card.content)[0];
    if (file?.size && file.size > 0) return `vid:${file.size}:${w}x${h}:${item.emoji ?? ''}`;
  }
  const media = mediaItems(card.content)[0];
  const motionSize = isStickerAnimation(media?.facts?.motion) ? media!.facts!.motion!.size : 0;
  if (motionSize && motionSize > 0) return `tgs:${motionSize}:${w}x${h}:${item.emoji ?? ''}`;
  return `id:${item.id}`;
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
    if (!item) continue;
    const key = recentStickerKey(card, item);
    if (seen.has(key) || seen.has(`id:${item.id}`)) continue;
    seen.add(key);
    seen.add(`id:${item.id}`);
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
      ...(typeof r.sourceId === 'string' && r.sourceId ? { sourceId: r.sourceId } : {}),
      ...(typeof r.motionId === 'string' && r.motionId ? { motionId: r.motionId } : {}),
      ...(r.isVideo === true ? { isVideo: true } : {}),
      ...(typeof r.poster === 'string' && r.poster ? { poster: r.poster } : {}),
      ...(typeof r.emoji === 'string' && r.emoji ? { emoji: r.emoji } : {}),
      ...(typeof r.tgPackId === 'string' && r.tgPackId ? { tgPackId: r.tgPackId } : {}),
      ...(r.driveBacked === true ? { driveBacked: true } : {}),
      addedAt: typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) ? r.addedAt : 0,
    });
  }
  return out;
}

/** Upgrades any matching unbacked Telegram sticker entries in `list` to point at their Google Drive attachment copy. */
export function upgradeBackedStickerList(
  list: readonly FavoriteSticker[],
  sourceId: string,
  backed: Pick<FavoriteSticker, 'id' | 'motionId' | 'isVideo' | 'poster'>,
): { list: FavoriteSticker[]; changed: boolean } {
  let changed = false;
  const next = list.map((s) => {
    if (s.driveBacked || !matchesFavoriteId(s, sourceId, sourceId)) return s;
    changed = true;
    return {
      ...s,
      id: backed.id,
      sourceId: s.sourceId || sourceId,
      ...(backed.motionId ? { motionId: backed.motionId } : {}),
      ...(backed.isVideo ? { isVideo: true } : {}),
      ...(backed.poster ? { poster: backed.poster } : {}),
      driveBacked: true,
    };
  });
  return { list: next, changed };
}

/** Upgrades any matching unbacked Telegram sticker entries across all collections to their Google Drive attachment copy. */
export function upgradeBackedCollections(
  collections: readonly StickerCollection[],
  sourceId: string,
  backed: Pick<FavoriteSticker, 'id' | 'motionId' | 'isVideo' | 'poster'>,
): { list: StickerCollection[]; changed: boolean } {
  let changed = false;
  const next = collections.map((c) => {
    const res = upgradeBackedStickerList(c.stickers, sourceId, backed);
    if (!res.changed) return c;
    changed = true;
    return { ...c, stickers: res.list };
  });
  return { list: next, changed };
}

/** Normalizes raw custom collections stored under `STICKER_COLLECTIONS_KEY`. */
export function readStickerCollections(raw: unknown): StickerCollection[] {
  if (!Array.isArray(raw)) return [];
  const out: StickerCollection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, MAX_COLLECTION_NAME) : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
      stickers: readFavoriteStickers(r.stickers).slice(0, MAX_COLLECTION_STICKERS),
    });
    if (out.length >= MAX_COLLECTIONS) break;
  }
  return out;
}

/** Filters collections for the current space: hides Telegram-only collections outside linked Telegram chats. */
export function visibleStickerCollections(
  collections: readonly StickerCollection[],
  isLinkedTelegram: boolean,
): StickerCollection[] {
  if (isLinkedTelegram) return collections.map((c) => ({ ...c, stickers: [...c.stickers] }));
  const out: StickerCollection[] = [];
  for (const c of collections) {
    const local = c.stickers.filter((s) => !s.tgPackId);
    // Keep empty collections (e.g. just created), or ones with at least one local sticker; hide Telegram-only ones.
    if (c.stickers.length === 0 || local.length > 0) out.push({ ...c, stickers: local });
  }
  return out;
}

/** Creates a new custom collection (optionally seeded with an initial sticker). */
export function createStickerCollection(
  list: readonly StickerCollection[],
  name: string,
  initial?: Omit<FavoriteSticker, 'addedAt'>,
  now = Date.now(),
  newId: () => string = () => crypto.randomUUID(),
): { list: StickerCollection[]; collection: StickerCollection | null } {
  const clean = name.trim().slice(0, MAX_COLLECTION_NAME);
  if (!clean || list.length >= MAX_COLLECTIONS) return { list: [...list], collection: null };
  const collection: StickerCollection = {
    id: newId(),
    name: clean,
    createdAt: now,
    stickers: initial ? [{ ...initial, addedAt: now }] : [],
  };
  return { list: [...list, collection], collection };
}

/** Renames a custom collection; ignores blank names. */
export function renameStickerCollection(
  list: readonly StickerCollection[],
  id: string,
  name: string,
): StickerCollection[] {
  const clean = name.trim().slice(0, MAX_COLLECTION_NAME);
  if (!clean) return [...list];
  return list.map((c) => (c.id === id ? { ...c, name: clean } : c));
}

/** Deletes a custom collection by ID. */
export function deleteStickerCollection(list: readonly StickerCollection[], id: string): StickerCollection[] {
  return list.filter((c) => c.id !== id);
}

export const isStickerInCollection = (
  collection: Pick<StickerCollection, 'stickers'>,
  stickerId: string,
  sourceId?: string,
): boolean => collection.stickers.some((s) => matchesFavoriteId(s, stickerId, sourceId));

/** Adds a sticker to a collection (at front) or removes it if already present. */
export function toggleStickerInCollection(
  list: readonly StickerCollection[],
  collectionId: string,
  item: Omit<FavoriteSticker, 'addedAt'>,
  now = Date.now(),
): { list: StickerCollection[]; added: boolean } {
  let added = false;
  const next = list.map((c) => {
    if (c.id !== collectionId) return c;
    if (c.stickers.some((s) => matchesFavoriteId(s, item.id, item.sourceId))) {
      added = false;
      return { ...c, stickers: c.stickers.filter((s) => !matchesFavoriteId(s, item.id, item.sourceId)) };
    }
    added = true;
    return { ...c, stickers: [{ ...item, addedAt: now }, ...c.stickers].slice(0, MAX_COLLECTION_STICKERS) };
  });
  return { list: next, added };
}

function reorderById<T extends { id: string }>(list: readonly T[], fromId: string, toId: string): T[] {
  if (fromId === toId) return [...list];
  const from = list.findIndex((x) => x.id === fromId);
  const to = list.findIndex((x) => x.id === toId);
  if (from < 0 || to < 0) return [...list];
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function moveById<T extends { id: string }>(list: readonly T[], id: string, delta: -1 | 1): T[] {
  const from = list.findIndex((x) => x.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Moves a custom collection one slot earlier (-1) or later (+1) in the tab bar. */
export const moveStickerCollection = (list: readonly StickerCollection[], id: string, delta: -1 | 1): StickerCollection[] =>
  moveById(list, id, delta);

/** Reorders custom collections by dragging `fromId` onto `toId`. */
export const reorderStickerCollections = (list: readonly StickerCollection[], fromId: string, toId: string): StickerCollection[] =>
  reorderById(list, fromId, toId);

/** Moves a sticker one slot earlier (-1) or later (+1) inside a custom collection. */
export function moveStickerInCollection(
  list: readonly StickerCollection[],
  collectionId: string,
  stickerId: string,
  delta: -1 | 1,
): StickerCollection[] {
  return list.map((c) => (c.id === collectionId ? { ...c, stickers: moveById(c.stickers, stickerId, delta) } : c));
}

/** Reorders stickers inside a custom collection by dragging `fromId` onto `toId`. */
export function reorderStickerInCollection(
  list: readonly StickerCollection[],
  collectionId: string,
  fromId: string,
  toId: string,
): StickerCollection[] {
  return list.map((c) => (c.id === collectionId ? { ...c, stickers: reorderById(c.stickers, fromId, toId) } : c));
}

/** Moves a sticker one slot earlier (-1) or later (+1) inside Favorites. */
export const moveFavoriteSticker = (list: readonly FavoriteSticker[], stickerId: string, delta: -1 | 1): FavoriteSticker[] =>
  moveById(list, stickerId, delta);

/** Reorders stickers inside Favorites by dragging `fromId` onto `toId`. */
export const reorderFavoriteStickers = (list: readonly FavoriteSticker[], fromId: string, toId: string): FavoriteSticker[] =>
  reorderById(list, fromId, toId);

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

const matchesFavoriteId = (s: FavoriteSticker, id: string, sourceId?: string): boolean =>
  s.id === id || (!!sourceId && (s.id === sourceId || s.sourceId === sourceId)) || (!!s.sourceId && s.sourceId === id);

/** Matches a live Telegram sticker against any cross-platform saved ID (`uniqueId`, `fileId`, raw `docId`, or `"tg:<docId>"`). */
export function telegramStickerMatchesId(
  item: { uniqueId: string; fileId: string; docId: string },
  id: string,
): boolean {
  const bare = id.startsWith('tg:') ? id.slice(3) : id;
  return item.uniqueId === id || item.fileId === id || item.docId === id || item.docId === bare;
}

export const isFavoriteSticker = (list: readonly FavoriteSticker[], id: string, sourceId?: string): boolean =>
  list.some((s) => matchesFavoriteId(s, id, sourceId));

/** Adds a sticker to favorites (at the front) or removes it if already present. */
export function toggleFavoriteSticker(
  list: readonly FavoriteSticker[],
  item: Omit<FavoriteSticker, 'addedAt'>,
  now = Date.now(),
): { list: FavoriteSticker[]; added: boolean } {
  if (list.some((s) => matchesFavoriteId(s, item.id, item.sourceId))) {
    return { list: list.filter((s) => !matchesFavoriteId(s, item.id, item.sourceId)), added: false };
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
