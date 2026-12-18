import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONNode, NoteCard } from '../domain/types';
import { VaultClosed } from '../photos/service';
import { archiveFeedImagesToDrive, runBounded, safeFeedImageUrls } from './feedMediaArchive';

const fetchWebPictureMock = vi.fn();
vi.mock('../sync/http', () => ({
  fetchWebPicture: (...args: unknown[]) => fetchWebPictureMock(...args),
}));

function makeCard(id: string, images?: string[], vaultId = 'v1'): NoteCard {
  return {
    id,
    type: 'note',
    vaultId,
    title: 'Feed post',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Caption' }] }] },
    tags: [],
    createdAt: 1000,
    updatedAt: 1000,
    deleted: false,
    seq: 1,
    feed: {
      platform: 'instagram',
      externalId: `ig:${id}`,
      ...(images ? { images } : {}),
    },
  };
}

describe('feedMediaArchive', () => {
  beforeEach(() => {
    fetchWebPictureMock.mockReset();
    fetchWebPictureMock.mockResolvedValue(new Blob(['img'], { type: 'image/png' }));
  });

  it('deduplicates and filters safe https:// URLs while honoring skip sets', () => {
    const c = makeCard('u1', [
      'https://cdn.test/a.jpg',
      'http://insecure.test/b.jpg',
      'javascript:alert(1)',
      'https://cdn.test/a.jpg',
      'https://cdn.test/c.jpg',
    ]);
    expect(safeFeedImageUrls(c)).toEqual(['https://cdn.test/a.jpg', 'https://cdn.test/c.jpg']);
    expect(safeFeedImageUrls(c, new Set(['https://cdn.test/a.jpg']))).toEqual(['https://cdn.test/c.jpg']);
  });

  it('coalesces concurrent calls for the same card so blobs are never duplicated', async () => {
    let releaseFetch!: () => void;
    fetchWebPictureMock.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          releaseFetch = () => resolve(new Blob(['img'], { type: 'image/png' }));
        }),
    );

    let stored = makeCard('c-dup', ['https://cdn.test/1.jpg']);
    const addBlock = vi.fn(async (): Promise<{ node: JSONNode }> => ({
      node: { type: 'photo', attrs: { id: 'p-1' } },
    }));
    const forget = vi.fn(async (_id: string) => undefined);
    const upload = vi.fn(async () => undefined);
    const patchWith = vi.fn(async (_id: string, build: (card: NoteCard) => Partial<NoteCard> | null) => {
      const patch = build(stored);
      if (!patch) return undefined;
      stored = { ...stored, ...patch };
      return stored;
    });
    const rewrite = vi.fn();

    const services = { photos: { addBlock, forget, upload }, repo: { patchWith, rewrite } } as unknown as Parameters<
      typeof archiveFeedImagesToDrive
    >[1];

    const p1 = archiveFeedImagesToDrive(stored, services);
    const p2 = archiveFeedImagesToDrive(stored, services);
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toMatchObject({ saved: 1, failed: 0, deleted: false, vaultChanged: false });
    expect(r2).toBe(r1);
    expect(fetchWebPictureMock).toHaveBeenCalledTimes(1);
    expect(addBlock).toHaveBeenCalledTimes(1);
    expect(patchWith).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();
    expect(stored.feed?.images).toBeUndefined();
    expect(stored.content.content?.[0]).toEqual({ type: 'photo', attrs: { id: 'p-1' } });
  });

  it('uses repo.rewrite in auto mode so background archiving never pollutes Undo, and aborts + cleans up all blob IDs on cross-vault move', async () => {
    const initial = makeCard('c-vault', ['https://cdn.test/1.jpg'], 'v-dest');
    // Simulate card having been undone/moved back to v-orig before download finishes.
    const movedBack = makeCard('c-vault', ['https://cdn.test/1.jpg'], 'v-orig');
    const addBlock = vi.fn(async (): Promise<{ node: JSONNode }> => ({
      node: {
        type: 'photo',
        attrs: { id: 'p-display', original: { id: 'p-orig' }, motion: { id: 'p-motion' } },
      },
    }));
    const forget = vi.fn(async (_id: string) => undefined);
    const upload = vi.fn(async () => undefined);
    const patchWith = vi.fn();
    const rewrite = vi.fn(async (_id: string, build: (card: NoteCard) => Partial<NoteCard> | null) => {
      const patch = build(movedBack);
      return patch ? { ...movedBack, ...patch } : movedBack;
    });

    const services = { photos: { addBlock, forget, upload }, repo: { patchWith, rewrite } } as unknown as Parameters<
      typeof archiveFeedImagesToDrive
    >[1];

    const res = await archiveFeedImagesToDrive(initial, services, { targetVaultId: 'v-dest', auto: true });
    expect(res).toMatchObject({ saved: 0, deleted: false, vaultChanged: true });
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(patchWith).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(forget.mock.calls.map((c) => c[0]).sort()).toEqual(['p-display', 'p-motion', 'p-orig']);
  });

  it('treats VaultClosed as a fatal break instead of retrying remaining URLs', async () => {
    const c = makeCard('c-locked', ['https://cdn.test/1.jpg', 'https://cdn.test/2.jpg']);
    const addBlock = vi.fn(async () => {
      throw new VaultClosed('Open the space first.');
    });
    const forget = vi.fn(async (_id: string) => undefined);
    const upload = vi.fn(async () => undefined);
    const patchWith = vi.fn();
    const rewrite = vi.fn();

    const services = { photos: { addBlock, forget, upload }, repo: { patchWith, rewrite } } as unknown as Parameters<
      typeof archiveFeedImagesToDrive
    >[1];

    const res = await archiveFeedImagesToDrive(c, services);
    expect(res).toMatchObject({ saved: 0, failed: 0, fatalMsg: 'Open the space first.' });
    expect(fetchWebPictureMock).toHaveBeenCalledTimes(1);
    expect(addBlock).toHaveBeenCalledTimes(1);
  });

  it('chains archival when targetVaultId changes mid-flight (Pin -> Move) and isolates across separate repo instances (account switch)', async () => {
    let releaseFirst!: () => void;
    fetchWebPictureMock
      .mockImplementationOnce(
        () =>
          new Promise<Blob>((resolve) => {
            releaseFirst = () => resolve(new Blob(['img1'], { type: 'image/png' }));
          }),
      )
      .mockResolvedValue(new Blob(['img2'], { type: 'image/png' }));

    let stored = makeCard('c-move', ['https://cdn.test/1.jpg'], 'v-dest');
    const addedVaults: string[] = [];
    const forget = vi.fn(async (_id: string) => undefined);
    const upload = vi.fn(async () => undefined);
    const addBlock = vi.fn(async (_kind: string, _blob: Blob, vaultId: string): Promise<{ node: JSONNode }> => {
      addedVaults.push(vaultId);
      return { node: { type: 'photo', attrs: { id: `p-${vaultId}` } } };
    });
    const rewrite = vi.fn(async (_id: string, build: (card: NoteCard) => Partial<NoteCard> | null) => {
      const patch = build(stored);
      if (!patch) return stored;
      stored = { ...stored, ...patch };
      return stored;
    });
    const services = { photos: { addBlock, forget, upload }, repo: { patchWith: vi.fn(), rewrite } } as unknown as Parameters<
      typeof archiveFeedImagesToDrive
    >[1];

    // Pin started for v-orig, then card moved to v-dest before download finished.
    const pPin = archiveFeedImagesToDrive(makeCard('c-move', ['https://cdn.test/1.jpg'], 'v-orig'), services, {
      targetVaultId: 'v-orig',
      auto: true,
    });
    const pMove = archiveFeedImagesToDrive(stored, services, { targetVaultId: 'v-dest', auto: true });

    // Separate repo instance (different account sharing same card id) runs independently without waiting on pPin.
    let otherStored = makeCard('c-move', ['https://cdn.test/1.jpg'], 'v-other');
    const otherServices = {
      photos: {
        addBlock: vi.fn(async () => ({ node: { type: 'photo', attrs: { id: 'p-other' } } })),
        forget: vi.fn(async (_id: string) => undefined),
        upload: vi.fn(async () => undefined),
      },
      repo: {
        patchWith: vi.fn(),
        rewrite: vi.fn(async (_id: string, build: (card: NoteCard) => Partial<NoteCard> | null) => {
          const patch = build(otherStored);
          if (!patch) return otherStored;
          otherStored = { ...otherStored, ...patch };
          return otherStored;
        }),
      },
    } as unknown as Parameters<typeof archiveFeedImagesToDrive>[1];
    const otherRes = await archiveFeedImagesToDrive(otherStored, otherServices, { auto: true });
    expect(otherRes.saved).toBe(1);

    releaseFirst();
    const [resPin, resMove] = await Promise.all([pPin, pMove]);
    expect(resPin).toMatchObject({ saved: 0, vaultChanged: true });
    expect(resMove).toMatchObject({ saved: 1, vaultChanged: false });
    expect(addedVaults).toEqual(['v-orig', 'v-dest']);
    expect(forget).toHaveBeenCalledWith('p-v-orig');
    expect(stored.content.content?.[0]).toEqual({ type: 'photo', attrs: { id: 'p-v-dest' } });
  });

  it('bounds concurrent batch archival with runBounded', async () => {
    let active = 0;
    let peak = 0;
    await runBounded(
      [1, 2, 3, 4, 5],
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      },
      2,
    );
    expect(peak).toBeLessThanOrEqual(2);
  });
});
