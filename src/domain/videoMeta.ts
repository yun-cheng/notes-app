import type { PhotoCamera } from './content';

/**
 * What a video's file says of itself (since 2026-12-06), from its QuickTime or MP4 boxes: when it was shot, on what,
 * and where, and the exact bytes that say where, to blank for those who aren't to see it. Phones keep these in the
 * movie's header box (`moov`): an iPhone in its metadata keys (`com.apple.quicktime.location.ISO6709`, `.make`,
 * `.model`, `.creationdate`), Android in the user data's `©xyz`. A video can be a gigabyte, and its `moov` at its end,
 * so only the boxes' headers and the `moov` itself are read (`readVideoMeta` in `src/photos/videoMeta.ts`).
 */
export interface VideoMeta {
  taken?: string;
  camera?: PhotoCamera;
  place?: { lat: number; lng: number };
  /** Where in the file the bytes saying where it was shot are: offset and length, from the file's start. */
  placeBytes: [number, number][];
}

const fourcc = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

interface Box {
  type: string;
  /** Where its contents start and it ends, in `b`. */
  body: number;
  end: number;
}

function boxes(b: Uint8Array, start: number, end: number): Box[] {
  const found: Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    let size = u32(b, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) break;
      size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12);
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header || at + size > end) break;
    found.push({ type: fourcc(b, at + 4), body: at + header, end: at + size });
    at += size;
  }
  return found;
}

