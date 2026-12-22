/**
 * Lightweight on-device perceptual signatures for Photo Stacks (since 2026-12-06):
 * combines 128-bit horizontal + vertical gradient dHash with a brightness-normalized 4x4 RGB spatial color grid.
 * Stored in memory and persisted in `localStorage` so repeat visits need zero decoding.
 */

export interface PhotoSignature {
  /** 64-bit horizontal difference hash (8x8 comparisons from 9x9 luminance). */
  h: bigint;
  /** 64-bit vertical difference hash (8x8 comparisons from 9x9 luminance). */
  v: bigint;
  /** 48-byte brightness-normalized 4x4 RGB grid (16 cells x 3 channels, 0..255). */
  c: Uint8Array;
}

/** Max combined 128-bit H+V gradient distance for two shots to be considered visually similar. */
export const STACK_MAX_GRAD_BITS = 30;
/** Max mean brightness-normalized RGB cell difference (0..255) for two shots to share the same scene/palette. */
export const STACK_MAX_COLOR_DIFF = 38;
/** Very tight gradient match allowed even if an edit/filter shifted color strongly. */
export const STACK_TIGHT_GRAD_BITS = 14;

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

/** Computes a `PhotoSignature` from 9x9 RGBA pixel data (`9 * 9 * 4 = 324` bytes). */
export function signatureFromRgba9x9(data: Uint8ClampedArray): PhotoSignature {
  const lum = new Float32Array(81);
  let meanLum = 0;
  for (let i = 0; i < 81; i++) {
    const p = i * 4;
    const y = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    lum[i] = y;
    meanLum += y;
  }
  meanLum /= 81;
  const scale = meanLum > 12 ? 128 / meanLum : 1;

  let h = 0n;
  let v = 0n;
  let bit = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const idx = y * 9 + x;
      if (lum[idx] > lum[idx + 1]) h |= 1n << bit;
      if (lum[idx] > lum[idx + 9]) v |= 1n << bit;
      bit++;
    }
  }

  // 4x4 spatial color grid over the top-left 8x8 pixels (each cell averages a 2x2 pixel block), exposure-normalized.
  const c = new Uint8Array(48);
  let out = 0;
  for (let cy = 0; cy < 4; cy++) {
    for (let cx = 0; cx < 4; cx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const p = ((cy * 2 + dy) * 9 + (cx * 2 + dx)) * 4;
          r += data[p];
          g += data[p + 1];
          b += data[p + 2];
        }
      }
      c[out++] = Math.max(0, Math.min(255, Math.round((r / 4) * scale)));
      c[out++] = Math.max(0, Math.min(255, Math.round((g / 4) * scale)));
      c[out++] = Math.max(0, Math.min(255, Math.round((b / 4) * scale)));
    }
  }

  return { h, v, c };
}

/** Computes structural gradient distance (0..128) and exposure-normalized spatial color distance (0..255). */
export function visualDistance(a: PhotoSignature, b: PhotoSignature): { grad: number; color: number } {
  const grad = hammingDistance(a.h, b.h) + hammingDistance(a.v, b.v);
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Math.abs(a.c[i] - b.c[i]);
  return { grad, color: sum / 48 };
}

/** True when two photos look like retakes / burst shots of the same subject rather than different scenes. */
export function isVisuallySimilar(a: PhotoSignature, b: PhotoSignature): boolean {
  const { grad, color } = visualDistance(a, b);
  return (grad <= STACK_MAX_GRAD_BITS && color <= STACK_MAX_COLOR_DIFF) || grad <= STACK_TIGHT_GRAD_BITS;
}

const LEGACY_STORAGE_KEY = 'notes-app:photo-sigs';
const storageKeyFor = (accountId: string) => `${LEGACY_STORAGE_KEY}:${accountId}`;
const MAX_STORED = 8000;

