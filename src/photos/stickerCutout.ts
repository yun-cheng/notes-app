/**
 * On-device photo-to-sticker cutout & renderer (since 2026-12-11): turns any photo into a crisp 512×512 transparent
 * WebP sticker completely offline, with edge flood-fill background cutout, rounded/circle shapes, optional white
 * die-cut sticker border, and optional top/bottom caption text.
 */

export type StickerShape = 'cutout' | 'rounded' | 'circle' | 'original';

export interface StickerRenderOptions {
  shape: StickerShape;
  /** Color distance tolerance (0–100) for edge flood-fill background removal when `shape === 'cutout'`. */
  tolerance: number;
  /** Draws a classic white die-cut outline around opaque pixels. */
  border: boolean;
  /** Optional text overlay baked into the sticker. */
  caption: string;
  captionPos: 'bottom' | 'top';
}

export const STICKER_SIZE = 512;

/**
 * Flood-fills from all image edges to make background pixels transparent in place.
 * Uses the median border color + local neighbor continuity so subject interiors of a similar shade stay intact,
 * and softens a 1px fringe along the cutout edge.
 */
export function removeEdgeBackground(data: Uint8ClampedArray, width: number, height: number, tolerance: number): void {
  if (width <= 2 || height <= 2) return;
  const total = width * height;
  // Sample perimeter pixels to find the dominant background color.
  const samplesR: number[] = [];
  const samplesG: number[] = [];
  const samplesB: number[] = [];
  const pushSample = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    if (data[i + 3] < 20) return;
    samplesR.push(data[i]);
    samplesG.push(data[i + 1]);
    samplesB.push(data[i + 2]);
  };
  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    pushSample(x, 0);
    pushSample(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    pushSample(0, y);
    pushSample(width - 1, y);
  }
  if (!samplesR.length) return;
  const median = (arr: number[]) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  };
  const bgR = median(samplesR);
  const bgG = median(samplesG);
  const bgB = median(samplesB);

  // Map 0..100 slider to Euclidean RGB distance squared (max distance ~441; useful range ~18..175).
  const maxDist = 16 + (Math.max(0, Math.min(100, tolerance)) / 100) * 165;
  const maxDistSq = maxDist * maxDist;
  const edgeStepSq = Math.max(25 * 25, maxDistSq * 0.45);

  const visited = new Uint8Array(total);
  const bgMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const distSqToBg = (idx: number) => {
    const i = idx * 4;
    const dr = data[i] - bgR;
    const dg = data[i + 1] - bgG;
    const db = data[i + 2] - bgB;
    return dr * dr + dg * dg + db * db;
  };

  const enqueue = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    const i = idx * 4;
    if (data[i + 3] < 20 || distSqToBg(idx) <= maxDistSq) {
      visited[idx] = 1;
      bgMask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }

  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % width;
    const cy = (cur - cx) / width;
    const ci = cur * 4;
    const cr = data[ci];
    const cg = data[ci + 1];
    const cb = data[ci + 2];

    const check = (nx: number, ny: number) => {
      const nIdx = ny * width + nx;
      if (visited[nIdx]) return;
      const ni = nIdx * 4;
      if (data[ni + 3] < 20) {
        visited[nIdx] = 1;
        bgMask[nIdx] = 1;
        queue[tail++] = nIdx;
        return;
      }
      const dBg = distSqToBg(nIdx);
      const dr = data[ni] - cr;
      const dg = data[ni + 1] - cg;
      const db = data[ni + 2] - cb;
      const dStep = dr * dr + dg * dg + db * db;
      if (dBg <= maxDistSq && dStep <= edgeStepSq) {
        visited[nIdx] = 1;
        bgMask[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    };

    if (cx > 0) check(cx - 1, cy);
    if (cx + 1 < width) check(cx + 1, cy);
    if (cy > 0) check(cx, cy - 1);
    if (cy + 1 < height) check(cx, cy + 1);
  }

  for (let idx = 0; idx < total; idx++) {
    if (bgMask[idx]) data[idx * 4 + 3] = 0;
  }

  // Soften 1px fringe bordering the removed background so edges look smooth instead of jagged.
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (bgMask[idx] || data[idx * 4 + 3] === 0) continue;
      const bgNeighbors =
        bgMask[idx - 1] + bgMask[idx + 1] + bgMask[idx - width] + bgMask[idx + width];
      if (bgNeighbors > 0) {
        data[idx * 4 + 3] = Math.round(data[idx * 4 + 3] * (bgNeighbors >= 3 ? 0.35 : 0.72));
      }
    }
  }
}