/** "+34.9671+135.7727+012.345/", as ISO 6709 has it; undefined for anything else, or 0, 0. */
export function iso6709(text: string): { lat: number; lng: number } | undefined {
  const m = /^\s*([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)/.exec(text);
  if (!m) return undefined;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return undefined;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

/** "2024-05-03T14:22:10+0900" as `2024-05-03T14:22:10+09:00`, the photos' way; undefined for anything else. */
export function videoTaken(text: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/.exec(text.trim());
  if (!m || m[1] === '0000') return undefined;
  const zone = m[7] ? (m[7] === 'Z' ? 'Z' : `${m[7].slice(0, 3)}:${m[7].slice(-2)}`) : '';
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${zone}`;
}

const text = (b: Uint8Array, start: number, end: number) => new TextDecoder().decode(b.subarray(start, end)).replace(/\0+$/, '').trim();

/**
 * What the movie's header box says, `moov` its bytes and `base` where they start in the file, so the bytes saying
 * where it was shot are named by their place in the file.
 */
export function readMoov(moov: Uint8Array, base: number): VideoMeta {
  const meta: VideoMeta = { placeBytes: [] };
  const camera: PhotoCamera = {};
  const top = boxes(moov, 8, moov.length);
  // Its own creation time, in UTC: the fallback when nothing says the local time.
  const mvhd = top.find((x) => x.type === 'mvhd');
  let utc: string | undefined;
  if (mvhd) {
    const v = moov[mvhd.body];
    const seconds = v === 1 ? u32(moov, mvhd.body + 4) * 2 ** 32 + u32(moov, mvhd.body + 8) : u32(moov, mvhd.body + 4);
    // Seconds since 1904; none is unset.
    if (seconds > 0) utc = new Date((seconds - 2_082_844_800) * 1000).toISOString().slice(0, 19) + 'Z';
  }
  const visit = (list: Box[]) => {
    for (const x of list) {
      if (x.type === 'udta') visit(boxes(moov, x.body, x.end));
      else if (x.type === '©xyz' && x.body + 4 <= x.end) {
        // A string with its length and language first.
        const length = u16(moov, x.body);
        const start = x.body + 4;
        const end = Math.min(x.end, start + length);
        meta.place ??= iso6709(text(moov, start, end));
        meta.placeBytes.push([base + start, end - start]);
      } else if (x.type === 'loci' && x.body + 6 < x.end) {
        // 3GPP's place, as older Androids write it: its name and coordinates, after its version and language.
        meta.placeBytes.push([base + x.body + 6, x.end - x.body - 6]);
      } else if (x.type === '©mak') camera.make ??= text(moov, x.body + 4, x.end) || undefined;
      else if (x.type === '©mod') camera.model ??= text(moov, x.body + 4, x.end) || undefined;
      else if (x.type === 'meta') readKeys(x);
    }
  };
  /** QuickTime's metadata: key names (`keys`) and their values (`ilst`), the latter's items numbered by key. */
  const readKeys = (box: Box) => {
    // QuickTime's isn't a full box, ISO's is: its contents start 4 bytes on.
    const start = fourcc(moov, box.body + 4) === 'hdlr' ? box.body : box.body + 4;
    const inner = boxes(moov, start, box.end);
    const keys = inner.find((x) => x.type === 'keys');
    const ilst = inner.find((x) => x.type === 'ilst');
    if (!keys || !ilst) return;
    const names: string[] = [];
    for (const k of boxes(moov, keys.body + 8, keys.end)) names.push(text(moov, k.body, k.end));
    for (const item of boxes(moov, ilst.body, ilst.end)) {
      const name = names[u32(moov, item.body - 4) - 1];
      const data = boxes(moov, item.body, item.end).find((x) => x.type === 'data');
      if (!name || !data) continue;
      // The value, after its type and locale.
      const from = data.body + 8;
      const value = text(moov, from, data.end);
      // Where, and what else it says of there (its name, its accuracy).
      if (name.startsWith('com.apple.quicktime.location.')) {
        if (name.endsWith('.ISO6709')) meta.place ??= iso6709(value);
        meta.placeBytes.push([base + from, data.end - from]);
      } else if (name === 'com.apple.quicktime.make') camera.make = value || camera.make;
      else if (name === 'com.apple.quicktime.model') camera.model = value || camera.model;
      else if (name === 'com.apple.quicktime.creationdate') meta.taken = videoTaken(value) ?? meta.taken;
    }
  };
  visit(top);
  meta.taken ??= utc;
  if (camera.make || camera.model) meta.camera = camera;
  return meta;
}

/** The largest movie header read: a phone's is a few hundred KB, an hour's a few MB. */
export const MAX_MOOV = 64 * 1024 * 1024;
const FIRST_BOXES = new Set(['ftyp', 'moov', 'wide', 'free', 'skip', 'mdat', 'pnot']);

/**
 * What a video of `size` bytes says of itself (`readMoov`), reading only its boxes' headers and its movie header with
 * `read`, wherever that is in the file, so a gigabyte isn't read whole. `unread` when it's a movie whose header
 * couldn't be found, or is too big to read: whether it says where is then not known.
 */
export async function movieMeta(size: number, read: (from: number, to: number) => Promise<Uint8Array>, { boxes: most = 1024, largest = MAX_MOOV } = {}): Promise<VideoMeta & { unread?: boolean }> {
  let at = 0;
  for (let n = 0; n < most && at + 8 <= size; n++) {
    const head = await read(at, Math.min(size, at + 16));
    let length = u32(head, 0);
    const type = fourcc(head, 4);
    if (n === 0 && !FIRST_BOXES.has(type)) return { placeBytes: [] };
    if (length === 1) length = u32(head, 8) * 2 ** 32 + u32(head, 12);
    else if (length === 0) length = size - at;
    if (length < 8 || at + length > size) break;
    if (type === 'moov') return length <= largest ? readMoov(await read(at, at + length), at) : { placeBytes: [], unread: true };
    at += length;
  }
  return { placeBytes: [], unread: true };
}

/** The bytes saying where a clip inside another file was shot (a motion photo's), from where the clip starts in it. */
export function clipPlaceBytes(b: Uint8Array, start: number): [number, number][] {
  const found: [number, number][] = [];
  for (const x of boxes(b, start, b.length)) if (x.type === 'moov') found.push(...readMoov(b.subarray(x.body - 8, x.end), x.body - 8).placeBytes);
  return found;
}
