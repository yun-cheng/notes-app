import { describe, expect, it, vi } from 'vitest';
import { PhotoVisionStore, type VisionAnalyzeResult, type VisionApi, type VisionRow } from './vision';

function makeStore(opts: { encrypted?: Set<string>; enabled?: boolean; rows?: VisionRow[]; failReason?: 'limited' | 'unavailable' } = {}) {
  const meta = new Map<string, unknown>();
  const encrypted = opts.encrypted ?? new Set<string>();
  const analyzed: string[] = [];
  const api: VisionApi = {
    list: vi.fn(async (since = 0) => ({ items: (opts.rows ?? []).filter((r) => r.updated_at >= since), count: (opts.rows ?? []).length })),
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

  it('asks only for what changed, and for everything when that doesn’t add up', async () => {
    const row = (id: string, at: number): VisionRow => ({ photo_id: id, vault_id: 'v', summary: id, labels: [], ocr: '', updated_at: at });
    const rows = [row('p1', 1), row('p2', 2)];
    const { store, api } = makeStore({ rows });
    await store.load(true);
    rows.push(row('p3', 3));
    await store.load(true);
    expect(vi.mocked(api.list).mock.calls.map((c) => c[0])).toEqual([0, 2]);
    expect(store.getState().size).toBe(3);
    // One deleted elsewhere.
    rows.shift();
    await store.load(true);
    expect(vi.mocked(api.list).mock.calls.map((c) => c[0])).toEqual([0, 2, 3, undefined]);
    expect([...store.getState().keys()]).toEqual(['p2', 'p3']);
  });

  it('keeps the server’s version with what it has, and asks again for a space no longer private here', async () => {
    const row = (id: string, vault: string): VisionRow => ({ photo_id: id, vault_id: vault, summary: id, labels: [], ocr: '', updated_at: 1 });
    const { store, api, meta } = makeStore();
    const rows = [row('p1', 'v'), row('p2', 'own-pin')];
    vi.mocked(api.list).mockImplementation(async (_since, version) => (version === 'a' ? { version } : { items: rows, count: 2, version: 'a' }));
    store.setPrivate(['own-pin']);
    await store.load(true);
    expect([...store.getState().keys()]).toEqual(['p1']);
    expect(meta.get('photoVisionVersion')).toBe('a');
    let shown = 0;
    store.subscribe(() => shown++);
    await store.load(true);
    store.setPrivate(['own-pin']);
    expect(shown).toBe(0);
    store.setPrivate([]);
    await store.load(true);
    expect([...store.getState().keys()]).toEqual(['p1', 'p2']);
  });

  it('shows and keeps a scan of many photos together, and all of it by the end', async () => {
    const { store, meta } = makeStore();
    let shown = 0;
    let was = store.getState();
    store.subscribe(() => {
      if (store.getState() !== was) shown++;
      was = store.getState();
    });
    const items = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, displayId: `p${i}`, vaultId: 'v-open' }));
    await store.scanMissing(items, async () => new Blob(['img']));
    expect(shown).toBe(1);
    expect(store.getState().size).toBe(30);
    expect(meta.get('photoVision')).toHaveLength(30);
  });

  it('filters private rows during loadCached(), blocks TOCTOU analyze() uploads when a space turns private, and stops scanMissing() when disabled', async () => {
    const meta = new Map<string, unknown>([
      [
        'photoVision',
        [
          { photo_id: 'p-pub', vault_id: 'v-open', summary: 'cat', labels: ['cat'], ocr: '', updated_at: 1 },
          { photo_id: 'p-priv', vault_id: 'v-priv', summary: 'secret', labels: ['secret'], ocr: 'pin', updated_at: 2 },
        ],
      ],
    ]);
    let enabled = true;
    let releasePrepare!: (b: Blob) => void;
    const analyzeSpy = vi.fn(async (photoId: string, vaultId: string) => ({
      ok: true as const,
      row: { photo_id: photoId, vault_id: vaultId, summary: 'x', labels: [], ocr: '', updated_at: 10 },
    }));
    const store = new PhotoVisionStore(
      { list: async () => ({ items: [], count: 0, version: 'v1' }), analyze: analyzeSpy, embed: async () => null, remove: async () => undefined },
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      () => false,
      () => enabled,
      () => 1000,
      () => new Promise<Blob>((r) => (releasePrepare = r)),
    );
    // Startup order: setPrivate() runs BEFORE loadCached().
    store.setPrivate(['v-priv']);
    await store.loadCached();
    expect(store.getState().has('p-pub')).toBe(true);
    expect(store.getState().has('p-priv')).toBe(false);
    expect(JSON.stringify(meta.get('photoVision'))).not.toContain('p-priv');

    // TOCTOU: space becomes private while prepare() is awaiting -> must NOT upload to api.analyze.
    const pending = store.analyze('p-race', 'v-open', new Blob(['img']));
    store.setPrivate(['v-priv', 'v-open']);
    releasePrepare(new Blob(['small']));
    const res = await pending;
    expect(res).toMatchObject({ ok: false, reason: 'encrypted' });
    expect(analyzeSpy).not.toHaveBeenCalled();

    // Disabling photo search stops scanMissing() before fetching.
    enabled = false;
    const fetchSpy = vi.fn(async () => new Blob(['img']));
    await store.scanMissing([{ id: 'p-9', displayId: 'p-9', vaultId: 'v-other' }], fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
