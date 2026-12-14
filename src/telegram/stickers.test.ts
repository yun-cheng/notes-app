import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramClient } from '@mtcute/web';

const clients = new Map<string, TelegramClient>();
const signedInAsMock = vi.fn();

vi.mock('./telegramLive', () => ({
  telegramClient: (accountId: string) => clients.get(accountId) ?? null,
  signedInAs: (client: TelegramClient) => signedInAsMock(client),
}));

import {
  cachedTelegramFavedStickers,
  cachedTelegramStickerPacks,
  clearTelegramStickerCache,
  listTelegramFavedStickers,
  listTelegramStickerPacks,
  loadTelegramStickerPack,
  type TelegramStickerPack,
} from './stickers';

function makeFakeSticker(id: number, uniqueFileId: string) {
  return {
    fileId: `file-${id}`,
    uniqueFileId,
    raw: { id: { toString: () => String(id) }, accessHash: 1, fileReference: new Uint8Array([1]) },
    attr: { stickerset: { _: 'inputStickerSetID', id: { toString: () => '100' } } },
    emoji: '🔥',
    sourceType: 'static' as const,
    width: 512,
    height: 512,
    mimeType: 'image/webp',
    thumbnails: [],
  };
}

function makeFakePack(id: string): TelegramStickerPack {
  return {
    id,
    shortName: `pack_${id}`,
    title: `Pack ${id}`,
    count: 1,
    raw: { brief: { id: { toString: () => id } }, shortName: `pack_${id}`, title: `Pack ${id}`, count: 1 } as unknown as TelegramStickerPack['raw'],
    downloadIcon: async () => null,
  };
}

