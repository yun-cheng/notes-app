/** Normalized crop rectangle (0..1) in the oriented (post-rotate, post-flip) photo space. */
export interface PhotoCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Non-destructive photo edit parameters stored on the photo block (since 2026-12-06).
 * The original photo stays untouched; a rendered display copy (`edited`) is saved alongside it so every view
 * displays the edited result immediately and reverting or re-editing always starts from the original.
 */
export interface PhotoEdit {
  rotate?: 90 | 180 | 270;
  flipH?: boolean;
  crop?: PhotoCrop;
  /** Adjustments in -100..100 (0 = unchanged). */
  brightness?: number;
  contrast?: number;
  saturation?: number;
  warmth?: number;
}

export const FULL_CROP: PhotoCrop = { x: 0, y: 0, w: 1, h: 1 };

const MIN_CROP = 0.05;

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Validates and clamps a normalized crop rect; returns undefined if it covers the whole image. */
export function normalizeCrop(raw: unknown): PhotoCrop | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== 'number' || typeof r.y !== 'number' || typeof r.w !== 'number' || typeof r.h !== 'number') return undefined;
  if (![r.x, r.y, r.w, r.h].every(Number.isFinite)) return undefined;
  const x = clamp(round4(r.x), 0, 1 - MIN_CROP);
  const y = clamp(round4(r.y), 0, 1 - MIN_CROP);
  const w = clamp(round4(r.w), MIN_CROP, 1 - x);
  const h = clamp(round4(r.h), MIN_CROP, 1 - y);
  if (x <= 0.001 && y <= 0.001 && w >= 0.999 && h >= 0.999) return undefined;
  return { x, y, w, h };
}

const adj = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.round(clamp(v, -100, 100));
  return n === 0 ? undefined : n;
};

/** Normalizes a `PhotoEdit`, stripping zero/default fields; returns undefined when no edit is active. */
export function normalizePhotoEdit(raw: unknown): PhotoEdit | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: PhotoEdit = {};
  if (r.rotate === 90 || r.rotate === 180 || r.rotate === 270) out.rotate = r.rotate;
  if (r.flipH === true) out.flipH = true;
  const crop = normalizeCrop(r.crop);
  if (crop) out.crop = crop;
  const brightness = adj(r.brightness);
  if (brightness !== undefined) out.brightness = brightness;
  const contrast = adj(r.contrast);
  if (contrast !== undefined) out.contrast = contrast;
  const saturation = adj(r.saturation);
  if (saturation !== undefined) out.saturation = saturation;
  const warmth = adj(r.warmth);
  if (warmth !== undefined) out.warmth = warmth;
  return Object.keys(out).length ? out : undefined;
}

export const hasPhotoEdit = (edit: PhotoEdit | undefined | null): boolean => !!normalizePhotoEdit(edit);

/** Rotates the current angle by `delta` degrees (90 or -90), returning 90 | 180 | 270 | undefined (for 0). */
export function rotateBy(current: PhotoEdit['rotate'], delta: 90 | -90): PhotoEdit['rotate'] {
  const next = (((current ?? 0) + delta) % 360 + 360) % 360;
  return next === 90 || next === 180 || next === 270 ? next : undefined;
}

/** Dimensions of an image after rotation (before crop). */
export function orientedDimensions(width: number, height: number, rotate?: PhotoEdit['rotate']): { width: number; height: number } {
  return rotate === 90 || rotate === 270 ? { width: height, height: width } : { width, height };
}

