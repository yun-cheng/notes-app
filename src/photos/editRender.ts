import { adjustPixels, editedDimensions, FULL_CROP, normalizeCrop, orientedDimensions, photoEditFilter, type PhotoEdit } from '../domain/photoEdit';
import { isHeicMimeOrName, renderHeicToJpeg } from './heic';
import { isRawMimeOrName } from './raw';

const EDIT_MAX_EDGE = 2400;

/** Decodes a photo Blob (including HEIC via WASM when needed) into an HTMLImageElement ready for canvas drawing. */
export async function loadEditableImage(blob: Blob, name?: string): Promise<HTMLImageElement> {
  let usable = blob;
  const tryDecode = (b: Blob) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const url = URL.createObjectURL(b);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Couldn't decode image"));
      };
      img.src = url;
    });

  try {
    return await tryDecode(usable);
  } catch {
    if (isHeicMimeOrName(blob.type, name)) {
      const rendered = await renderHeicToJpeg(blob, EDIT_MAX_EDGE, 0.94);
      if (rendered) {
        usable = rendered.blob;
        return tryDecode(usable);
      }
    }
    throw new Error("This photo format couldn't be edited in this browser.");
  }
}

/** Whether an original attachment can be used directly as the edit source (skips camera RAW where the preview is used). */
export const canEditFromOriginal = (mime: string, name: string): boolean => !isRawMimeOrName(mime, name) && (mime.startsWith('image/') || isHeicMimeOrName(mime, name));

/** Draws onto `ctx` with an edit's brightness, contrast, saturation and warmth, in browsers without canvas filters too. */
export function drawAdjusted(ctx: CanvasRenderingContext2D, edit: PhotoEdit, draw: () => void): void {
  const filter = photoEditFilter(edit);
  const native = typeof ctx.filter === 'string';
  if (native) ctx.filter = filter;
  draw();
  if (native || filter === 'none') return;
  const pixels = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
  adjustPixels(pixels.data, edit);
  ctx.putImageData(pixels, 0, 0);
}

/**
 * Renders a non-destructive `PhotoEdit` from an untouched `HTMLImageElement` into a fresh JPEG Blob
 * (with zero EXIF/GPS metadata), applying rotation, horizontal flip, crop, and brightness/contrast/saturation/warmth.
 */
export async function renderEditedPhoto(img: HTMLImageElement, edit: PhotoEdit, maxEdge = EDIT_MAX_EDGE): Promise<{ blob: Blob; width: number; height: number }> {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const oriented = orientedDimensions(srcW, srcH, edit.rotate);
  const crop = normalizeCrop(edit.crop) ?? FULL_CROP;
  const out = editedDimensions(srcW, srcH, edit, maxEdge);

  // Step 1: orient (rotate + flip) into a working canvas sized at most to preserve full crop resolution.
  const scale = Math.min(1, out.width / Math.max(1, oriented.width * crop.w));
  const workW = Math.max(1, Math.round(oriented.width * scale));
  const workH = Math.max(1, Math.round(oriented.height * scale));
  const work = document.createElement('canvas');
  work.width = workW;
  work.height = workH;
  const wctx = work.getContext('2d');
  if (!wctx) throw new Error('Canvas unavailable');

  wctx.save();
  wctx.translate(workW / 2, workH / 2);
  if (edit.flipH) wctx.scale(-1, 1);
  if (edit.rotate) wctx.rotate((edit.rotate * Math.PI) / 180);
  const drawW = edit.rotate === 90 || edit.rotate === 270 ? workH : workW;
  const drawH = edit.rotate === 90 || edit.rotate === 270 ? workW : workH;
  wctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  wctx.restore();

  // Step 2: crop and apply color adjustments onto the final output canvas.
  const canvas = document.createElement('canvas');
  canvas.width = out.width;
  canvas.height = out.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');

  drawAdjusted(ctx, edit, () => ctx.drawImage(work, crop.x * workW, crop.y * workH, crop.w * workW, crop.h * workH, 0, 0, out.width, out.height));

  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode edited photo."))), 'image/jpeg', 0.9),
  );
  return { blob, width: out.width, height: out.height };
}
