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
});
