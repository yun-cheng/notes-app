/**
 * Lightweight on-device perceptual hashing (64-bit dHash) used to verify visual similarity for Photo Stacks
 * (since 2026-12-06). Results are cached in memory by display photo ID so each burst candidate is hashed once.
 */

/** Computes a 64-bit difference hash (dHash) from 9x8 (72-byte) row-major grayscale luminance values. */
export function dHashFromGrayscale(gray9x8: Uint8Array): bigint {
  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < 8; y++) {
    const row = y * 9;
    for (let x = 0; x < 8; x++) {
      if (gray9x8[row + x] > gray9x8[row + x + 1]) hash |= 1n << bit;
      bit++;
    }
  }
  return hash;
}

/** Hamming distance (differing bit count, 0..64) between two 64-bit hashes. */
export function hammingDistance(a: bigint, b: bigint): number {
  let x = a ^ b;
  let count = 0;
  while (x > 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

const dHashCache = new Map<string, bigint | null>();

/** Returns the cached dHash for `cacheKey` if already computed, or `undefined` if not yet hashed. */
export const cachedPhotoDHash = (cacheKey: string): bigint | null | undefined => dHashCache.get(cacheKey);

/** Decodes a photo Blob into a 9x8 grayscale thumbnail on canvas and computes its 64-bit dHash (cached in memory). */
export async function computePhotoDHash(cacheKey: string, blob: Blob): Promise<bigint | null> {
  if (dHashCache.has(cacheKey)) return dHashCache.get(cacheKey) ?? null;
  let result: bigint | null = null;
  try {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('decode'));
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = 9;
      canvas.height = 8;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, 9, 8);
        const { data } = ctx.getImageData(0, 0, 9, 8);
        const gray = new Uint8Array(72);
        for (let i = 0; i < 72; i++) {
          const p = i * 4;
          gray[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
        }
        result = dHashFromGrayscale(gray);
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    result = null;
  }
  dHashCache.set(cacheKey, result);
  return result;
}