/** Draws a sticker preview (or final export) onto `canvas` at `size × size`. */
export function drawStickerCanvas(
  canvas: HTMLCanvasElement,
  image: CanvasImageSource & { width: number; height: number },
  opts: StickerRenderOptions,
  size = STICKER_SIZE,
): void {
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);

  const pad = opts.border ? Math.round(size * 0.06) : Math.round(size * 0.02);
  const avail = size - pad * 2;
  const imgW = image.width || size;
  const imgH = image.height || size;

  // Render subject onto an offscreen work canvas first so cutout + border compose cleanly.
  const work = document.createElement('canvas');
  work.width = size;
  work.height = size;
  const wctx = work.getContext('2d')!;

  if (opts.shape === 'circle' || opts.shape === 'rounded') {
    const scale = Math.max(avail / imgW, avail / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = (size - dw) / 2;
    const dy = (size - dh) / 2;
    wctx.save();
    wctx.beginPath();
    if (opts.shape === 'circle') {
      wctx.arc(size / 2, size / 2, avail / 2, 0, Math.PI * 2);
    } else {
      const r = Math.round(avail * 0.18);
      wctx.roundRect(pad, pad, avail, avail, r);
    }
    wctx.clip();
    wctx.drawImage(image, dx, dy, dw, dh);
    wctx.restore();
  } else {
    const scale = Math.min(avail / imgW, avail / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = (size - dw) / 2;
    const dy = (size - dh) / 2;
    wctx.drawImage(image, dx, dy, dw, dh);
    if (opts.shape === 'cutout') {
      const imgData = wctx.getImageData(0, 0, size, size);
      removeEdgeBackground(imgData.data, size, size, opts.tolerance);
      wctx.putImageData(imgData, 0, 0);
    }
  }

  // Optional white die-cut sticker outline around opaque silhouette.
  if (opts.border) {
    const silhouette = document.createElement('canvas');
    silhouette.width = size;
    silhouette.height = size;
    const sctx = silhouette.getContext('2d')!;
    sctx.drawImage(work, 0, 0);
    sctx.globalCompositeOperation = 'source-in';
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, size, size);

    const radius = Math.max(4, Math.round(size * 0.028));
    const steps = 16;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.22)';
    ctx.shadowBlur = Math.round(size * 0.016);
    for (let i = 0; i < steps; i++) {
      const angle = (i / steps) * Math.PI * 2;
      ctx.drawImage(silhouette, Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
    ctx.restore();
  }

  ctx.drawImage(work, 0, 0);

  // Optional bold sticker caption text with crisp dark stroke.
  const caption = opts.caption.trim();
  if (caption) {
    ctx.save();
    const maxWidth = size * 0.88;
    let fontSize = Math.round(size * 0.125);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    while (fontSize > 22) {
      ctx.font = `800 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      if (ctx.measureText(caption).width <= maxWidth) break;
      fontSize -= 2;
    }
    const y = opts.captionPos === 'top' ? Math.round(size * 0.14) : Math.round(size * 0.86);
    ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.2));
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillStyle = '#ffffff';
    ctx.strokeText(caption, size / 2, y, maxWidth);
    ctx.fillText(caption, size / 2, y, maxWidth);
    ctx.restore();
  }
}

/** Encodes a rendered sticker canvas to a 512×512 transparent WebP (or PNG fallback). */
export async function exportStickerBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.92));
  if (webp && webp.type === 'image/webp') return webp;
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (png) return png;
  throw new Error('Could not export sticker image.');
}
