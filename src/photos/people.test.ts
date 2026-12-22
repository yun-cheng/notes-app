import { describe, expect, it, vi } from 'vitest';
import { encodeDescriptor } from '../domain/photoPeople';
import { PhotoPeopleStore } from './people';

const desc = (seed: number) => encodeDescriptor(Float32Array.from({ length: 128 }, (_, i) => (i % 4 === 0 ? seed : 0)));

describe('PhotoPeopleStore', () => {
  it('scans photos on-device, clusters matching faces, persists to meta, and skips already-scanned photos', async () => {
    const meta = new Map<string, unknown>();
    let seq = 0;
    const detect = vi.fn(async (blob: Blob) => {
      const text = await blob.text();
      if (text === 'empty') return [];
      return [{ box: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, descriptor: desc(text === 'sam1' || text === 'sam2' ? 0.2 : 0.9), avatar: `av-${text}` }];
    });
    const store = new PhotoPeopleStore(
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      detect,
      () => 1000,
      () => String(++seq),
    );

    const items = [
      { id: 'p1', displayId: 'sam1', vaultId: 'v-open' },
      { id: 'p2', displayId: 'sam2', vaultId: 'v-encrypted' },
      { id: 'p3', displayId: 'empty', vaultId: 'v-open' },
    ];
    const progress = await store.scanPhotos(items, async (id) => new Blob([id]));
    expect(progress.running).toBe(false);
    expect(progress.done).toBe(3);
    expect(store.getState().people).toHaveLength(1);
    expect(store.getState().faces).toHaveLength(2);
    expect(store.getState().scanned).toEqual(['p1', 'p2', 'p3']);

    // Rescanning the same items skips them cleanly.
    await store.scanPhotos(items, async (id) => new Blob([id]));
    expect(detect).toHaveBeenCalledTimes(3);

    // Renaming and clearing persist cleanly.
    const personId = store.getState().people[0].id;
    await store.rename(personId, 'Sam');
    expect(store.getState().people[0].name).toBe('Sam');
    await store.clearAll();
    expect(store.getState().people).toEqual([]);
    expect(store.getState().scanned).toEqual([]);
  });

  it('keeps an encrypted space’s faces and names sealed, in memory only while it’s open', async () => {
    const meta = new Map<string, unknown>();
    const listeners = new Set<() => void>();
    let open = true;
    const make = () =>
      new PhotoPeopleStore(
        { get: async (k) => structuredClone(meta.get(k)), set: async (k, v) => void meta.set(k, structuredClone(v)) },
        async (blob) => [{ box: { x: 0, y: 0, w: 1, h: 1 }, descriptor: desc((await blob.text()) === 'ava' ? 0.9 : 0.1), avatar: `face-of-${await blob.text()}` }],
        () => 1000,
        undefined,
        {
          isEncrypted: (v) => v === 'diary',
          isOpen: () => open,
          seal: async (_v, text) => (open ? btoa(text) : null),
          open: async (_v, data) => (open ? atob(data) : null),
          subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
        },
      );
    const lock = async (on: boolean) => {
      open = !on;
      listeners.forEach((l) => l());
      await new Promise((r) => setTimeout(r, 5));
    };
    const store = make();
    await store.scanPhotos([{ id: 'p1', displayId: 'sam', vaultId: 'home' }, { id: 'p2', displayId: 'ava', vaultId: 'diary' }], async (id) => new Blob([id]));
    await store.rename(store.getState().faces.find((f) => f.photoId === 'p2')!.personId, 'Ava');
    const readable = JSON.stringify([...meta.values()]);
    expect(readable).toContain('face-of-sam');
    expect(readable).not.toContain('face-of-ava');
    expect(readable).not.toContain('Ava');
    await lock(true);
    expect(store.getState().faces.map((f) => f.photoId)).toEqual(['p1']);
    expect(store.getState().people).toHaveLength(1);
    // Saved while locked, what's sealed stays; opened again, in a new session too, it's back.
    await store.rename(store.getState().people[0].id, 'Sam');
    await lock(false);
    expect(store.getState().people.map((p) => p.name).sort()).toEqual(['Ava', 'Sam']);
    const next = make();
    await next.loadCached();
    expect(next.getState().people.map((p) => p.name).sort()).toEqual(['Ava', 'Sam']);
    expect([...next.getState().scanned].sort()).toEqual(['p1', 'p2']);
  });

  it('evicts in-memory faces and purges plaintext cache when an open space becomes encrypted and locked', async () => {
    const meta = new Map<string, unknown>();
    const listeners = new Set<() => void>();
    let encrypted = false;
    let open = false;
    const store = new PhotoPeopleStore(
      { get: async (k) => structuredClone(meta.get(k)), set: async (k, v) => void meta.set(k, structuredClone(v)) },
      async (blob) => [{ box: { x: 0, y: 0, w: 1, h: 1 }, descriptor: desc((await blob.text()) === 'ava' ? 0.9 : 0.1), avatar: `face-of-${await blob.text()}` }],
      () => 1000,
      undefined,
      {
        isEncrypted: (v) => encrypted && v === 'diary',
        isOpen: () => open,
        seal: async (_v, text) => (open ? btoa(text) : null),
        open: async (_v, data) => (open ? atob(data) : null),
        subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
      },
    );
    // Scan while diary is still open/unencrypted: faces sit in plaintext cache.
    await store.scanPhotos([{ id: 'p1', displayId: 'sam', vaultId: 'home' }, { id: 'p2', displayId: 'ava', vaultId: 'diary' }], async (id) => new Blob([id]));
    expect(store.getState().faces.map((f) => f.photoId).sort()).toEqual(['p1', 'p2']);
    expect(JSON.stringify([...meta.values()])).toContain('face-of-ava');

    // Now diary turns encrypted and locked (e.g. encrypted on another device): faces must vanish from memory AND plaintext cache.
    encrypted = true;
    open = false;
    listeners.forEach((l) => l());
    await vi.waitFor(() => expect(store.getState().faces.map((f) => f.photoId)).toEqual(['p1']));
    expect(store.getState().scanned).toEqual(['p1']);
    await vi.waitFor(() => expect(JSON.stringify([...meta.values()])).not.toContain('face-of-ava'));
  });

  it('isolates face clustering across encryption boundaries so encrypted person names never leak into plaintext CACHE', async () => {
    const meta = new Map<string, unknown>();
    const sameFace = { box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, descriptor: '1,0,0,0', avatar: 'data:image/jpeg;base64,same' };
    let seq = 0;
    const store = new PhotoPeopleStore(
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      async () => [sameFace],
      () => 1000,
      () => `id-${++seq}`,
      {
        isEncrypted: (v) => v === 'secret',
        isOpen: () => true,
        seal: async (_v, text) => btoa(text),
        open: async (_v, data) => atob(data),
        subscribe: () => () => undefined,
      },
    );
    await store.scanPhotos(
      [
        { id: 'p-open', displayId: 'p-open', vaultId: 'home' },
        { id: 'p-secret', displayId: 'p-secret', vaultId: 'secret' },
      ],
      async () => new Blob(['img']),
    );
    const faces = store.getState().faces;
    const openFace = faces.find((f) => f.photoId === 'p-open')!;
    const secretFace = faces.find((f) => f.photoId === 'p-secret')!;
    // Identical descriptor in open vs encrypted space MUST NOT share a personId.
    expect(openFace.personId).not.toBe(secretFace.personId);

    // Naming the encrypted person must NEVER appear in plaintext CACHE.
    await store.rename(secretFace.personId, 'Confidential Name');
    expect(JSON.stringify(meta.get('photoPeople'))).not.toContain('Confidential Name');

    // Cross-boundary merge must be rejected.
    await store.merge(secretFace.personId, openFace.personId);
    expect(JSON.stringify(meta.get('photoPeople'))).not.toContain('Confidential Name');
  });

  it('drains lock events that fire mid-loadCached and serializes clearAll after loadCached', async () => {
    let releaseSealed!: (v: unknown) => void;
    const sealedPromise = new Promise<unknown>((r) => {
      releaseSealed = r;
    });
    const secretBundle = btoa(
      JSON.stringify({
        scanned: ['p-secret'],
        faces: [{ id: 'f1', photoId: 'p-secret', vaultId: 'diary', personId: 'per1', box: { x: 0, y: 0, w: 1, h: 1 }, descriptor: '1,0', avatar: 'data:a' }],
        people: [{ id: 'per1', name: 'Secret Person', coverFaceId: 'f1', updatedAt: 100 }],
      }),
    );
    const meta = new Map<string, unknown>([['photoPeople', { scanned: [], faces: [], people: [] }]]);
    let open = true;
    const listeners = new Set<() => void>();
    const store = new PhotoPeopleStore(
      {
        get: async (k) => (k === 'photoPeople:sealed' ? sealedPromise : meta.get(k)),
        set: async (k, v) => void meta.set(k, v),
      },
      async () => [],
      () => 1000,
      () => 'x',
      {
        isEncrypted: (v) => v === 'diary',
        isOpen: () => open,
        seal: async (_v, text) => (open ? btoa(text) : null),
        open: async (_v, data) => (open ? atob(data) : null),
        subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
      },
    );

    const loading = store.loadCached();
    await new Promise((r) => setTimeout(r, 5));
    // Vault locks while `loadCached()` is still waiting on IDB.
    open = false;
    listeners.forEach((l) => l());
    releaseSealed({ diary: secretBundle });
    await loading;
    expect(store.getState().faces).toEqual([]);
    expect(store.getState().people).toEqual([]);

    // Re-open, then trigger clearAll cleanly.
    open = true;
    listeners.forEach((l) => l());
    await vi.waitFor(() => expect(store.getState().people).toHaveLength(1));
    await store.clearAll();
    expect(store.getState().people).toEqual([]);
    expect(meta.get('photoPeople:sealed')).toEqual({});
  });
});
