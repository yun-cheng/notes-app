import { describe, expect, it } from 'vitest';
import { adjustPixels, cropForAspect, editedDimensions, hasPhotoEdit, normalizePhotoEdit, photoEditFilter, rotateBy } from './photoEdit';

describe('photoEdit domain helpers', () => {
  it('normalizes edit objects and strips zero/default values', () => {
    expect(normalizePhotoEdit({})).toBeUndefined();
    expect(normalizePhotoEdit({ brightness: 0, contrast: 0, crop: { x: 0, y: 0, w: 1, h: 1 } })).toBeUndefined();
    expect(normalizePhotoEdit({ rotate: 90, brightness: 25.4, warmth: -150 })).toEqual({
      rotate: 90,
      brightness: 25,
      warmth: -100,
    });
    expect(hasPhotoEdit({ flipH: true })).toBe(true);
    expect(hasPhotoEdit({ flipH: false })).toBe(false);
  });

  it('cycles rotations cleanly through 0, 90, 180, 270', () => {
    expect(rotateBy(undefined, 90)).toBe(90);
    expect(rotateBy(90, 90)).toBe(180);
    expect(rotateBy(270, 90)).toBeUndefined();
    expect(rotateBy(undefined, -90)).toBe(270);
    expect(rotateBy(90, -90)).toBeUndefined();
  });

  it('computes rotated, cropped and capped output dimensions', () => {
    expect(editedDimensions(4000, 3000, { rotate: 90 })).toEqual({ width: 3000, height: 4000 });
    expect(editedDimensions(4000, 3000, { crop: { x: 0.25, y: 0, w: 0.5, h: 1 } })).toEqual({ width: 2000, height: 3000 });
    expect(editedDimensions(4000, 3000, { rotate: 90 }, 2000)).toEqual({ width: 1500, height: 2000 });
  });

  it('centers aspect-ratio crops inside the image frame', () => {
    // 4:3 landscape image cropped to 1:1 square
    const sq = cropForAspect(4 / 3, 1);
    expect(sq.h).toBe(1);
    expect(sq.w).toBeCloseTo(0.75, 3);
    expect(sq.x).toBeCloseTo(0.125, 3);
    // 4:3 landscape image cropped to 16:9 wide
    const wide = cropForAspect(4 / 3, 16 / 9);
    expect(wide.w).toBe(1);
    expect(wide.h).toBeCloseTo(0.75, 3);
    expect(wide.y).toBeCloseTo(0.125, 3);
  });

  it('builds deterministic CSS/Canvas filter strings', () => {
    expect(photoEditFilter({})).toBe('none');
    expect(photoEditFilter({ brightness: 20, contrast: -10, saturation: 30 })).toContain('brightness(1.120)');
    expect(photoEditFilter({ warmth: 40 })).toContain('sepia(');
    expect(photoEditFilter({ warmth: -40 })).toContain('hue-rotate(');
  });

  it('makes the same adjustments in pixels where a canvas has no filters', () => {
    const px = (edit: Parameters<typeof adjustPixels>[1], rgb = [100, 150, 200]) => {
      const data = new Uint8ClampedArray([...rgb, 255]);
      adjustPixels(data, edit);
      return [...data];
    };
    expect(px({})).toEqual([100, 150, 200, 255]);
    expect(px({ brightness: 50 })).toEqual([130, 195, 255, 255]);
    expect(px({ saturation: -100 })).toEqual([143, 143, 143, 255]);
    expect(px({ contrast: 50 })).toEqual([92, 157, 222, 255]);
    // A gray stays gray but for warmth, which reddens it.
    const [r, , b] = px({ warmth: 100 }, [128, 128, 128]);
    expect(r).toBeGreaterThan(b);
  });
});
