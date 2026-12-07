import { describe, expect, it } from 'vitest';
import { PhotoPlaces, type PlaceRow, type PlaceSeal } from './places';

function setup(server: PlaceRow[] = [], { offline = false } = {}) {
  const meta = new Map<string, unknown>();
  const sent: string[] = [];
  let down = offline;
  const sealer: PlaceSeal = {
    isEncrypted: (v) => v === 'diary',
    seal: async (_v, id, text) => `e1:${id}:${btoa(text)}`,
    open: async (_v, id, data) => (data.startsWith(`e1:${id}:`) ? atob(data.slice(`e1:${id}:`.length)) : null),
    subscribe: () => () => undefined,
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
  return { places, sent, meta, online: () => (down = false), server: () => server };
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

  it('stores them readable as a space’s encryption goes off, a Live Photo clip’s too', async () => {
    const t = setup();
    await t.places.load(true);
    await t.places.put('p1', 'diary', { lat: 35, lng: 135, patches: { 'p1-motion': [[1, new Uint8Array([9])]] } });
    // The space is still encrypted while its photos are copied, and its key is gone after.
    await t.places.moved([{ id: 'p1', by: 'p2' }], 'diary', {}, false);
    expect(t.server().find((r) => r.photo_id === 'p2')?.data.startsWith('{')).toBe(true);
    expect(Object.keys(t.places.getState().get('p2')!.place.patches!)).toEqual(['p2-motion']);
  });
});
