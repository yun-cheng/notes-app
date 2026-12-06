import { describe, expect, it } from 'vitest';
import type { PhotoDay, PhotoItem } from './photos';
import type { NoteCard } from './types';
import { dHashFromGrayscale, hammingDistance } from '../photos/photoHash';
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

describe('photoHash', () => {
  it('computes 64-bit dHash and Hamming distance', () => {
    const gradient = new Uint8Array(72);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) gradient[y * 9 + x] = x * 25;
    const h = dHashFromGrayscale(gradient);
    expect(h).toBe(0n);
    expect(hammingDistance(0b10101n, 0b10011n)).toBe(2);
  });
});

describe('stackPhotoDays', () => {
  it('chains shots taken within the 20-second debounce window and picks the favourited shot as Top pick', () => {
    // Newest first, as photoDays produces: 10:00:26, 10:00:12, 10:00:00 (each step <= 20s, total span 26s)
    // followed by an unrelated shot 2 minutes earlier.
    const p3 = shot('p3', '2026-12-01T10:00:26Z');
    const p2 = shot('p2', '2026-12-01T10:00:12Z', { favorite: true });
    const p1 = shot('p1', '2026-12-01T10:00:00Z');
    const older = shot('p0', '2026-12-01T09:58:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [p3, p2, p1, older] }];

    expect(findBurstCandidates(days).map((i) => i.id)).toEqual(['p3', 'p2', 'p1']);

    const stacked = stackPhotoDays(days, { enabled: true });
    expect(stacked[0].slots).toHaveLength(2);
    expect(stacked[0].slots[0].top.id).toBe('p2');
    expect(stacked[0].slots[0].items.map((i) => i.id)).toEqual(['p1', 'p2', 'p3']);
    expect(stacked[0].slots[1].top.id).toBe('p0');
  });

  it('splits time-burst shots when visual dHash confirms they are unrelated subjects', () => {
    const a = shot('a', '2026-12-01T10:00:05Z');
    const b = shot('b', '2026-12-01T10:00:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [a, b] }];

    // 40 differing bits (> 18 threshold) -> split.
    const far = new Map<string, bigint | null>([
      ['a', 0n],
      ['b', (1n << 40n) - 1n],
    ]);
    expect(stackPhotoDays(days, { enabled: true, hashes: far })[0].slots).toHaveLength(2);

    // 10 differing bits (<= 18 threshold) -> stay stacked.
    const near = new Map<string, bigint | null>([
      ['a', 0n],
      ['b', (1n << 10n) - 1n],
    ]);
    expect(stackPhotoDays(days, { enabled: true, hashes: near })[0].slots).toHaveLength(1);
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

    const burst: PhotoDay[] = [{ day: '2026-12-01', items: [shot('b2', '2026-12-01T10:00:04Z'), shot('b1', '2026-12-01T10:00:00Z')] }];
    expect(stackPhotoDays(burst, { enabled: false })[0].slots).toHaveLength(2);
  });

  it('honours manual Unstack and manual Top pick choices', () => {
    const b2 = shot('b2', '2026-12-01T10:00:04Z');
    const b1 = shot('b1', '2026-12-01T10:00:00Z');
    const days: PhotoDay[] = [{ day: '2026-12-01', items: [b2, b1] }];
    const key = stackKeyOf([b1, b2]);

    const picked = stackPhotoDays(days, { enabled: true, topPicks: new Map([[key, 'b2']]) });
    expect(picked[0].slots[0].top.id).toBe('b2');

    const unstacked = stackPhotoDays(days, { enabled: true, unstacked: new Set([key]) });
    expect(unstacked[0].slots).toHaveLength(2);
  });
});
