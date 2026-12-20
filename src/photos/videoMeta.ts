import { movieMeta, type VideoMeta } from '../domain/videoMeta';
import type { PlacePatch } from '../domain/exifPlace';

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

/** What a video says of itself, its file read only where that is (`movieMeta`), preserving `unread` for fail-closed privacy checks. */
export const readVideoMeta = (blob: Blob): Promise<VideoMeta & { unread?: boolean }> =>
  movieMeta(blob.size, (from, to) => bytesOf(blob.slice(from, to)));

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