function encodeSig(s: PhotoSignature): string {
  let hex = '';
  for (let i = 0; i < s.c.length; i++) hex += s.c[i].toString(16).padStart(2, '0');
  return `${s.h.toString(16)}:${s.v.toString(16)}:${hex}`;
}

function decodeSig(raw: string): PhotoSignature | null {
  const parts = raw.split(':');
  if (parts.length !== 3 || parts[2].length !== 96) return null;
  try {
    const h = BigInt(`0x${parts[0]}`);
    const v = BigInt(`0x${parts[1]}`);
    const c = new Uint8Array(48);
    for (let i = 0; i < 48; i++) c[i] = parseInt(parts[2].slice(i * 2, i * 2 + 2), 16);
    return { h, v, c };
  } catch {
    return null;
  }
}

let activeAccountId: string | null = null;
const sigCache = new Map<string, PhotoSignature | null>();
/** Keys allowed to persist to account-scoped localStorage (never encrypted/PIN/hidden keys). */
const persistableKeys = new Set<string>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function cancelSaveTimer() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function loadAccountCache(accountId: string | null) {
  cancelSaveTimer();
  sigCache.clear();
  persistableKeys.clear();
  if (!accountId || typeof window === 'undefined') return;
  try {
    const raw = JSON.parse(localStorage.getItem(storageKeyFor(accountId)) ?? '{}') as Record<string, string>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') {
        const parsed = decodeSig(v);
        if (parsed) {
          sigCache.set(k, parsed);
          persistableKeys.add(k);
        }
      }
    }
  } catch {
    // Storage unavailable; keep in-memory cache only.
  }
}

/** Switches the active account for photo signature caching so accounts never share signatures across switches. */
export function setPhotoHashAccount(accountId: string | null): void {
  if (activeAccountId === accountId) return;
  activeAccountId = accountId;
  loadAccountCache(accountId);
}

/** Wipes in-memory and persisted photo signatures for `accountId` on sign-out or account deletion. */
export function forgetPhotoSignatures(accountId: string): void {
  if (activeAccountId === accountId) {
    cancelSaveTimer();
    sigCache.clear();
    persistableKeys.clear();
    activeAccountId = null;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(storageKeyFor(accountId));
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage refusals.
  }
}

function persistCache() {
  const accountId = activeAccountId;
  if (!accountId || typeof window === 'undefined' || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (activeAccountId !== accountId) return;
    try {
      const entries: [string, string][] = [];
      for (const [k, v] of sigCache) if (v && persistableKeys.has(k)) entries.push([k, encodeSig(v)]);
      localStorage.setItem(storageKeyFor(accountId), JSON.stringify(Object.fromEntries(entries.slice(-MAX_STORED))));
    } catch {
      // Storage full or disabled.
    }
  }, 2000);
}

/** Snapshot of all signatures currently cached on this device (available synchronously on startup). */
export const cachedPhotoSignatures = (): ReadonlyMap<string, PhotoSignature | null> => new Map(sigCache);

/** Returns the cached signature for `cacheKey`, or `undefined` if not yet computed. */
export const cachedPhotoSignature = (cacheKey: string): PhotoSignature | null | undefined => sigCache.get(cacheKey);

/** Decodes a photo Blob into a 9x9 canvas and computes its `PhotoSignature` (persisted per-account only when `persist` is true). */
export async function computePhotoSignature(cacheKey: string, blob: Blob, persist = false): Promise<PhotoSignature | null> {
  if (sigCache.has(cacheKey)) return sigCache.get(cacheKey) ?? null;
  const accountAtStart = activeAccountId;
  let result: PhotoSignature | null = null;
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
      canvas.height = 9;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, 9, 9);
        result = signatureFromRgba9x9(ctx.getImageData(0, 0, 9, 9).data);
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    result = null;
  }
  if (activeAccountId !== accountAtStart) return result;
  sigCache.set(cacheKey, result);
  if (result && persist) {
    persistableKeys.add(cacheKey);
    persistCache();
  }
  return result;
}
