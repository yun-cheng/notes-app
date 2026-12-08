/** A spot on the heat map, in pixels: entries at nearly one place, and what they count for. */
export interface HeatSpot {
  x: number;
  y: number;
  weight: number;
}

/** MapLibre's own: how much of a spot's weight is drawn at its center. */
const AT_CENTER = 0.3989422804014327;

/**
 * The heat at the busiest spot of those in view, as MapLibre adds it up: each spot's weight, less the farther off, to
 * nothing at `radius`. The heat map is drawn as a share of it, so its red is always the most there is in view, be
 * that three entries or a thousand. Spots out of view add to one near the edge, but aren't the busiest themselves.
 */
export function heatPeak(spots: readonly HeatSpot[], radius: number, inView: (spot: HeatSpot) => boolean): number {
  // By squares as wide as the radius, so only a spot's neighbors are added up.
  const squares = new Map<string, HeatSpot[]>();
  const square = (v: number) => Math.floor(v / radius);
  for (const s of spots) {
    const key = `${square(s.x)},${square(s.y)}`;
    const list = squares.get(key);
    if (list) list.push(s);
    else squares.set(key, [s]);
  }
  let peak = 0;
  for (const s of spots) {
    if (!inView(s)) continue;
    let sum = 0;
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (const o of squares.get(`${square(s.x) + i},${square(s.y) + j}`) ?? []) {
          const far = ((o.x - s.x) ** 2 + (o.y - s.y) ** 2) / radius ** 2;
          if (far < 1) sum += o.weight * Math.exp(-4.5 * far);
        }
    peak = Math.max(peak, sum);
  }
  return peak * AT_CENTER;
}
