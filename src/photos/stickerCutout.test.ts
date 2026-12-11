import { describe, expect, it } from 'vitest';
import { removeEdgeBackground } from './stickerCutout';

describe('stickerCutout edge background removal', () => {
  it('removes a uniform border background while preserving a contrasting center subject and interior background-colored hole', () => {
    // 10×10 RGBA image: white background (255,255,255), red ring from x/y 2..7, white interior at 4..5.
    const w = 10;
    const h = 10;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inRing = x >= 2 && x <= 7 && y >= 2 && y <= 7;
        const inCenter = x >= 4 && x <= 5 && y >= 4 && y <= 5;
        if (inRing && !inCenter) {
          data[i] = 220;
          data[i + 1] = 20;
          data[i + 2] = 20;
          data[i + 3] = 255;
        } else {
          data[i] = 255;
          data[i + 1] = 255;
          data[i + 2] = 255;
          data[i + 3] = 255;
        }
      }
    }

    removeEdgeBackground(data, w, h, 30);

    // Outer white corner is removed (alpha = 0).
    expect(data[3]).toBe(0);
    // Subject ring stays visible (alpha > 0).
    expect(data[(3 * w + 3) * 4 + 3]).toBe(255);
    // White interior completely enclosed by the red ring stays opaque (flood-fill only comes from edges).
    expect(data[(4 * w + 4) * 4 + 3]).toBe(255);
  });
});
