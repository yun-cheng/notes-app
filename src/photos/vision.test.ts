import { describe, expect, it, vi } from 'vitest';
import { PhotoVisionStore, type VisionAnalyzeResult, type VisionApi, type VisionRow } from './vision';

function makeStore(opts: { encrypted?: Set<string>; enabled?: boolean; rows?: VisionRow[]; failReason?: 'limited' | 'unavailable' } = {}) {
  const meta = new Map<string, unknown>();
  const encrypted = opts.encrypted ?? new Set<string>();
  const analyzed: string[] = [];
  const api: VisionApi = {
    list: vi.fn(async () => opts.rows ?? []),
    analyze: vi.fn(async (photoId: string, vaultId: string): Promise<VisionAnalyzeResult> => {
      analyzed.push(photoId);
      if (opts.failReason) return { ok: false, reason: opts.failReason };
      return {
        ok: true,
        row: { photo_id: photoId, vault_id: vaultId, summary: `Photo ${photoId}`, labels: ['scene'], ocr: '', updated_at: 100 },
      };
    }),
    embed: vi.fn(async () => null),
    remove: vi.fn(async () => undefined),
  };
  let now = 1_000_000;
  const store = new PhotoVisionStore(
    api,
    { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
    (vaultId) => encrypted.has(vaultId),
    () => opts.enabled ?? true,
    () => now,
    async (b) => b,
  );
  return { store, api, meta, analyzed, advance: (ms: number) => (now += ms) };
}

describe('PhotoVisionStore', () => {
  it('loads server rows, persists to local cache, and skips encrypted vaults', async () => {
    const { store, meta } = makeStore({
      encrypted: new Set(['v-secret']),
      rows: [
        { photo_id: 'p1', vault_id: 'v-open', summary: 'Sunset', labels: ['sunset'], ocr: '', updated_at: 1 },
        { photo_id: 'p2', vault_id: 'v-secret', summary: 'Should hide', labels: ['secret'], ocr: '', updated_at: 1 },
      ],
    });
    await store.load(true);
    expect(store.getState().get('p1')?.summary).toBe('Sunset');
    expect(store.getState().has('p2')).toBe(false);
    expect(meta.has('photoVision')).toBe(true);
  });

  it('refuses to analyze encrypted vault photos and purges rows when a vault is encrypted', async () => {
    const { store, analyzed } = makeStore({
      encrypted: new Set(['v-secret']),
      rows: [{ photo_id: 'p1', vault_id: 'v-open', summary: 'Beach', labels: ['beach'], ocr: '', updated_at: 1 }],
    });
    await store.load(true);
    const blocked = await store.analyze('p-enc', 'v-secret', new Blob(['x']));
    expect(blocked.ok).toBe(false);
    expect(analyzed).toEqual([]);

    store.purgeVault('v-open');
    expect(store.getState().has('p1')).toBe(false);
  });

  it('scans unindexed non-encrypted photos and stops cleanly on daily limit', async () => {
    const { store, analyzed } = makeStore({ failReason: 'limited' });
    const progress = await store.scanMissing(
      [
        { id: 'p1', displayId: 'p1', vaultId: 'v-open' },
        { id: 'p2', displayId: 'p2', vaultId: 'v-open' },
      ],
      async () => new Blob(['img']),
    );
    expect(analyzed).toEqual(['p1']);
    expect(progress.limited).toBe(true);
    expect(progress.running).toBe(false);
  });
});
