import { describe, expect, it } from 'vitest';
import { heatPeak } from './heat';

const everywhere = () => true;
const lone = heatPeak([{ x: 0, y: 0, weight: 1 }], 20, everywhere);

describe('heatPeak', () => {
  it('is the busiest spot’s, however far apart the rest are', () => {
    expect(heatPeak([{ x: 0, y: 0, weight: 1 }, { x: 500, y: 0, weight: 7 }], 20, everywhere)).toBeCloseTo(7 * lone);
  });
  it('adds up spots close by, less the farther off', () => {
    const near = heatPeak([{ x: 19, y: 0, weight: 1 }, { x: 22, y: 0, weight: 1 }], 20, everywhere);
    const farther = heatPeak([{ x: 19, y: 0, weight: 1 }, { x: 31, y: 0, weight: 1 }], 20, everywhere);
    expect(near).toBeLessThan(2 * lone);
    expect(near).toBeGreaterThan(farther);
    expect(farther).toBeGreaterThan(lone);
  });
  it('leaves out a busier spot out of view', () => {
    const spots = [{ x: 0, y: 0, weight: 1 }, { x: 0, y: 500, weight: 90 }];
    expect(heatPeak(spots, 20, (s) => s.y < 400)).toBeCloseTo(lone);
    expect(heatPeak(spots, 20, () => false)).toBe(0);
  });
});
