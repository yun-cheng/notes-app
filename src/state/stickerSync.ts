import {
  FAVORITE_STICKERS_KEY,
  readFavoriteStickers,
  readStickerCollections,
  readStickerLabels,
  readTelegramStickersEverywhere,
  STICKER_COLLECTIONS_KEY,
  STICKER_LABELS_KEY,
  TELEGRAM_STICKERS_EVERYWHERE_KEY,
  type FavoriteSticker,
  type StickerCollection,
} from '../domain/stickers';
import type { CardRepository } from '../storage/repository';
import type { Drafts } from './drafts';

/**
 * Syncs per-account sticker favorites, custom collections, and custom search labels across the user's own devices
 * via the existing `drafts` channel (`kind: 'stickers'`, zero D1 migrations, exempt from 30-day draft expiration).
 */

type MetaStore = Pick<CardRepository, 'getMeta' | 'setMeta'>;

const SYNC_KEYS = {
  favorites: FAVORITE_STICKERS_KEY,
  collections: STICKER_COLLECTIONS_KEY,
  labels: STICKER_LABELS_KEY,
  tgEverywhere: TELEGRAM_STICKERS_EVERYWHERE_KEY,
} as const;

type StickerSyncKey = keyof typeof SYNC_KEYS;

function normalize(key: StickerSyncKey, raw: unknown): unknown {
  if (key === 'favorites') return readFavoriteStickers(raw);
  if (key === 'collections') return readStickerCollections(raw);
  if (key === 'tgEverywhere') return readTelegramStickersEverywhere(raw);
  return readStickerLabels(raw);
}

function isEmpty(key: StickerSyncKey, value: unknown): boolean {
  if (key === 'tgEverywhere') return value !== true;
  if (key === 'labels') return !value || Object.keys(value as Record<string, string>).length === 0;
  return !Array.isArray(value) || value.length === 0;
}

/** Saves sticker favorites locally and syncs them across the user's devices. */
export async function saveStickerFavorites(repo: MetaStore, drafts: Drafts, list: FavoriteSticker[]): Promise<void> {
  await repo.setMeta(FAVORITE_STICKERS_KEY, list);
  drafts.set('stickers', 'favorites', list);
}

/** Saves custom sticker collections locally and syncs them across the user's devices. */
export async function saveStickerCollections(repo: MetaStore, drafts: Drafts, list: StickerCollection[]): Promise<void> {
  await repo.setMeta(STICKER_COLLECTIONS_KEY, list);
  drafts.set('stickers', 'collections', list);
}

/** Saves custom sticker search labels locally and syncs them across the user's devices. */
export async function saveStickerLabels(repo: MetaStore, drafts: Drafts, labels: Record<string, string>): Promise<void> {
  await repo.setMeta(STICKER_LABELS_KEY, labels);
  drafts.set('stickers', 'labels', labels);
}

/** Saves the opt-in preference for using connected Telegram sticker packs in non-Telegram spaces, synced across devices. */
export async function saveTelegramStickersEverywhere(repo: MetaStore, drafts: Drafts, enabled: boolean): Promise<void> {
  await repo.setMeta(TELEGRAM_STICKERS_EVERYWHERE_KEY, enabled);
  drafts.set('stickers', 'tgEverywhere', enabled);
}

/**
 * Connects local sticker metadata (`repo` meta) with `Drafts` (`kind: 'stickers'`):
 * - Hydrates any synced values already fetched on this device into `repo` meta.
 * - Seeds remote sync once from existing local sticker metadata if remote has nothing for that key yet.
 * - Applies subsequent remote updates live into `repo` meta (which notifies any open StickerPicker).
 */
export function bindStickerMetaDrafts(repo: MetaStore, drafts: Drafts): () => void {
  let active = true;

  const applyRemote = async (key: StickerSyncKey, raw: unknown) => {
    if (!active || raw === undefined) return;
    const normalized = normalize(key, raw);
    const metaKey = SYNC_KEYS[key];
    const current = normalize(key, await repo.getMeta(metaKey));
    if (!active) return;
    if (JSON.stringify(current) === JSON.stringify(normalized)) return;
    await repo.setMeta(metaKey, normalized);
  };

  // Startup hydration & one-time local->remote seed for devices upgrading from local-only storage.
  void (async () => {
    const remote = drafts.list('stickers');
    for (const key of Object.keys(SYNC_KEYS) as StickerSyncKey[]) {
      if (!active) return;
      if (key in remote) {
        await applyRemote(key, remote[key]);
      } else {
        const local = normalize(key, await repo.getMeta(SYNC_KEYS[key]));
        if (active && !isEmpty(key, local)) {
          drafts.set('stickers', key, local);
        }
      }
    }
  })().catch(() => undefined);

  const unsub = drafts.subscribe((kind, key) => {
    if (kind !== 'stickers' || !(key in SYNC_KEYS)) return;
    void applyRemote(key as StickerSyncKey, drafts.get('stickers', key)).catch(() => undefined);
  });

  return () => {
    active = false;
    unsub();
  };
}
