import { describe, expect, it } from 'vitest';
import { boundsOf, hasPlace, inBounds, mapPoints } from './mapPoints';
import { doc, note, p, text } from './testFixtures';
import type { JSONNode } from './types';

const shot = (id: string, lat: number, lng: number, taken?: string): JSONNode => ({ type: 'photo', attrs: { id, place: { lat, lng }, ...(taken ? { taken } : {}) } });
const at = (day: string) => new Date(`${day}T12:00:00`).getTime();

describe('the Map’s points', () => {
  it('takes entries written somewhere and photos that say where they were taken, newest first', () => {
    const kyoto = note('kyoto', '', { createdAt: at('2026-11-27'), location: { lat: 34.97, lng: 135.77 }, content: doc(shot('torii', 34.9671, 135.7727, '2026-11-26T07:12:00+09:00'), { type: 'photo', attrs: { id: 'nowhere' } }) });
    const home = note('home', '', { createdAt: at('2026-12-01'), content: doc(p(text('no place'))) });
    const copy = note('copy', '', { createdAt: at('2026-11-20'), content: doc(shot('torii', 34.9671, 135.7727)) });
    const points = mapPoints([home, copy, kyoto]);
    expect(points.map((pt) => [pt.kind, pt.id, pt.card.id, pt.day])).toEqual([
      ['entry', 'kyoto', 'kyoto', '2026-11-27'],
      ['photo', 'torii', 'kyoto', '2026-11-26'],
    ]);
    expect(mapPoints([kyoto], 'entries').map((pt) => pt.id)).toEqual(['kyoto']);
    expect(mapPoints([kyoto], 'photos').map((pt) => pt.id)).toEqual(['torii']);
    // Filtering by date range checks each entry by its day written and each photo by its day taken.
    expect(mapPoints([kyoto], undefined, undefined, ['2026-11-26', '2026-11-26']).map((pt) => [pt.kind, pt.id])).toEqual([['photo', 'torii']]);
    expect(mapPoints([kyoto], undefined, undefined, ['2026-11-27', '2026-11-27']).map((pt) => [pt.kind, pt.id])).toEqual([['entry', 'kyoto']]);
    expect(hasPlace(kyoto, undefined, ['2026-11-26', '2026-11-26'])).toBe(true);
    expect(hasPlace(kyoto, undefined, ['2026-11-25', '2026-11-25'])).toBe(false);
    expect(hasPlace(kyoto, undefined, undefined, 'photos', [135, 34, 136, 36])).toBe(true);
    expect(hasPlace(kyoto, undefined, undefined, 'photos', [-1, 51, 1, 52])).toBe(false);
    expect(hasPlace(copy, undefined, undefined, 'entries', [135, 34, 136, 36])).toBe(false);
    expect(hasPlace(copy, undefined, undefined, 'photos', [135, 34, 136, 36])).toBe(true);
    expect(hasPlace(home)).toBe(false);
    expect(hasPlace(copy)).toBe(true);
  });

  it('leaves out a place that isn’t one', () => {
    const bad = note('bad', '', { location: { lat: 0, lng: 0 }, content: doc(shot('x', 91, 10)) });
    expect(mapPoints([bad])).toEqual([]);
  });

  it('tells what’s in view, across the date line too', () => {
    expect(inBounds({ lat: 35, lng: 135 }, [130, 30, 140, 40])).toBe(true);
    expect(inBounds({ lat: 45, lng: 135 }, [130, 30, 140, 40])).toBe(false);
    expect(inBounds({ lat: -17, lng: -179 }, [170, -20, 190, -10])).toBe(true);
    expect(inBounds({ lat: 0, lng: 10 }, [-400, -80, 400, 80])).toBe(true);
  });

  it('finds the edges around every point', () => {
    expect(boundsOf([{ lat: 35, lng: 135 }, { lat: 51, lng: -1 }])).toEqual([-1, 35, 135, 51]);
    expect(boundsOf([])).toBeNull();
  });

  it('excludes view-once and space-auto-deleted cards from map points', () => {
    const vo = note('vo', '', { createdAt: 1_000, viewOnce: true, location: { lat: 35, lng: 135 } });
    const autoDel = { ...note('auto', '', { createdAt: 1_000, location: { lat: 35, lng: 135 } }), vaultId: 'v-auto' };
    const alive = { ...note('ok', '', { createdAt: 100_000, location: { lat: 35, lng: 135 } }), vaultId: 'v-auto' };
    const vaultChats = new Map([['v-auto', { autoDeleteSeconds: 60 }]]);
    expect(mapPoints([vo, autoDel, alive], undefined, undefined, undefined, 110_000, vaultChats).map((p) => p.id)).toEqual(['ok']);
  });
});
