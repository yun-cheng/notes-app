/**
 * How photos and videos are sized in the stream (since 2026-12-10; before, a photo was always the bubble's width and at
 * most 440px tall, its top and bottom cut off, and an album's tiles were fixed cells, each cut to fit): each shown
 * whole, at its own shape, as Telegram and WhatsApp show one, smaller rather than cut. Only one of an extreme shape,
 * taller than `TALLEST` or wider than `WIDEST`, is cut to that, as a long screenshot or a panorama would be.
 */

/** The most a photo alone takes: its bubble's width, and its height. */
export const MOST_WIDE = 420;
export const MOST_TALL = 440;
/** The least it's narrowed to, for a tall one, so its bubble stays one to read. */
export const LEAST_WIDE = 200;
/** The shapes kept whole (width over height): one taller or wider is cut to this. */
export const TALLEST = LEAST_WIDE / MOST_TALL;
export const WIDEST = 4;

/** A shape as it's shown: as it is, within the extremes. */
export const shownRatio = (ratio: number): number => Math.max(TALLEST, Math.min(WIDEST, ratio));

/**
 * A photo or video alone: how wide its bubble is, so it shows whole at its own shape, no taller than `MOST_TALL`,
 * and that shape. Unknown, it's as wide as it may be.
 */
export function aloneShape(ratio: number | undefined): { width: number; ratio?: number } {
  if (!ratio || !Number.isFinite(ratio)) return { width: MOST_WIDE };
  const shown = shownRatio(ratio);
  return { width: Math.round(Math.max(LEAST_WIDE, Math.min(MOST_WIDE, MOST_TALL * shown))), ratio: shown };
}

/** How tall a row of an album is best, at `MOST_WIDE`, and the most the whole album is. */
const ROW_TALL = 200;
const ALBUM_TALL = 560;
/** The most in a row. */
const MOST_IN_ROW = 3;

export interface AlbumLayout {
  /** The album's items, by their place in it, row by row. */
  rows: number[][];
  /** Each row's shape: its items' shapes added up, as they sit side by side at one height. */
  ratios: number[];
  /** How wide the album is, at most `MOST_WIDE`: narrower when it would be too tall. */
  width: number;
}

/**
 * An album's photos and videos in rows, in order, each at its own shape (`shownRatio`), all of a row at one height,
 * as Google Photos and Telegram lay one out: the rows chosen from every way of splitting it to be near `ROW_TALL`
 * each, and narrowed as a whole when even so it'd be taller than `ALBUM_TALL`. An item of unknown shape counts as
 * square.
 */
export function albumLayout(ratios: readonly (number | undefined)[]): AlbumLayout {
  const shapes = ratios.map((r) => (r && Number.isFinite(r) ? shownRatio(r) : 1));
  const n = shapes.length;
  if (!n) return { rows: [], ratios: [], width: MOST_WIDE };
  let best: { rows: number[][]; cost: number } | null = null;
  // Every split into rows of one to three, in order: 2^(n-1) at most, 32 for six.
  const split = (from: number, rows: number[][]) => {
    if (from === n) {
      const heights = rows.map((row) => MOST_WIDE / row.reduce((sum, i) => sum + shapes[i], 0));
      const total = heights.reduce((a, b) => a + b, 0);
      let cost = heights.reduce((sum, h) => sum + Math.log(h / ROW_TALL) ** 2, 0);
      if (total > ALBUM_TALL) cost += ((total - ALBUM_TALL) / 100) ** 2;
      // One alone in a row, when there's more than one, looks unfinished: a little against it.
      if (n > 1) cost += rows.filter((row) => row.length === 1).length * 0.05;
      if (!best || cost < best.cost) best = { rows: rows.map((row) => [...row]), cost };
      return;
    }
    for (let size = 1; size <= MOST_IN_ROW && from + size <= n; size++) split(from + size, [...rows, Array.from({ length: size }, (_, k) => from + k)]);
  };
  split(0, []);
  const rows = best!.rows;
  const rowRatios = rows.map((row) => row.reduce((sum, i) => sum + shapes[i], 0));
  const tall = rowRatios.reduce((sum, r) => sum + MOST_WIDE / r, 0);
  const width = Math.round(Math.max(LEAST_WIDE + 40, Math.min(MOST_WIDE, (MOST_WIDE * ALBUM_TALL) / tall)));
  return { rows, ratios: rowRatios, width };
}
