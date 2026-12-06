import { describe, expect, it } from 'vitest';
import { buildMemories, estimateHome } from './memories';
import { readGazetteer } from './placeNames';
import type { PhotoItem } from './photos';
import type { NoteCard } from './types';

const makeCard = (id: string, createdAt: number): NoteCard => ({
  id,
  type: 'note',
  title: '',
  content: { type: 'doc', content: [] },
  tags: [],
  vaultId: 'v1',
  createdAt,
  updatedAt: createdAt,
  deleted: false,
  seq: 0,
});

const item = (id: string, taken: string, favorite = false): PhotoItem => {
  const at = Date.parse(taken);
  return {
    id,
    day: taken.slice(0, 10),
    card: makeCard(`card-${id}`, at),
    facts: { taken, ...(favorite ? { favorite: true } : {}) },
  };
};

const GAZ = readGazetteer(['London\tGB\t51.5074\t-0.1278', 'Kyoto\tJP\t35.0116\t135.7681', 'Osaka\tJP\t34.6937\t135.5023'].join('\n'));

describe('buildMemories', () => {
  it('groups "On this day" memories from previous years, preferring favourited covers', () => {
    const photos = [
      item('p-now', '2026-12-06T10:00:00Z'),
      item('p-1y-a', '2025-12-06T09:00:00Z'),
      item('p-1y-b', '2025-12-06T15:00:00Z', true),
      item('p-3y', '2023-12-06T12:00:00Z'),
      item('p-other', '2025-11-01T12:00:00Z'),
    ];
    const mems = buildMemories(photos, new Map(), '2026-12-06', GAZ, 'en-US');
    expect(mems.map((m) => m.title)).toEqual(['1 year ago', '3 years ago']);
    expect(mems[0].items).toHaveLength(2);
    expect(mems[0].cover.id).toBe('p-1y-b');
    expect(mems[1].items).toHaveLength(1);
  });

  it('clusters away-from-home geolocated photos into named trips while ignoring home photos', () => {
    const places = new Map<string, { lat: number; lng: number }>();
    const photos: PhotoItem[] = [];
    // 6 home photos in London across different months
    for (let i = 0; i < 6; i++) {
      const p = item(`home-${i}`, `2026-0${i + 1}-10T12:00:00Z`);
      photos.push(p);
      places.set(p.id, { lat: 51.51 + i * 0.002, lng: -0.13 });
    }
    // 3 trip photos in Kyoto over 2 days
    const k1 = item('kyoto-1', '2026-04-02T10:00:00+09:00');
    const k2 = item('kyoto-2', '2026-04-02T16:00:00+09:00', true);
    const k3 = item('kyoto-3', '2026-04-03T11:00:00+09:00');
    photos.push(k1, k2, k3);
    places.set(k1.id, { lat: 35.012, lng: 135.768 });
    places.set(k2.id, { lat: 35.015, lng: 135.772 });
    places.set(k3.id, { lat: 35.008, lng: 135.765 });

    const home = estimateHome([...places.values()]);
    expect(home).not.toBeNull();
    expect(home!.lat).toBeCloseTo(51.515, 1);

    const mems = buildMemories(photos, places, '2026-12-06', GAZ, 'en-US');
    expect(mems).toHaveLength(1);
    expect(mems[0].kind).toBe('trip');
    expect(mems[0].title).toBe('Trip to Kyoto');
    expect(mems[0].cover.id).toBe('kyoto-2');
    expect(mems[0].items).toHaveLength(3);
  });
});
