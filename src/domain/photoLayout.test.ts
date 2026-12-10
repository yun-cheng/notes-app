import { describe, expect, it } from 'vitest';
import { albumLayout, aloneShape, LEAST_WIDE, MOST_TALL, MOST_WIDE, TALLEST, WIDEST } from './photoLayout';

describe('a photo alone', () => {
  it('shows whole at its own shape, narrower when tall rather than cut', () => {
    expect(aloneShape(16 / 9)).toEqual({ width: MOST_WIDE, ratio: 16 / 9 });
    // A phone's portrait photo: as tall as may be, as wide as its shape makes it.
    expect(aloneShape(3 / 4)).toEqual({ width: 330, ratio: 0.75 });
    expect(aloneShape(9 / 16).width).toBe(248);
    expect(aloneShape(1)).toEqual({ width: MOST_WIDE, ratio: 1 });
  });

  it('cuts only one of an extreme shape, and is as wide as may be when its shape is unknown', () => {
    expect(aloneShape(0.2)).toEqual({ width: LEAST_WIDE, ratio: TALLEST });
    expect(aloneShape(10)).toEqual({ width: MOST_WIDE, ratio: WIDEST });
    expect(aloneShape(undefined)).toEqual({ width: MOST_WIDE });
    // Whole means its height at that width is within the most.
    expect(MOST_WIDE / (aloneShape(0.8).ratio ?? 1)).toBeGreaterThanOrEqual(MOST_TALL);
    expect(aloneShape(0.8).width / 0.8).toBeCloseTo(MOST_TALL, 0);
  });
});

describe('an album', () => {
  const heights = (ratios: number[]) => {
    const { rows, ratios: rowRatios, width } = albumLayout(ratios);
    return { rows, heights: rowRatios.map((r) => Math.round(width / r)), width };
  };

  it('keeps every item in order, in rows of one to three, each row at one height', () => {
    for (const n of [2, 3, 4, 5, 6]) {
      const { rows } = albumLayout(Array.from({ length: n }, (_, i) => (i % 2 ? 0.75 : 1.5)));
      expect(rows.flat()).toEqual(Array.from({ length: n }, (_, i) => i));
      expect(rows.every((row) => row.length >= 1 && row.length <= 3)).toBe(true);
    }
  });

  it('puts two portrait photos side by side, and a wide one over two tall ones', () => {
    expect(heights([0.75, 0.75]).rows).toEqual([[0, 1]]);
    expect(heights([2, 0.75, 0.75]).rows).toEqual([[0], [1, 2]]);
    expect(heights([2, 0.75, 0.75]).heights.every((h) => h >= 100 && h <= 300)).toBe(true);
  });

  it('is narrowed rather than too tall, and lays out photos of unknown shape as squares', () => {
    const tall = albumLayout([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
    const total = tall.ratios.reduce((sum, r) => sum + tall.width / r, 0);
    expect(total).toBeLessThanOrEqual(561);
    expect(albumLayout([undefined, undefined]).rows).toEqual([[0, 1]]);
  });
});