/** Final output pixel dimensions after rotation and crop, optionally capped to `maxEdge`. */
export function editedDimensions(srcW: number, srcH: number, edit: PhotoEdit, maxEdge?: number): { width: number; height: number } {
  const oriented = orientedDimensions(srcW, srcH, edit.rotate);
  const crop = normalizeCrop(edit.crop) ?? FULL_CROP;
  let w = Math.max(1, Math.round(oriented.width * crop.w));
  let h = Math.max(1, Math.round(oriented.height * crop.h));
  if (maxEdge && Math.max(w, h) > maxEdge) {
    const scale = maxEdge / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  return { width: w, height: h };
}

/** Computes a centered normalized crop rectangle matching `targetAspect` (w/h) inside an image with `imageAspect`. */
export function cropForAspect(imageAspect: number, targetAspect: number): PhotoCrop {
  if (!Number.isFinite(imageAspect) || !Number.isFinite(targetAspect) || imageAspect <= 0 || targetAspect <= 0) return FULL_CROP;
  if (Math.abs(imageAspect - targetAspect) / Math.max(imageAspect, targetAspect) < 0.005) return FULL_CROP;
  if (targetAspect > imageAspect) {
    // Wider than the image: full width, cropped height.
    const h = clamp(round4(imageAspect / targetAspect), MIN_CROP, 1);
    return { x: 0, y: round4((1 - h) / 2), w: 1, h };
  }
  // Taller than the image: full height, cropped width.
  const w = clamp(round4(targetAspect / imageAspect), MIN_CROP, 1);
  return { x: round4((1 - w) / 2), y: 0, w, h: 1 };
}

type FilterStep = { fn: 'brightness' | 'contrast' | 'saturate' | 'sepia' | 'hue-rotate'; amount: number; digits: number };
type Adjustments = Pick<PhotoEdit, 'brightness' | 'contrast' | 'saturation' | 'warmth'>;

/** The CSS filters that make the brightness, contrast, saturation and warmth adjustments, in order. */
function filterSteps(edit: Adjustments): FilterStep[] {
  const steps: FilterStep[] = [];
  const add = (fn: FilterStep['fn'], amount: number, digits = 3) => steps.push({ fn, amount: Number(amount.toFixed(digits)), digits });
  const b = edit.brightness ?? 0;
  const c = edit.contrast ?? 0;
  const s = edit.saturation ?? 0;
  const w = edit.warmth ?? 0;
  if (b !== 0) add('brightness', 1 + b * 0.006);
  if (c !== 0) add('contrast', 1 + c * 0.006);
  if (s !== 0) add('saturate', Math.max(0, 1 + s * 0.01));
  if (w > 0) {
    add('sepia', w * 0.0035);
    add('saturate', 1 + w * 0.003);
  } else if (w < 0) {
    add('hue-rotate', w * 0.14, 2);
    add('saturate', 1 - w * 0.0015);
  }
  return steps;
}

/** CSS/Canvas 2D `filter` string for brightness, contrast, saturation and warmth adjustments. */
export function photoEditFilter(edit: Adjustments): string {
  return filterSteps(edit).map(({ fn, amount, digits }) => `${fn}(${amount.toFixed(digits)}${fn === 'hue-rotate' ? 'deg' : ''})`).join(' ') || 'none';
}

/** Each filter as the Filter Effects spec has it: what red, green and blue each become, and what's added. */
function stepMatrix({ fn, amount: k }: FilterStep): { m: number[]; add: number } {
  if (fn === 'brightness') return { m: [k, 0, 0, 0, k, 0, 0, 0, k], add: 0 };
  if (fn === 'contrast') return { m: [k, 0, 0, 0, k, 0, 0, 0, k], add: 127.5 * (1 - k) };
  if (fn === 'saturate') {
    const n = 1 - k;
    return { m: [0.213 * n + k, 0.715 * n, 0.072 * n, 0.213 * n, 0.715 * n + k, 0.072 * n, 0.213 * n, 0.715 * n, 0.072 * n + k], add: 0 };
  }
  if (fn === 'sepia') {
    const n = 1 - Math.min(1, k);
    return {
      m: [0.393 + 0.607 * n, 0.769 - 0.769 * n, 0.189 - 0.189 * n, 0.349 - 0.349 * n, 0.686 + 0.314 * n, 0.168 - 0.168 * n, 0.272 - 0.272 * n, 0.534 - 0.534 * n, 0.131 + 0.869 * n],
      add: 0,
    };
  }
  const cos = Math.cos((k * Math.PI) / 180);
  const sin = Math.sin((k * Math.PI) / 180);
  return {
    m: [
      0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928,
      0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.14, 0.072 - cos * 0.072 - sin * 0.283,
      0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072,
    ],
    add: 0,
  };
}

/** Makes the adjustments of `photoEditFilter` in RGBA pixels, for a browser whose canvas has no `filter` (Safari). */
export function adjustPixels(data: Uint8ClampedArray, edit: Adjustments): void {
  const clamp8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
  const steps = filterSteps(edit).map(stepMatrix);
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];
    for (const { m, add } of steps) {
      const nr = clamp8(m[0] * r + m[1] * g + m[2] * b + add);
      const ng = clamp8(m[3] * r + m[4] * g + m[5] * b + add);
      b = clamp8(m[6] * r + m[7] * g + m[8] * b + add);
      r = nr;
      g = ng;
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}
