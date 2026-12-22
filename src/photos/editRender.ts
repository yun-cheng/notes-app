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

  // Draw directly onto the bounded output canvas (`<= maxEdge`) so small crops of 48+ MP photos never allocate
  // an intermediate full-resolution working canvas (which exceeds iOS Safari's 16.7 MP canvas limit).
  const canvas = document.createElement('canvas');
  canvas.width = out.width;
  canvas.height = out.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');

    drawAdjusted(ctx, edit, () => {
      ctx.save();
      ctx.scale(out.width / Math.max(1, oriented.width * crop.w), out.height / Math.max(1, oriented.height * crop.h));
      ctx.translate(-crop.x * oriented.width, -crop.y * oriented.height);
      ctx.translate(oriented.width / 2, oriented.height / 2);
      if (edit.flipH) ctx.scale(-1, 1);
      if (edit.rotate) ctx.rotate((edit.rotate * Math.PI) / 180);
      ctx.drawImage(img, -srcW / 2, -srcH / 2, srcW, srcH);
      ctx.restore();
    });

    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode edited photo."))), 'image/jpeg', 0.9),
    );
    return { blob, width: out.width, height: out.height };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
