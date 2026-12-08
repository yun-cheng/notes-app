/**
 * Decoding HEIC and HEIF photos on the device, for browsers that can't (Chrome, Firefox; Safari decodes them on its
 * own). `libheif-js` and its WASM binary are loaded only the first time a HEIC is decoded, so they cost nothing for
 * everyone else. It's done in a worker (`heic.worker.ts`), as a photo takes a second or more and would freeze the page.
 */

import { renderHeic, type RenderedHeic } from './heicDecode';
import type { HeicAnswer, HeicJob } from './heic.worker';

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

/** The worker didn't start, or died: not the photo's fault. */
class NoWorker extends Error {}

/** Let go of when it's had nothing to do this long, with the memory its WASM took. */
const IDLE_MS = 30_000;
let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let jobs = 0;
const waiting = new Map<number, { resolve: (done: RenderedHeic) => void; reject: (err: Error) => void }>();

function stopWorker() {
  worker?.terminate();
  worker = null;
  for (const job of waiting.values()) job.reject(new NoWorker());
  waiting.clear();
}

function inWorker(file: Blob, maxEdge: number | null, quality: number): Promise<RenderedHeic> {
  clearTimeout(idle);
  if (!worker) {
    worker = new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module' });
    worker.onerror = stopWorker;
    worker.onmessage = ({ data }: MessageEvent<HeicAnswer>) => {
      const job = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.done) job?.resolve(data.done);
      else job?.reject(new Error(data.error));
      if (!waiting.size) idle = setTimeout(stopWorker, IDLE_MS);
    };
  }
  const id = ++jobs;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker!.postMessage({ id, file, maxEdge, quality } satisfies HeicJob);
  });
}

/**
 * Decodes a HEIC or HEIF photo and writes a JPEG (shrunk to `maxEdge` on its longer side when given, else full size)
 * along with its original pixel dimensions. Here, on the page, where a worker can't.
 */
export async function renderHeicToJpeg(file: Blob, maxEdge: number | null, quality: number): Promise<RenderedHeic> {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return renderHeic(file, maxEdge, quality);
  try {
    return await inWorker(file, maxEdge, quality);
  } catch (err) {
    if (err instanceof NoWorker) return renderHeic(file, maxEdge, quality);
    throw err;
  }
}
