import { describe, expect, it } from 'vitest';
import type { PhotoDay, PhotoItem } from './photos';
import type { NoteCard } from './types';
import { isVisuallySimilar, signatureFromRgba9x9, visualDistance, type PhotoSignature } from '../photos/photoHash';
import { findBurstCandidates, stackKeyOf, stackPhotoDays } from './photoStacks';

function card(id: string, createdAt: number): NoteCard {
  return {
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
  };
}

function shot(
  id: string,
  taken?: string,
  opts: { favorite?: boolean; video?: boolean; createdAt?: number } = {},
): PhotoItem {
  const ms = taken ? Date.parse(taken) : (opts.createdAt ?? Date.parse('2026-12-01T10:00:00Z'));
  return {
    id,
    day: '2026-12-01',
    card: card(`card-${id}`, ms),
    ...(opts.video ? { video: { id, name: `${id}.mp4`, mime: 'video/mp4', size: 1000 } } : {}),
    facts: {
      ...(taken ? { taken } : {}),
      ...(opts.favorite ? { favorite: true } : {}),
    },
  };
}

function sig(h: bigint, v: bigint, rgb: [number, number, number]): PhotoSignature {
  const c = new Uint8Array(48);
  for (let i = 0; i < 16; i++) {
    c[i * 3] = rgb[0];
    c[i * 3 + 1] = rgb[1];
    c[i * 3 + 2] = rgb[2];
  }
  return { h, v, c };
}

describe('photoHash', () => {
  it('stays invariant to overall exposure shifts while separating different color scenes', () => {
    const bright = new Uint8ClampedArray(81 * 4);
    const dark = new Uint8ClampedArray(81 * 4);
    const orange = new Uint8ClampedArray(81 * 4);
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 9; x++) {
        const p = (y * 9 + x) * 4;
        // Sky-over-blue-lake gradient vs 50% darker retake of same scene.
        const sky = y < 4;
        bright[p] = sky ? 140 : 40;
        bright[p + 1] = sky ? 190 : 100;
        bright[p + 2] = sky ? 240 : 170;
        bright[p + 3] = 255;

        dark[p] = Math.round(bright[p] * 0.6);
        dark[p + 1] = Math.round(bright[p + 1] * 0.6);
        dark[p + 2] = Math.round(bright[p + 2] * 0.6);
        dark[p + 3] = 255;

        // Completely different warm indoor/sunset scene with different structure.
        orange[p] = x < 4 ? 220 : 120;
        orange[p + 1] = x < 4 ? 110 : 60;
        orange[p + 2] = 40;
        orange[p + 3] = 255;
      }
    }
    const sBright = signatureFromRgba9x9(bright);
    const sDark = signatureFromRgba9x9(dark);
    const sOrange = signatureFromRgba9x9(orange);

    expect(visualDistance(sBright, sDark).grad).toBe(0);
    expect(isVisuallySimilar(sBright, sDark)).toBe(true);
    expect(isVisuallySimilar(sBright, sOrange)).toBe(false);
  });
});

