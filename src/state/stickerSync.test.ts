import { describe, expect, it } from 'vitest';
import {
  FAVORITE_STICKERS_KEY,
  STICKER_COLLECTIONS_KEY,
  STICKER_LABELS_KEY,
  TELEGRAM_STICKERS_EVERYWHERE_KEY,
} from '../domain/stickers';
import type { DraftChange, ServerDraft } from '../sync/protocol';
import { Drafts, type DraftStorage } from './drafts';
import {
  bindStickerMetaDrafts,
  saveStickerCollections,
  saveStickerFavorites,
  saveStickerLabels,
  saveTelegramStickersEverywhere,
} from './stickerSync';

function memoryStorage(): DraftStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

function memoryRepo() {
  const meta = new Map<string, unknown>();
  return {
    meta,
    getMeta: async (k: string) => meta.get(k),
    setMeta: async (k: string, v: unknown) => {
      meta.set(k, v);
    },
  };
}

function mockServer() {
  const rows = new Map<string, ServerDraft>();
  let clock = 1000;
  return {
    rows,
    api: {
      send: async (changes: DraftChange[]) => {
        for (const d of changes) rows.set(`${d.kind}:${d.key}`, { ...d, at: ++clock });
      },
      fetch: async (since: number) => {
        const drafts = [...rows.values()].filter((d) => d.at > since && (since || d.value !== null));
        return { drafts, at: Math.max(since, ...drafts.map((d) => d.at)) };
      },
    },
  };
}

describe('stickerSync across devices', () => {
  it('syncs favorites, custom collections, and labels between two devices via Drafts', async () => {
    const srv = mockServer();
    const phoneRepo = memoryRepo();
    const laptopRepo = memoryRepo();
    const phoneDrafts = new Drafts('me', srv.api, memoryStorage());
    const laptopDrafts = new Drafts('me', srv.api, memoryStorage());

    const stopPhone = bindStickerMetaDrafts(phoneRepo, phoneDrafts);
    const stopLaptop = bindStickerMetaDrafts(laptopRepo, laptopDrafts);

    await saveStickerFavorites(phoneRepo, phoneDrafts, [{ id: 'st-1', emoji: '🚀', addedAt: 10 }]);
    await saveStickerCollections(phoneRepo, phoneDrafts, [
      { id: 'c1', name: 'Cats', createdAt: 20, stickers: [{ id: 'st-1', emoji: '🚀', addedAt: 20 }] },
    ]);
    await saveStickerLabels(phoneRepo, phoneDrafts, { 'st-1': 'ship it' });
    await saveTelegramStickersEverywhere(phoneRepo, phoneDrafts, true);

    await phoneDrafts.send();
    await laptopDrafts.sync();
    // Flush async repo.setMeta microtasks triggered by drafts.subscribe.
    await new Promise((r) => setTimeout(r, 10));

    expect(await laptopRepo.getMeta(FAVORITE_STICKERS_KEY)).toEqual([{ id: 'st-1', emoji: '🚀', addedAt: 10 }]);
    expect(await laptopRepo.getMeta(STICKER_COLLECTIONS_KEY)).toEqual([
      { id: 'c1', name: 'Cats', createdAt: 20, stickers: [{ id: 'st-1', emoji: '🚀', addedAt: 20 }] },
    ]);
    expect(await laptopRepo.getMeta(STICKER_LABELS_KEY)).toEqual({ 'st-1': 'ship it' });
    expect(await laptopRepo.getMeta(TELEGRAM_STICKERS_EVERYWHERE_KEY)).toBe(true);

    stopPhone();
    stopLaptop();
  });

  it('seeds existing local sticker metadata up to remote once when remote has none yet', async () => {
    const srv = mockServer();
    const repo = memoryRepo();
    await repo.setMeta(FAVORITE_STICKERS_KEY, [{ id: 'local-old', emoji: '🔥', addedAt: 5 }]);
    const drafts = new Drafts('me', srv.api, memoryStorage());

    const stop = bindStickerMetaDrafts(repo, drafts);
    await new Promise((r) => setTimeout(r, 10));
    await drafts.send();

    expect(srv.rows.get('stickers:favorites')?.value).toEqual([{ id: 'local-old', emoji: '🔥', addedAt: 5 }]);
    stop();
  });

  it('persists sticker settings synchronously to Drafts storage before IndexedDB setMeta finishes', async () => {
    const srv = mockServer();
    const storage = memoryStorage();
    const drafts = new Drafts('me', srv.api, storage);
    const pendingRepo = {
      getMeta: async () => undefined,
      setMeta: () => new Promise<void>(() => undefined),
    };

    // Simulate clicking a setting toggle and reloading before async IndexedDB write resolves.
    void saveTelegramStickersEverywhere(pendingRepo, drafts, true);
    void saveStickerLabels(pendingRepo, drafts, { 'st-1': 'hi' });

    // A fresh Drafts instance reading the same storage after reload sees the values immediately.
    const reloadedDrafts = new Drafts('me', srv.api, storage);
    expect(reloadedDrafts.get('stickers', 'tgEverywhere')).toBe(true);
    expect(reloadedDrafts.get('stickers', 'labels')).toEqual({ 'st-1': 'hi' });

    // Binding on the reloaded page also reconciles repo meta from Drafts.
    const reloadedRepo = memoryRepo();
    const stop = bindStickerMetaDrafts(reloadedRepo, reloadedDrafts);
    await new Promise((r) => setTimeout(r, 10));
    expect(await reloadedRepo.getMeta(TELEGRAM_STICKERS_EVERYWHERE_KEY)).toBe(true);
    expect(await reloadedRepo.getMeta(STICKER_LABELS_KEY)).toEqual({ 'st-1': 'hi' });
    stop();
  });
});
