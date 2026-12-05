import { readMoov, type VideoMeta } from '../domain/videoMeta';
import type { PlacePatch } from '../domain/exifPlace';

/** The largest movie header read: a phone's is a few hundred KB; a longer one isn't a phone's, or is broken. */
const MAX_MOOV = 64 * 1024 * 1024;

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

/**
 * What a video says of itself (`readMoov`), reading only its boxes' headers and its movie header, wherever that is in
 * the file, so a gigabyte's video isn't read whole. Nothing for a file that isn't a QuickTime or MP4 one.
 */
export async function readVideoMeta(blob: Blob): Promise<VideoMeta> {
  let at = 0;
  for (let n = 0; n < 64 && at + 8 <= blob.size; n++) {
    const head = await bytesOf(blob.slice(at, at + 16));
    let size = u32(head, 0);
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    if (n === 0 && type !== 'ftyp' && type !== 'moov' && type !== 'wide' && type !== 'free' && type !== 'mdat') break;
    if (size === 1) size = u32(head, 8) * 2 ** 32 + u32(head, 12);
    else if (size === 0) size = blob.size - at;
    if (size < 8 || at + size > blob.size) break;
    if (type === 'moov') return size <= MAX_MOOV ? readMoov(await bytesOf(blob.slice(at, at + size)), at) : { placeBytes: [] };
    at += size;
  }
  return { placeBytes: [] };
}

/**
 * The video with the bytes saying where it was shot blanked, made of slices of it, so nothing is copied; and what
 * they were, to put back for whoever added it (`PhotoPlaces.restore`).
 */
export async function blankVideoPlace(blob: Blob, ranges: readonly [number, number][]): Promise<{ blob: Blob; patch: PlacePatch }> {
  const sorted = [...ranges].filter(([at, length]) => length > 0 && at >= 0 && at + length <= blob.size).sort((a, b) => a[0] - b[0]);
  const parts: BlobPart[] = [];
  const patch: PlacePatch = [];
  let from = 0;
  for (const [at, length] of sorted) {
    if (at < from) continue;
    parts.push(blob.slice(from, at));
    patch.push([at, await bytesOf(blob.slice(at, at + length))]);
    parts.push(new Uint8Array(length).fill(0x20));
    from = at + length;
  }
  parts.push(blob.slice(from));
  return { blob: new Blob(parts, { type: blob.type }), patch };
}
