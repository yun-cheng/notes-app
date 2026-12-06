import { displayPhotoId } from '../domain/content';
import { shotAt, type PhotoItem } from '../domain/photos';

/** Exact + perceptual fingerprint computed on the device for one photo. */
export interface PhotoFingerprint {
  sha256: string;
  dHash: bigint | null;
  bytes: number;
}

export interface FingerprintedPhoto {
  item: PhotoItem;
  displayId: string;
  at: number;
  fp: PhotoFingerprint;
}

export interface DuplicateGroup {
  id: string;
  kind: 'exact' | 'similar';
  /** The photo ID recommended to keep (highest quality / favourited / edited / earliest). */
  bestKey: string;
  items: { key: string; item: PhotoItem; bytes: number }[];
}

/** Unique key for one photo occurrence inside a specific card. */
export const itemKey = (item: Pick<PhotoItem, 'id' | 'card'>) => `${item.card.id}:${item.id}`;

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

const fpCache = new Map<string, PhotoFingerprint>();

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function computeDHash(blob: Blob): Promise<bigint | null> {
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
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, 9, 8);
      const { data } = ctx.getImageData(0, 0, 9, 8);
      const gray = new Uint8Array(72);
      for (let i = 0; i < 72; i++) {
        const p = i * 4;
        gray[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      }
      return dHashFromGrayscale(gray);
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

/** Computes (and caches) SHA-256 + 64-bit dHash for a photo Blob on the device. */
export async function fingerprintPhoto(cacheKey: string, blob: Blob): Promise<PhotoFingerprint> {
  const cached = fpCache.get(cacheKey);
  if (cached) return cached;
  const buf = await blob.arrayBuffer();
  const [sha256, dHash] = await Promise.all([sha256Hex(buf), computeDHash(blob)]);
  const fp: PhotoFingerprint = { sha256, dHash, bytes: blob.size };
  fpCache.set(cacheKey, fp);
  return fp;
}

/** Scores a photo to pick the best keeper in a duplicate group: favourite > edited > Live > original > resolution > earliest. */
function keeperScore(item: PhotoItem, bytes: number): number {
  let score = 0;
  if (item.facts?.favorite) score += 10_000;
  if (item.facts?.edit) score += 5_000;
  if (item.facts?.motion) score += 2_000;
  if (item.facts?.original) score += 1_500;
  const w = item.facts?.original?.width ?? 0;
  const h = item.facts?.original?.height ?? 0;
  score += Math.min(500, Math.round((w * h) / 100_000));
  score += Math.min(200, Math.round((item.facts?.original?.size ?? bytes) / 50_000));
  return score;
}

const SIMILAR_BITS = 6;
const BURST_BITS = 10;
const BURST_WINDOW_MS = 3_000;

/**
 * Groups exact duplicates (identical display ID, SHA-256, or 0-bit dHash) and visual near-duplicates / burst shots
 * (dHash within 6 bits, or within 10 bits taken <= 3 s apart) using Union-Find.
 */
export function groupDuplicates(entries: readonly FingerprintedPhoto[]): DuplicateGroup[] {
  const n = entries.length;
  if (n < 2) return [];

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const exactRoots = new Set<number>();
  const pairKind: ('exact' | 'similar')[] = [];

  for (let i = 0; i < n; i++) {
    const a = entries[i];
    for (let j = i + 1; j < n; j++) {
      const b = entries[j];
      const exact =
        a.displayId === b.displayId ||
        a.fp.sha256 === b.fp.sha256 ||
        (a.fp.dHash !== null && b.fp.dHash !== null && a.fp.dHash === b.fp.dHash);
      if (exact) {
        unite(i, j);
        pairKind.push('exact');
        exactRoots.add(i);
        exactRoots.add(j);
        continue;
      }
      if (a.fp.dHash !== null && b.fp.dHash !== null) {
        const dist = hammingDistance(a.fp.dHash, b.fp.dHash);
        const burst = Math.abs(a.at - b.at) <= BURST_WINDOW_MS;
        if (dist <= SIMILAR_BITS || (burst && dist <= BURST_BITS)) {
          unite(i, j);
          pairKind.push('similar');
        }
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    (buckets.get(r) ?? buckets.set(r, []).get(r)!).push(i);
  }

  const groups: DuplicateGroup[] = [];
  for (const idxs of buckets.values()) {
    if (idxs.length < 2) continue;
    const isExact = idxs.every((i) => exactRoots.has(i));
    const list = idxs.map((i) => ({ key: itemKey(entries[i].item), item: entries[i].item, bytes: entries[i].fp.bytes }));
    let best = list[0];
    let bestScore = keeperScore(best.item, best.bytes);
    for (let k = 1; k < list.length; k++) {
      const s = keeperScore(list[k].item, list[k].bytes);
      if (s > bestScore || (s === bestScore && list[k].item.card.createdAt < best.item.card.createdAt)) {
        best = list[k];
        bestScore = s;
      }
    }
    // Place recommended keeper first for effortless scanning.
    list.sort((a, b) => (a.key === best.key ? -1 : b.key === best.key ? 1 : b.item.card.createdAt - a.item.card.createdAt));
    groups.push({
      id: list.map((x) => x.key).sort().join('|'),
      kind: isExact ? 'exact' : 'similar',
      bestKey: best.key,
      items: list,
    });
  }

  // Exact duplicates first, then largest groups, then newest.
  return groups.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'exact' ? -1 : 1;
    return b.items.length - a.items.length || b.items[0].item.card.createdAt - a.items[0].item.card.createdAt;
  });
}

/** Scans a list of photos (skipping videos) on the device with progress and cancellation support. */
export async function scanDuplicates(
  items: readonly PhotoItem[],
  loadBlob: (id: string) => Promise<Blob | null>,
  {
    limit = 500,
    signal,
    onProgress,
  }: { limit?: number; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<DuplicateGroup[]> {
  const photos = items.filter((i) => !i.video).slice(0, limit);
  const total = photos.length;
  const fingerprinted: FingerprintedPhoto[] = [];
  for (let i = 0; i < total; i++) {
    if (signal?.aborted) return [];
    const item = photos[i];
    const displayId = displayPhotoId(item.id, item.facts);
    try {
      const blob = await loadBlob(displayId);
      if (blob) {
        const fp = await fingerprintPhoto(displayId, blob);
        fingerprinted.push({ item, displayId, at: shotAt(item, item.card).at, fp });
      }
    } catch {
      // Skip photos unavailable offline.
    }
    onProgress?.(i + 1, total);
    if (i % 6 === 5) await new Promise((r) => setTimeout(r, 0));
  }
  return signal?.aborted ? [] : groupDuplicates(fingerprinted);
}