describe('stackPhotoDays', () => {
  it('chains visually similar shots within the 20-second debounce window and picks the favourited shot as Top pick', () => {
    const p3 = shot('p3', '2026-12-01T10:00:26Z');
    const p2 = shot('p2', '2026-12-01T10:00:12Z', { favorite: true });
    const p1 = shot('p1', '2026-12-01T10:00:00Z');
    const older = shot('p0', '2026-12-01T09:58:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [p3, p2, p1, older] }];

    expect(findBurstCandidates(days).map((i) => i.id)).toEqual(['p3', 'p2', 'p1']);

    const signatures = new Map<string, PhotoSignature | null>([
      ['p1', sig(0b1111n, 0b1010n, [80, 120, 180])],
      ['p2', sig(0b1110n, 0b1010n, [82, 118, 178])],
      ['p3', sig(0b1101n, 0b1011n, [78, 122, 182])],
    ]);

    const stacked = stackPhotoDays(days, { enabled: true, signatures });
    expect(stacked[0].slots).toHaveLength(2);
    expect(stacked[0].slots[0].top.id).toBe('p2');
    expect(stacked[0].slots[0].items.map((i) => i.id)).toEqual(['p1', 'p2', 'p3']);
    expect(stacked[0].slots[1].top.id).toBe('p0');
  });

  it('never stacks on time alone without visual confirmation, and splits moving-train bursts whose scenery changes', () => {
    const t3 = shot('t3', '2026-12-01T10:00:06Z');
    const t2 = shot('t2', '2026-12-01T10:00:03Z');
    const t1 = shot('t1', '2026-12-01T10:00:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [t3, t2, t1] }];

    // Without signatures yet -> stays unstacked instead of guessing by time alone.
    expect(stackPhotoDays(days, { enabled: true })[0].slots).toHaveLength(3);

    // Moving train window: same horizontal sky/ground split, but color & vertical scene changes every 3 seconds.
    const trainSigs = new Map<string, PhotoSignature | null>([
      ['t1', sig(0n, 0n, [40, 140, 220])],
      ['t2', sig((1n << 20n) - 1n, (1n << 20n) - 1n, [190, 90, 50])],
      ['t3', sig((1n << 40n) - 1n, (1n << 40n) - 1n, [40, 180, 70])],
    ]);
    expect(stackPhotoDays(days, { enabled: true, signatures: trainSigs })[0].slots).toHaveLength(3);

    // Gradual drift check: t3 matches t2 (16 bits) and t2 matches t1 (16 bits), but t3 is 32 bits from anchor t1 -> splits!
    const driftSigs = new Map<string, PhotoSignature | null>([
      ['t3', sig(0n, 0n, [100, 100, 100])],
      ['t2', sig((1n << 16n) - 1n, 0n, [100, 100, 100])],
      ['t1', sig((1n << 32n) - 1n, 0n, [100, 100, 100])],
    ]);
    expect(stackPhotoDays(days, { enabled: true, signatures: driftSigs })[0].slots).toHaveLength(2);
  });

  it('does not stack photos without a taken timestamp, videos, or when disabled', () => {
    const t = Date.parse('2026-12-01T10:00:00Z');
    const u1 = shot('u1', undefined, { createdAt: t + 1000 });
    const u2 = shot('u2', undefined, { createdAt: t });
    const v1 = shot('v1', '2026-12-01T10:00:05Z', { video: true });
    const v2 = shot('v2', '2026-12-01T10:00:00Z', { video: true });
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [u1, u2, v1, v2] }];

    expect(stackPhotoDays(days, { enabled: true })[0].slots).toHaveLength(4);
    expect(findBurstCandidates(days)).toHaveLength(0);

    const same = sig(0n, 0n, [100, 120, 140]);
    const burst: PhotoDay[] = [{ day: '2026-12-01', items: [shot('b2', '2026-12-01T10:00:04Z'), shot('b1', '2026-12-01T10:00:00Z')] }];
    expect(stackPhotoDays(burst, { enabled: false, signatures: new Map([['b1', same], ['b2', same]]) })[0].slots).toHaveLength(2);
  });

  it('honours manual Unstack and manual Top pick choices', () => {
    const b2 = shot('b2', '2026-12-01T10:00:04Z');
    const b1 = shot('b1', '2026-12-01T10:00:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [b2, b1] }];
    const same = sig(0n, 0n, [100, 120, 140]);
    const signatures = new Map<string, PhotoSignature | null>([['b1', same], ['b2', same]]);
    const key = stackKeyOf([b1, b2]);

    const picked = stackPhotoDays(days, { enabled: true, signatures, topPicks: new Map([[key, 'b2']]) });
    expect(picked[0].slots[0].top.id).toBe('b2');

    const unstacked = stackPhotoDays(days, { enabled: true, signatures, unstacked: new Set([key]) });
    expect(unstacked[0].slots).toHaveLength(2);
  });
});
