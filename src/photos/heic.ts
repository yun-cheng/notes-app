/**
 * Decoding HEIC and HEIF photos on the device, for browsers that can't (Chrome, Firefox; Safari decodes them on its
 * own). `libheif-js` and its WASM binary are loaded only the first time a HEIC is decoded, so they cost nothing for
 * everyone else.
 */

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

const HEIC_MIME = /^image\/hei[cf](-sequence)?$/i;
const HEIC_EXT = /\.hei[cf]$/i;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
const HEIF_BRANDS = new Set(['mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

const fourcc = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** Whether a MIME type or file name says the file is a HEIC or HEIF picture. */
export function isHeicMimeOrName(mime?: string | null, name?: string | null): boolean {
  return (!!mime && HEIC_MIME.test(mime.split(';')[0].trim())) || (!!name && HEIC_EXT.test(name));
}

/** Whether a picked, pasted or dropped file looks like a HEIC or HEIF picture by its type or name. */
export function isHeicFile(file: Blob): boolean {
  return isHeicMimeOrName(file.type, file instanceof File ? file.name : undefined);
}

/**
 * Whether the start of a file is an ISO BMFF container with a HEIC or HEIF brand (not AVIF, which shares `mif1`).
 * Used when the browser leaves a file's type blank or calls it `application/octet-stream`.
 */
export function isHeicBytes(bytes: Uint8Array): boolean {
  return heicMimeFromBytes(bytes) !== null;
}

function heicMimeFromBytes(bytes: Uint8Array): 'image/heic' | 'image/heif' | null {
  if (bytes.length < 12 || fourcc(bytes, 4) !== 'ftyp') return null;
  const boxSize = ((bytes[0] << 24) >>> 0) + ((bytes[1] << 16) | (bytes[2] << 8) | bytes[3]);
  const end = Math.min(bytes.length, boxSize >= 12 ? boxSize : bytes.length);
  const major = fourcc(bytes, 8);
  if (AVIF_BRANDS.has(major)) return null;
  if (HEIC_BRANDS.has(major)) return 'image/heic';
  let sawHeif = HEIF_BRANDS.has(major);
  for (let at = 16; at + 4 <= end; at += 4) {
    const brand = fourcc(bytes, at);
    if (HEIC_BRANDS.has(brand)) return 'image/heic';
    if (HEIF_BRANDS.has(brand)) sawHeif = true;
    if (AVIF_BRANDS.has(brand)) return null;
  }
  return sawHeif ? 'image/heif' : null;
}

/** The HEIC or HEIF MIME type for a file, from its bytes, type or name; null if it isn't one. */
export function heicMime(file: Blob, head?: Uint8Array): 'image/heic' | 'image/heif' | null {
  const fromBytes = head ? heicMimeFromBytes(head) : null;
  if (fromBytes) return fromBytes;
  const mime = file.type.split(';')[0].trim().toLowerCase();
  if (mime === 'image/heif' || mime === 'image/heif-sequence') return 'image/heif';
  if (mime === 'image/heic' || mime === 'image/heic-sequence') return 'image/heic';
  if (file instanceof File) {
    if (/\.heif$/i.test(file.name)) return 'image/heif';
    if (/\.heic$/i.test(file.name)) return 'image/heic';
  }
  return null;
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
      if (typeof window !== 'undefined' && typeof fetch === 'function') {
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
    if (!width || !height) throw new Error('That HEIC photo couldn’t be read.');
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

/**
 * Decodes a HEIC or HEIF photo and writes a JPEG (shrunk to `maxEdge` on its longer side when given, else full size)
 * along with its original pixel dimensions.
 */
export async function renderHeicToJpeg(
  file: Blob,
  maxEdge: number | null,
  quality: number,
): Promise<{ blob: Blob; width: number; height: number; source: { width: number; height: number } }> {
  const { width, height, data } = await decodeHeicPixels(new Uint8Array(await file.arrayBuffer()));
  const full = document.createElement('canvas');
  full.width = width;
  full.height = height;
  const ctx = full.getContext('2d')!;
  const frame = ctx.createImageData(width, height);
  frame.data.set(data);
  ctx.putImageData(frame, 0, 0);

  const scale = maxEdge ? Math.min(1, maxEdge / Math.max(width, height)) : 1;
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  let out = full;
  if (scale < 1) {
    out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d')!.drawImage(full, 0, 0, w, h);
    full.width = 0;
    full.height = 0;
  }
  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/jpeg', quality));
  out.width = 0;
  out.height = 0;
  if (!blob) throw new Error('That HEIC photo couldn’t be prepared.');
  return { blob, width: w, height: h, source: { width, height } };
}
