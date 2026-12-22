import { heicMime, isHeicBytes, isHeicFile, renderHeicToJpeg } from './heic';
import { extractRawPreview, isRawBytes, isRawFile, jpegHasOrientation, rawMime } from './raw';
import type { PreparedPhoto } from './types';

/** Long edge after shrinking. Plenty for a phone or laptop screen, and usually well under 1 MB. */
const MAX_EDGE = 2048;
const QUALITY = 0.85;
const KEEP_AS_IS = ['image/gif', 'image/png', 'image/webp'];
const SERVER_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif']);

function sniffSourceMime(file: Blob, head: Uint8Array): string | undefined {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
  if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) {
    return 'image/webp';
  }
  if (head.length >= 4 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return 'image/gif';
  if (head.length >= 12 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    const brand = String.fromCharCode(head[8], head[9], head[10], head[11]);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return heicMime(file, head) ?? rawMime(file, head) ?? undefined;
}

/** Draws `bitmap` onto a canvas scaled to `MAX_EDGE`, applying EXIF `orientation` (1–8) when given. */
async function drawBitmap(bitmap: ImageBitmap, orientation = 1): Promise<{ blob: Blob; width: number; height: number; source: { width: number; height: number } }> {
  const swapped = orientation >= 5 && orientation <= 8;
  const fullW = swapped ? bitmap.height : bitmap.width;
  const fullH = swapped ? bitmap.width : bitmap.height;
  const scale = Math.min(1, MAX_EDGE / Math.max(fullW, fullH));
  const w = Math.max(1, Math.round(fullW * scale));
  const h = Math.max(1, Math.round(fullH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error("That photo couldn't be prepared.");
    // Standard EXIF orientation transforms when the container carries orientation but the preview JPEG doesn't.
    if (orientation === 2) ctx.setTransform(-1, 0, 0, 1, w, 0);
    else if (orientation === 3) ctx.setTransform(-1, 0, 0, -1, w, h);
    else if (orientation === 4) ctx.setTransform(1, 0, 0, -1, 0, h);
    else if (orientation === 5) ctx.setTransform(0, 1, 1, 0, 0, 0);
    else if (orientation === 6) ctx.setTransform(0, 1, -1, 0, w, 0);
    else if (orientation === 7) ctx.setTransform(0, -1, -1, 0, w, h);
    else if (orientation === 8) ctx.setTransform(0, -1, 1, 0, 0, h);
    ctx.drawImage(bitmap, 0, 0, swapped ? h : w, swapped ? w : h);
  } finally {
    bitmap.close();
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error("That photo couldn't be prepared.");
  return { blob, width: w, height: h, source: { width: fullW, height: fullH } };
}

/**
 * Shrinks a photo on the device before it is saved, so uploads are small and Drive fills slowly.
 * Camera photos are re-encoded as JPEG with the orientation applied; HEIC and HEIF photos that the browser can't
 * decode itself (Chrome, Firefox) are decoded on the device with WASM, and camera RAW files (DNG, CR3, NEF, ARW,
 * RAF…) use their largest embedded JPEG preview for the shown copy while keeping the RAW original. Small GIF, PNG
 * and WebP files keep their format, so animation and transparency survive.
 */
export async function preparePhoto(file: Blob): Promise<PreparedPhoto> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const head = new Uint8Array(await file.slice(0, 96).arrayBuffer());
    if (isHeicFile(file) || isHeicBytes(head)) {
      const { blob, width, height, source } = await renderHeicToJpeg(file, MAX_EDGE, QUALITY);
      return { blob, mime: 'image/jpeg', width, height, source, sourceMime: heicMime(file, head) ?? 'image/heic' };
    }
    if (isRawFile(file) || isRawBytes(head, file)) {
      const preview = extractRawPreview(new Uint8Array(await file.arrayBuffer()));
      if (!preview) throw new Error('That RAW photo has no embedded preview this browser can show.');
      let previewBitmap: ImageBitmap;
      try {
        previewBitmap = await createImageBitmap(new Blob([preview.jpeg as BlobPart], { type: 'image/jpeg' }), { imageOrientation: 'from-image' });
      } catch {
        throw new Error('That RAW photo’s preview couldn’t be read.');
      }
      // Apply the RAW container's orientation only when the preview JPEG has none of its own and wasn't already rotated.
      let orientation = 1;
      let rendered: { blob: Blob; width: number; height: number; source: { width: number; height: number } };
      try {
        if (preview.orientation && preview.orientation > 1 && !jpegHasOrientation(preview.jpeg)) {
          const swaps = preview.orientation >= 5 && preview.orientation <= 8;
          const alreadyRotated =
            swaps && preview.source && ((preview.source.width > preview.source.height && previewBitmap.width < previewBitmap.height) || (preview.source.width < preview.source.height && previewBitmap.width > previewBitmap.height));
          if (!alreadyRotated) orientation = preview.orientation;
        }
        rendered = await drawBitmap(previewBitmap, orientation);
      } catch (err) {
        previewBitmap.close();
        throw err;
      }
      const rawSwaps = !!preview.orientation && preview.orientation >= 5 && preview.orientation <= 8;
      const source = preview.source
        ? { width: rawSwaps ? preview.source.height : preview.source.width, height: rawSwaps ? preview.source.width : preview.source.height }
        : rendered.source;
      return { blob: rendered.blob, mime: 'image/jpeg', width: rendered.width, height: rendered.height, source, sourceMime: rawMime(file, head) ?? 'image/x-dcraw' };
    }
    if (!SERVER_IMAGE_TYPES.has(file.type)) throw new Error("That file isn't an image this browser can read.");
    return { blob: file, mime: file.type, width: null, height: null };
  }
  const { width, height } = bitmap;
  if (KEEP_AS_IS.includes(file.type) && file.size < 2_000_000 && Math.max(width, height) <= MAX_EDGE) {
    bitmap.close();
    return { blob: file, mime: file.type, width, height };
  }
  const rendered = await drawBitmap(bitmap);
  let sourceMime: string | undefined;
  if (!file.type || file.type === 'application/octet-stream') {
    const head = new Uint8Array(await file.slice(0, 96).arrayBuffer());
    sourceMime = sniffSourceMime(file, head);
  }
  return {
    blob: rendered.blob,
    mime: 'image/jpeg',
    width: rendered.width,
    height: rendered.height,
    source: rendered.source,
    ...(sourceMime ? { sourceMime } : {}),
  };
}