describe('telegram sticker client caching & retry', () => {
  beforeEach(() => {
    clients.clear();
    signedInAsMock.mockReset();
    clearTelegramStickerCache('acct-1');
    clearTelegramStickerCache('acct-2');
  });

  afterEach(() => {
    clearTelegramStickerCache('acct-1');
    clearTelegramStickerCache('acct-2');
  });

  it('deduplicates concurrent ensureSignedIn checks, returns null when signed out, and propagates transient errors', async () => {
    const fakeSet = {
      type: 'sticker',
      isArchived: false,
      brief: { id: { toString: () => '100' } },
      shortName: 'cats',
      title: 'Cats',
      count: 2,
      thumbnails: [],
    };
    const client = {
      getInstalledStickers: vi.fn(async () => [fakeSet]),
      call: vi.fn(async () => ({ _: 'messages.favedStickers', stickers: [] })),
    } as unknown as TelegramClient;
    clients.set('acct-1', client);

    // Concurrent packs + faved requests share a single signedInAs call.
    signedInAsMock.mockImplementationOnce(async () => ({ id: 42, displayName: 'Alice' }));
    const [packs, faved] = await Promise.all([
      listTelegramStickerPacks('acct-1'),
      listTelegramFavedStickers('acct-1'),
    ]);
    expect(signedInAsMock).toHaveBeenCalledTimes(1);
    expect(packs).toHaveLength(1);
    expect(faved).toEqual([]);
    expect(cachedTelegramStickerPacks('acct-1')).toHaveLength(1);
    expect(cachedTelegramFavedStickers('acct-1')).toEqual([]);

    // Revoked session (signedInAs -> null) returns null without throwing.
    clearTelegramStickerCache('acct-1');
    signedInAsMock.mockResolvedValueOnce(null);
    await expect(listTelegramStickerPacks('acct-1')).resolves.toBeNull();

    // Transient network error propagates and clears signInChecks so a retry succeeds.
    signedInAsMock.mockRejectedValueOnce(new Error('network timeout'));
    await expect(listTelegramStickerPacks('acct-1')).rejects.toThrow('network timeout');

    signedInAsMock.mockResolvedValueOnce({ id: 42, displayName: 'Alice' });
    await expect(listTelegramStickerPacks('acct-1')).resolves.toHaveLength(1);
  });

  it('does not write stale packs to cache if the Telegram client changes mid-flight', async () => {
    let resolveSets!: (val: unknown[]) => void;
    let markCalled!: () => void;
    const called = new Promise<void>((r) => { markCalled = r; });
    const clientA = {
      getInstalledStickers: vi.fn(() => {
        markCalled();
        return new Promise<unknown[]>((r) => { resolveSets = r; });
      }),
    } as unknown as TelegramClient;
    clients.set('acct-1', clientA);
    signedInAsMock.mockResolvedValueOnce({ id: 42, displayName: 'Alice' });

    const pending = listTelegramStickerPacks('acct-1');
    await called;
    // Account signs out / switches client before getInstalledStickers resolves.
    clients.delete('acct-1');
    clearTelegramStickerCache('acct-1');
    resolveSets([]);

    await pending;
    expect(cachedTelegramStickerPacks('acct-1')).toBeNull();
  });

  it('deduplicates pack loads, rejects when disconnected, evicts failures, and guards refresh identity', async () => {
    const pack = makeFakePack('100');

    // Disconnected account rejects.
    await expect(loadTelegramStickerPack('acct-1', pack)).rejects.toThrow('Telegram is not connected.');

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (val: { stickers: Array<{ sticker: ReturnType<typeof makeFakeSticker>; alt: string; emoji: string }> }) => void;
    const getStickerSet = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectFirst = rej; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveSecond = res; }));
    const client = { getStickerSet } as unknown as TelegramClient;
    clients.set('acct-1', client);

    // Concurrent calls share the same in-flight promise.
    const p1a = loadTelegramStickerPack('acct-1', pack);
    const p1b = loadTelegramStickerPack('acct-1', pack);
    expect(p1a).toBe(p1b);
    expect(getStickerSet).toHaveBeenCalledTimes(1);

    // Start a forced refresh before the first promise rejects.
    const p2 = loadTelegramStickerPack('acct-1', pack, true);
    expect(getStickerSet).toHaveBeenCalledTimes(2);

    // Reject the stale first promise: it must NOT evict p2 from packItemsCache.
    rejectFirst(new Error('stale failure'));
    await expect(p1a).rejects.toThrow('stale failure');

    // Subsequent call without refresh still hits p2 (proving p2 was not evicted).
    expect(loadTelegramStickerPack('acct-1', pack)).toBe(p2);

    resolveSecond({ stickers: [{ sticker: makeFakeSticker(7, 'u-7'), alt: '🔥', emoji: '🔥' }] });
    const items = await p2;
    expect(items).toHaveLength(1);
    expect(items[0].docId).toBe('7');
    expect(items[0].packId).toBe('100');
  });

  it('evicts failed pack loads when no newer load replaced them and isolates clearTelegramStickerCache per account', async () => {
    const pack = makeFakePack('200');
    const getStickerSet1 = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce({ stickers: [{ sticker: makeFakeSticker(8, 'u-8'), alt: '🎉', emoji: '🎉' }] });
    const getStickerSet2 = vi
      .fn()
      .mockResolvedValue({ stickers: [{ sticker: makeFakeSticker(9, 'u-9'), alt: '😎', emoji: '😎' }] });

    clients.set('acct-1', { getStickerSet: getStickerSet1 } as unknown as TelegramClient);
    clients.set('acct-2', { getStickerSet: getStickerSet2 } as unknown as TelegramClient);

    // Failure evicts cache so a retry re-fetches.
    await expect(loadTelegramStickerPack('acct-1', pack)).rejects.toThrow('temporary error');
    const retried = await loadTelegramStickerPack('acct-1', pack);
    expect(retried[0].docId).toBe('8');
    expect(getStickerSet1).toHaveBeenCalledTimes(2);

    // Populate acct-2, then clear acct-1 only: acct-2 remains cached.
    await loadTelegramStickerPack('acct-2', pack);
    clearTelegramStickerCache('acct-1');
    await loadTelegramStickerPack('acct-2', pack);
    expect(getStickerSet2).toHaveBeenCalledTimes(1);
  });
});
