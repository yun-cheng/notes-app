/** Decoding a HEIC or HEIF photo: the work itself, as the worker or the page does it (`heic.ts`). */

interface HeifImage {
  get_width(): number;
  get_height(): number;
  is_primary(): boolean;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, cb: (out: unknown) => void): void;
  free(): void;
}

interface LibHeif {
  HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] };
}

interface DecodedPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface RenderedHeic {
  blob: Blob;
  width: number;
  height: number;
  source: { width: number; height: number };
}

let libPromise: Promise<LibHeif> | null = null;

async function loadLibHeif(): Promise<LibHeif> {
  if (!libPromise) {
    libPromise = (async () => {
      // Loaded lazily: the WASM asset stays out of the initial bundle and is fetched only when a HEIC is decoded.
      const [{ default: init }, { default: wasmUrl }] = await Promise.all([
        import('libheif-js/libheif-wasm/libheif.js') as unknown as Promise<{ default: (opts?: { wasmBinary?: ArrayBuffer }) => LibHeif }>,
        import('libheif-js/libheif-wasm/libheif.wasm?url'),
      ]);
      // A page or a worker.
      if (typeof location !== 'undefined') {
        const res = await fetch(wasmUrl);
        if (!res.ok) throw new Error(`Couldn’t load the HEIC decoder (${res.status}).`);
        return init({ wasmBinary: await res.arrayBuffer() });
      }
      // In Node (unit tests), libheif resolves its sibling .wasm file on disk.
      return init();
    })().catch((err) => {
      libPromise = null;
      throw err;
    });
  }
  return libPromise;
}

const MAX_HEIC_DIM = 16_384;
const MAX_HEIC_PIXELS = 64_000_000;

/** Decodes the primary picture of a HEIC or HEIF file into RGBA pixels, freeing every WASM image handle after. */
export async function decodeHeicPixels(bytes: Uint8Array): Promise<DecodedPixels> {
  const lib = await loadLibHeif();
  const decoder = new lib.HeifDecoder();
  const images = decoder.decode(bytes);
  if (!images.length) throw new Error('That HEIC photo couldn’t be read.');
  try {
    const primary = images.find((img) => img.is_primary()) ?? images[0];
    const width = primary.get_width();
    const height = primary.get_height();
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > MAX_HEIC_DIM || height > MAX_HEIC_DIM || width * height > MAX_HEIC_PIXELS) {
      throw new Error('That HEIC photo couldn’t be read.');
    }
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => {
      primary.display({ data, width, height }, (out) => {
        if (!out) reject(new Error('That HEIC photo couldn’t be decoded.'));
        else resolve();
      });
    });
    return { width, height, data };
  } finally {
    for (const img of images) img.free();
  }
}

function canvasOf(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  return typeof document === 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
}

const drawOn = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('That HEIC photo couldn’t be prepared.');
  return ctx;
};

/** See `renderHeicToJpeg`. */
export async function renderHeic(file: Blob, maxEdge: number | null, quality: number): Promise<RenderedHeic> {
  const { width, height, data } = await decodeHeicPixels(new Uint8Array(await file.arrayBuffer()));
  const full = canvasOf(width, height);
  let out: HTMLCanvasElement | OffscreenCanvas = full;
  try {
    // Its own buffer, not a copy: a 48-megapixel photo's is 190 MB.
    drawOn(full).putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);

    const scale = maxEdge ? Math.min(1, maxEdge / Math.max(width, height)) : 1;
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (scale < 1) {
      out = canvasOf(w, h);
      drawOn(out).drawImage(full, 0, 0, w, h);
      full.width = 0;
      full.height = 0;
    }
    const blob =
      'convertToBlob' in out
        ? await out.convertToBlob({ type: 'image/jpeg', quality })
        : await new Promise<Blob | null>((resolve) => (out as HTMLCanvasElement).toBlob(resolve, 'image/jpeg', quality));
    if (!blob) throw new Error('That HEIC photo couldn’t be prepared.');
    return { blob, width: w, height: h, source: { width, height } };
  } finally {
    full.width = 0;
    full.height = 0;
    if (out !== full) {
      out.width = 0;
      out.height = 0;
    }
  }
}
