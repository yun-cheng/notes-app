import { describe, expect, it, vi } from 'vitest';
import { SyncHttpError } from '../sync/engine';
import { PhotoPlaces, type PlaceRow, type PlaceSeal } from './places';

function setup(server: PlaceRow[] = [], { offline = false } = {}) {
  const meta = new Map<string, unknown>();
  const sent: string[] = [];
  let down = offline;
  let diaryEncrypted = true;
  const listeners = new Set<() => void>();
  const sealer: PlaceSeal = {
    isEncrypted: (v) => diaryEncrypted && v === 'diary',
    seal: async (_v, id, text) => `e1:${id}:${btoa(text)}`,
    open: async (_v, id, data) => (data.startsWith(`e1:${id}:`) ? atob(data.slice(`e1:${id}:`.length)) : null),
    subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
  };
  const places = new PhotoPlaces(
    {
      list: async () => {
        if (down) throw new Error('offline');
        return { places: server };
      },
      put: async (id, vault, data) => {
        if (down) throw new Error('offline');
        sent.push(id);
        server = [...server.filter((r) => r.photo_id !== id), { photo_id: id, vault_id: vault, data, mine: true }];
      },
      remove: async (id) => {
        if (down) throw new Error('offline');
        server = server.filter((r) => r.photo_id !== id);
      },
    },
    { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
    sealer,
  );
  return {
    places,
    sent,
    meta,
    online: () => (down = false),
    decryptDiary: () => {
      diaryEncrypted = false;
      listeners.forEach((l) => l());
    },
    server: () => server,
  };
}

describe('where photos were taken, kept apart', () => {
  it('shows its own and those others share, sealing one in an encrypted space', async () => {
    const t = setup([{ photo_id: 'theirs', vault_id: 'family', data: '{"lat":1,"lng":2}', mine: false }]);
    await t.places.load(true);
    await t.places.put('p1', 'diary', { lat: 35, lng: 135 });
    expect(t.server().find((r) => r.photo_id === 'p1')?.data.startsWith('e1:')).toBe(true);
    expect([...t.places.getState()].map(([id, k]) => [id, k.mine, k.place.lat])).toEqual([
      ['theirs', false, 1],
      ['p1', true, 35],
    ]);
  });

  it('keeps one added offline and sends it once back', async () => {
    const t = setup([], { offline: true });
    await t.places.load(true);
    await t.places.put('p1', 'home', { lat: 51, lng: 0 });
    expect(t.places.getState().get('p1')?.place.lat).toBe(51);
    expect(t.sent).toEqual([]);
    t.online();
    await t.places.load(true);
    expect(t.sent).toEqual(['p1']);
  });

  it('puts back what was taken out of its own photo’s file, and moves it with a copy', async () => {
    const t = setup();
    await t.places.load(true);
    await t.places.put('p1', 'diary', { lat: 35, lng: 135, patches: { 'p1-original': [[1, new Uint8Array([9, 9])]] } });
    const back = await t.places.restore('p1-original', new Blob([new Uint8Array([1, 0, 0, 4])]));
    expect([...new Uint8Array(await back.arrayBuffer())]).toEqual([1, 9, 9, 4]);
    await t.places.moved([{ id: 'p1', by: 'p2' }], 'home');
    expect(t.places.getState().has('p1')).toBe(false);
    expect(Object.keys(t.places.getState().get('p2')!.place.patches!)).toEqual(['p2-original']);
    expect(t.server().find((r) => r.photo_id === 'p2')?.data.startsWith('{')).toBe(true);
  });

  it('stores them readable as a space’s encryption goes off, withholding plaintext from server until encryption clears', async () => {
    const t = setup();
    await t.places.load(true);
    await t.places.put('p1', 'diary', { lat: 35, lng: 135, patches: { 'p1-motion': [[1, new Uint8Array([9])]] } });
    // While the space is still encrypted on the server, plaintext p2 stays pending locally and is NOT sent over HTTP.
    await t.places.moved([{ id: 'p1', by: 'p2' }], 'diary', {}, false);
    expect(t.server().find((r) => r.photo_id === 'p2')).toBeUndefined();
    expect(Object.keys(t.places.getState().get('p2')!.place.patches!)).toEqual(['p2-motion']);
    // Once vault encryption clears, pending readable places flush automatically.
    t.decryptDiary();
    await vi.waitFor(() => expect(t.server().find((r) => r.photo_id === 'p2')?.data.startsWith('{')).toBe(true));
  });

  it('preserves queued offline places across cold-start put() and drops permanent 4xx errors without deadlocking flush()', async () => {
    const meta = new Map<string, unknown>([
      ['photoPlacesPending', [['p-old', { vaultId: 'home', data: '{"lat":10,"lng":20}' }]]],
    ]);
    const sent: string[] = [];
    const places = new PhotoPlaces(
      {
        list: async () => ({ places: [] }),
        put: async (id) => {
          if (id === 'p-old') throw new SyncHttpError(403, 'Not yours');
          sent.push(id);
        },
        remove: async () => undefined,
      },
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      { isEncrypted: () => false, seal: async () => null, open: async () => null, subscribe: () => () => undefined },
    );
    // Calling put() BEFORE load() must hydrate `p-old` instead of wiping it, and 403 on `p-old` must not block `p-new`.
    await places.put('p-new', 'home', { lat: 30, lng: 40 });
    await vi.waitFor(() => expect(sent).toEqual(['p-new']));
    expect(meta.get('photoPlacesPending')).toEqual([]);
  });

  it('persists newly stripped PlacePatches in moved() even when no prior lat/lng record existed', async () => {
    const t = setup();
    await t.places.load(true);
    await t.places.moved([{ id: 'v1', by: 'v2' }], 'diary', { v2: [[4, new Uint8Array([1, 2])]] }, true);
    expect(t.places.getState().get('v2')?.place.patches?.v2).toBeDefined();
  });

  it('discards an in-flight decode if an encrypted vault locks before open() resolves', async () => {
    const meta = new Map<string, unknown>();
    const listeners = new Set<() => void>();
    let releaseOpen!: (value: string | null) => void;
    let locked = false;
    const sealer: PlaceSeal = {
      isEncrypted: (v) => v === 'diary',
      seal: async (_v, id, text) => `e1:${id}:${btoa(text)}`,
      open: (_v, _id, _data) => {
        if (locked) return Promise.resolve(null);
        return new Promise((resolve) => {
          releaseOpen = resolve;
        });
      },
      subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
    };
    const places = new PhotoPlaces(
      {
        list: async () => ({ places: [{ photo_id: 'p1', vault_id: 'diary', data: 'e1:p1:secret', mine: true }] }),
        put: async () => undefined,
        remove: async () => undefined,
      },
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      sealer,
    );
    const loading = places.load(true);
    // Wait a tick for sealer.open to be invoked.
    await new Promise((r) => setTimeout(r, 5));
    // Vault locks while decryption is in flight.
    locked = true;
    listeners.forEach((l) => l());
    releaseOpen('{"lat":35,"lng":135}');
    await loading;
    // The stale decrypted result must NOT repopulate in-memory known places after lock.
    expect(places.getState().has('p1')).toBe(false);
  });

  it('defers encryption-handoff 403 and unsynced-space 404 without dropping places, while dropping permanent 400/403', async () => {
    const meta = new Map<string, unknown>();
    let serverReady = false;
    const saved: string[] = [];
    const places = new PhotoPlaces(
      {
        list: async () => ({ places: [] }),
        put: async (id, vault) => {
          if (id === 'p-bad') throw new SyncHttpError(400, 'Bad request');
          if (id === 'p-decrypt' && !serverReady) throw new SyncHttpError(403, 'Encrypted spaces only accept sealed photo places');
          if (id === 'p-newspace' && !serverReady) throw new SyncHttpError(404, 'Space not found');
          saved.push(`${vault}:${id}`);
        },
        remove: async () => undefined,
      },
      { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) },
      {
        isEncrypted: () => false,
        seal: async () => null,
        open: async () => null,
        subscribe: () => () => undefined,
      },
    );

    await places.put('p-bad', 'home', { lat: 1, lng: 2 }, false);
    await places.put('p-decrypt', 'diary', { lat: 35, lng: 139 }, false);
    await places.put('p-newspace', 'fresh', { lat: 37, lng: -122 }, false);
    await places.put('p-ok', 'home', { lat: 40, lng: -74 }, false);

    // Wait for initial flush pass: p-ok succeeds, p-bad is permanently dropped, p-decrypt & p-newspace stay queued!
    await vi.waitFor(() => expect(saved).toEqual(['home:p-ok']));
    expect(places.getState().has('p-bad')).toBe(false);
    expect(places.getState().has('p-decrypt')).toBe(true);
    expect(places.getState().has('p-newspace')).toBe(true);

    // Once the server finishes syncing the vault change/creation, the next load flushes both deferred places.
    serverReady = true;
    await places.load(true);
    expect(saved).toEqual(['home:p-ok', 'diary:p-decrypt', 'fresh:p-newspace']);
  });
});
