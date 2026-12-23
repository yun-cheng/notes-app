/**
 * Where a photo was taken, as its file says it, taken out of the file's bytes in place (since 2026-12-05): the EXIF
 * GPS directory emptied and XMP's GPS fields blanked, every length and offset kept, the picture untouched. Plain
 * bytes, so the app does it before a photo leaves the device and the server as it sends an original on to someone
 * its space doesn't show where photos were taken. What was changed is kept as a patch, to put it back for the person
 * who took it (`applyPatch`).
 */

import { clipPlaceBytes } from './videoMeta';
import { crc32 } from './zip';

/** Bytes changed, by where they were: a run starting at `at`, as it was. */
export type PlacePatch = [at: number, was: Uint8Array][];

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const EXIF_HEADER = ascii('Exif\0\0');

function find(bytes: Uint8Array, pattern: number[], from = 0, to = bytes.length): number {
  const first = pattern[0];
  outer: for (let i = bytes.indexOf(first, from); i !== -1 && i <= to - pattern.length; i = bytes.indexOf(first, i + 1)) {
    for (let j = 1; j < pattern.length; j++) if (bytes[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
}

/** Where a file keeps what it says of itself, as spans of its bytes. */
type Regions = [start: number, end: number][];

const fourcc = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);
const uint = (b: Uint8Array, at: number, size: number) => (size === 0 ? 0 : size === 2 ? u16(b, at) : size === 4 ? u32(b, at) : size === 8 ? u32(b, at) * 2 ** 32 + u32(b, at + 4) : NaN);

/** A JPEG's segments before its picture's data, where its EXIF and XMP are; null for one that doesn't read as one. */
function jpegHead(b: Uint8Array, start: number): number | null {
  let at = start + 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return at;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const length = u16(b, at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/**
 * A JPEG's metadata: its head, and the heads of the other pictures it holds that its MPF index lists (an HDR photo's
 * gain map, a camera's second shot), which can say where they were taken too.
 */
function jpegRegions(b: Uint8Array): Regions | null {
  const head = jpegHead(b, 0);
  if (head === null) return null;
  const regions: Regions = [[0, head]];
  const mpf = find(b, ascii('MPF\0'), 0, head);
  if (mpf >= 0 && isTiff(b, mpf + 4)) {
    const t = mpf + 4;
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const little = b[t] === 0x49;
    const ifd = t + view.getUint32(t + 4, little);
    if (ifd < t + 8 || ifd + 2 > b.length) return null;
    const count = view.getUint16(ifd, little);
    if (count > 1024) return null;
    for (let i = 0; i < count; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > b.length) return null;
      if (view.getUint16(e, little) !== 0xb002) continue;
      const entries = t + view.getUint32(e + 8, little);
      const n = Math.floor(view.getUint32(e + 4, little) / 16);
      if (n > 1024 || entries < 0 || entries + n * 16 > b.length) return null;
      for (let k = 1; k < n; k++) {
        const offset = view.getUint32(entries + k * 16 + 8, little);
        if (!offset) continue;
        const at = t + offset;
        const other = at + 2 <= b.length && b[at] === 0xff && b[at + 1] === 0xd8 ? jpegHead(b, at) : null;
        if (other === null) return null;
        regions.push([at, other]);
      }
    }
  }
  return regions;
}

const isPng = (b: Uint8Array) => b.length >= 8 && b[0] === 0x89 && fourcc(b, 1) === 'PNG\r';

/** Whether a PNG chunk carries compressed XMP/EXIF that cannot be stripped in-place without inflating. */
function isCompressedPngMeta(b: Uint8Array, typeStart: number, dataEnd: number): boolean {
  const type = fourcc(b, typeStart);
  if (type !== 'iTXt' && type !== 'zTXt') return false;
  const dataStart = typeStart + 4;
  let nul = dataStart;
  while (nul < dataEnd && b[nul] !== 0) nul++;
  if (nul >= dataEnd) return true;
  const keyword = new TextDecoder('latin1').decode(b.subarray(dataStart, nul)).toLowerCase();
  const isMetaKey =
    keyword === 'xml:com.adobe.xmp' ||
    keyword.includes('xmp') ||
    keyword.includes('exif') ||
    keyword.includes('app1');
  if (!isMetaKey) return false;
  if (type === 'zTXt') return true;
  // iTXt: keyword \0 compressionFlag compressionMethod ...
  if (nul + 1 >= dataEnd) return true;
  return b[nul + 1] !== 0;
}

/** A PNG's chunks that can hold EXIF or XMP (eXIf, and the text chunks), from their type on. */
function pngRegions(b: Uint8Array): Regions | null {
  const regions: Regions = [];
  let at = 8;
  while (at + 12 <= b.length) {
    const length = u32(b, at);
    const type = fourcc(b, at + 4);
    if (at + 12 + length > b.length) return null;
    if (type === 'eXIf' || type === 'iTXt' || type === 'tEXt' || type === 'zTXt') regions.push([at + 4, at + 8 + length]);
    if (type === 'IEND') return regions;
    at += 12 + length;
  }
  return null;
}

/** A WebP's EXIF and XMP chunks, from their type on. */
function webpRegions(b: Uint8Array): Regions | null {
  const regions: Regions = [];
  let at = 12;
  while (at + 8 <= b.length) {
    const type = fourcc(b, at);
    const length = b[at + 4] | (b[at + 5] << 8) | (b[at + 6] << 16) | (b[at + 7] << 24);
    if (length < 0 || at + 8 + length > b.length) return null;
    if (type === 'EXIF' || type === 'XMP ') regions.push([at, at + 8 + length]);
    at += 8 + length + (length & 1);
  }
  return regions;
}

/** An ISO media file's boxes in a span: each one's type, where it starts, where its contents start, and its end. */
function isoBoxes(b: Uint8Array, start: number, end: number): { type: string; start: number; body: number; end: number }[] | null {
  const boxes = [];
  let at = start;
  while (at + 8 <= end) {
    let size = u32(b, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return null;
      size = uint(b, at + 8, 8);
      header = 16;
    } else if (size === 0) size = end - at;
    if (!Number.isSafeInteger(size) || size < header || at + size > end) return null;
    boxes.push({ type: fourcc(b, at + 4), start: at, body: at + header, end: at + size });
    at += size;
  }
  return boxes;
}

/**
 * A HEIC's or AVIF's metadata: its meta box, and the bytes of its Exif and XMP items, wherever its item locations
 * (iloc) put them, in the meta box or among the pictures' data.
 */
function isoRegions(b: Uint8Array): Regions | null {
  const meta = isoBoxes(b, 0, b.length)?.find((x) => x.type === 'meta');
  if (!meta || meta.body + 4 > meta.end) return null;
  const inner = isoBoxes(b, meta.body + 4, meta.end);
  const iinf = inner?.find((x) => x.type === 'iinf');
  const iloc = inner?.find((x) => x.type === 'iloc');
  if (!inner || !iinf || !iloc) return null;
  if (iinf.body + 4 > iinf.end) return null;
  const wanted = new Set<number>();
  const v = b[iinf.body];
  const iinfStart = iinf.body + 4 + (v === 0 ? 2 : 4);
  if (iinfStart > iinf.end) return null;
  const infes = isoBoxes(b, iinfStart, iinf.end);
  if (!infes) return null;
  for (const infe of infes) {
    if (infe.type !== 'infe' || infe.body >= infe.end) continue;
    const version = b[infe.body];
    if (version < 2) continue;
    const minLen = version === 2 ? 12 : 14;
    if (infe.body + minLen > infe.end) return null;
    const id = version === 2 ? u16(b, infe.body + 4) : u32(b, infe.body + 4);
    const type = fourcc(b, infe.body + (version === 2 ? 8 : 10));
    if (type === 'Exif' || type === 'mime') wanted.add(id);
  }
  const regions: Regions = [[meta.start, meta.end]];
  if (iloc.body + 6 > iloc.end) return null;
  const lv = b[iloc.body];
  if (lv > 2) return null;
  let at = iloc.body + 4;
  const offsetSize = b[at] >> 4;
  const lengthSize = b[at] & 15;
  const baseSize = b[at + 1] >> 4;
  const indexSize = lv === 1 || lv === 2 ? b[at + 1] & 15 : 0;
  const validSize = (n: number) => n === 0 || n === 4 || n === 8;
  if (!validSize(offsetSize) || !validSize(lengthSize) || !validSize(baseSize) || !validSize(indexSize)) return null;
  at += 2;
  const countBytes = lv < 2 ? 2 : 4;
  if (at + countBytes > iloc.end) return null;
  const count = lv < 2 ? u16(b, at) : u32(b, at);
  if (count > 65_536) return null;
  at += countBytes;
  const extentBytes = indexSize + offsetSize + lengthSize;
  for (let i = 0; i < count; i++) {
    const itemHead = (lv < 2 ? 2 : 4) + (lv === 1 || lv === 2 ? 2 : 0) + 2 + baseSize + 2;
    if (at + itemHead > iloc.end) return null;
    const id = lv < 2 ? u16(b, at) : u32(b, at);
    at += lv < 2 ? 2 : 4;
    const method = lv === 1 || lv === 2 ? b[at + 1] & 15 : 0;
    if (lv === 1 || lv === 2) at += 2;
    at += 2;
    const base = uint(b, at, baseSize);
    at += baseSize;
    const extents = u16(b, at);
    at += 2;
    if (extentBytes === 0 && extents > 1) return null;
    if (at + extents * extentBytes > iloc.end) return null;
    for (let k = 0; k < extents; k++) {
      at += indexSize;
      const offset = uint(b, at, offsetSize);
      at += offsetSize;
      const length = uint(b, at, lengthSize);
      at += lengthSize;
      if (!wanted.has(id)) continue;
      // Kept in the meta box's own data (idat), which is covered already; anything else isn't read here.
      if (method === 1) continue;
      if (method !== 0 || !Number.isSafeInteger(base + offset + length)) return null;
      regions.push([base + offset, length ? base + offset + length : b.length]);
      if (regions.length > 256) return null;
    }
  }
  return regions.every(([s, e]) => s >= 0 && e <= b.length && s <= e) ? regions : null;
}

/**
 * Where to look for what a file says of itself: only its metadata in a JPEG, PNG, WebP, HEIC or AVIF, which says
 * where that is, so the picture's bytes, nearly all of it, aren't searched (since 2026-12-06); the whole file for any
 * other, or one that doesn't read as it says it is.
 */
function regionsOf(b: Uint8Array): Regions {
  const whole: Regions = [[0, b.length]];
  if (isCr3(b)) return isoBoxes(b, 0, b.length)?.flatMap((x): Regions => (x.type === 'mdat' ? [] : [[x.start, x.end]])) ?? whole;
  if (b[0] === 0xff && b[1] === 0xd8) return jpegRegions(b) ?? whole;
  if (b.length >= 8 && b[0] === 0x89 && fourcc(b, 1) === 'PNG\r') return pngRegions(b) ?? whole;
  if (b.length >= 12 && fourcc(b, 0) === 'RIFF' && fourcc(b, 8) === 'WEBP') return webpRegions(b) ?? whole;
  if (b.length >= 12 && fourcc(b, 4) === 'ftyp') return isoRegions(b) ?? whole;
  return whole;
}

const isTiff = (b: Uint8Array, at: number) =>
  at >= 0 && at + 8 <= b.length && ((b[at] === 0x49 && b[at + 1] === 0x49 && b[at + 2] === 0x2a && b[at + 3] === 0) || (b[at] === 0x4d && b[at + 1] === 0x4d && b[at + 2] === 0 && b[at + 3] === 0x2a));

/** A camera's own TIFF at the start of its RAW file, with a mark of its own: Olympus's ORF, Panasonic's RW2. */
const isRawTiff = (b: Uint8Array) => b.length >= 8 && ['IIRO', 'IIRS', 'MMOR', 'IIU\0'].includes(fourcc(b, 0));

/** Canon's CR3: boxes like a movie's, its EXIF in four of them (CMT1 to CMT4), each a TIFF, the last its GPS alone. */
const isCr3 = (b: Uint8Array) => b.length >= 12 && fourcc(b, 4) === 'ftyp' && fourcc(b, 8) === 'crx ';
function cr3Gps(b: Uint8Array): number[] {
  if (!isCr3(b)) return [];
  return (isoBoxes(b, 0, b.length) ?? [])
    .filter((x) => x.type === 'moov')
    .flatMap((moov) => isoBoxes(b, moov.body, moov.end) ?? [])
    .filter((x) => x.type === 'uuid')
    .flatMap((uuid) => isoBoxes(b, uuid.body + 16, uuid.end) ?? [])
    .filter((x) => x.type === 'CMT4' && isTiff(b, x.body))
    .map((x) => x.body);
}

/**
 * Whether the file is one whose place this knows how to find: a JPEG, PNG, WebP, HEIC, AVIF, CR3, a TIFF or a RAW
 * like one (DNG, NEF, ARW, CR2, ORF, RW2…), Fujifilm's RAF (its EXIF in its JPEG), or a GIF or BMP, which have none.
 */
const known = (b: Uint8Array) =>
  (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && fourcc(b, 1) === 'PNG\r') || ['RIFF', 'GIF8', 'FUJI'].includes(fourcc(b, 0)) || (b[0] === 0x42 && b[1] === 0x4d) || fourcc(b, 4) === 'ftyp' || isTiff(b, 0) || isRawTiff(b);

/**
 * The bytes saying where the clip a motion photo carries was shot (since 2026-12-08): after a JPEG's picture, which
 * says it has one in its XMP or ends as Samsung's do, or in a HEIC's own box for it. Only those files are searched.
 */
function clipBytes(b: Uint8Array, regions: Regions): [number, number][] {
  const starts: number[] = [];
  const ftyps = (from: number, to: number) => {
    for (let i = find(b, ascii('ftyp'), from, to); i !== -1; i = find(b, ascii('ftyp'), i + 4, to)) if (i >= from + 4) starts.push(i - 4);
  };
  if (b[0] === 0xff && b[1] === 0xd8) {
    const head = regions[0][1];
    const says = fourcc(b, b.length - 4) === 'SEFT' || ['MotionPhoto', 'MicroVideo'].some((w) => find(b, ascii(w), 0, head) !== -1);
    if (says) ftyps(head < b.length ? head : 0, b.length);
  } else if (fourcc(b, 4) === 'ftyp' && !isCr3(b)) {
    for (const x of isoBoxes(b, 0, b.length) ?? []) if (x.type === 'mpvd' || x.type === 'sefd') ftyps(x.body, x.end);
  }
  return starts.flatMap((at) => clipPlaceBytes(b, at));
}

/** Where each EXIF block's TIFF starts: at 0 for a TIFF/RAW file itself, after "Exif\0\0" (JPEG, HEIC, AVIF, some WebP), in PNG's eXIf chunk, in WebP's EXIF chunk. */
function tiffStarts(bytes: Uint8Array, regions: Regions): number[] {
  const starts = new Set<number>();
  for (const [from, to] of regions) {
    if (from === 0 && (isTiff(bytes, 0) || isRawTiff(bytes))) starts.add(0);
    for (let i = find(bytes, EXIF_HEADER, from, to); i !== -1; i = find(bytes, EXIF_HEADER, i + 1, to)) if (isTiff(bytes, i + 6)) starts.add(i + 6);
    for (const [tag, skip] of [['eXIf', 4], ['EXIF', 8]] as const)
      for (let i = find(bytes, ascii(tag), from, to); i !== -1; i = find(bytes, ascii(tag), i + 1, to)) if (isTiff(bytes, i + skip)) starts.add(i + skip);
  }
  return [...starts];
}

const SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** A CR3's GPS TIFF's own directory, which is the GPS directory itself. */
function ownDirectory(b: Uint8Array, t: number): { at: number; count: number }[] | false {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  const at = t + view.getUint32(t + 4, little);
  if (at < t + 8 || at + 2 > b.length) return false;
  const count = view.getUint16(at, little);
  return at + 2 + count * 12 <= b.length ? [{ at, count }] : false;
}

const MAX_IFD_WALK = 64;

/** All GPS directories referenced by the TIFF at `t` (across IFD0, IFD1+, duplicate tags, and chained GPS IFDs); false if unreadable. */
function gpsDirs(b: Uint8Array, t: number): { at: number; count: number }[] | false {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  const inside = (at: number, length: number) => at >= t + 8 && at + length <= b.length;
  const seenIfd = new Set<number>();
  const seenGps = new Set<number>();
  const found: { at: number; count: number }[] = [];

  let ifd = t + view.getUint32(t + 4, little);
  for (let steps = 0; steps < MAX_IFD_WALK; steps++) {
    if (!inside(ifd, 2)) return false;
    if (seenIfd.has(ifd)) break;
    seenIfd.add(ifd);
    const count = view.getUint16(ifd, little);
    if (!inside(ifd + 2, count * 12)) return false;
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (view.getUint16(entry, little) !== 0x8825) continue;
      let gps = t + view.getUint32(entry + 8, little);
      for (let gStep = 0; gStep < MAX_IFD_WALK; gStep++) {
        if (!inside(gps, 2)) return false;
        if (seenGps.has(gps)) break;
        seenGps.add(gps);
        const n = view.getUint16(gps, little);
        if (!inside(gps + 2, n * 12)) return false;
        found.push({ at: gps, count: n });
        const nextPtr = gps + 2 + n * 12;
        if (!inside(nextPtr, 4)) break;
        const nextOff = view.getUint32(nextPtr, little);
        if (nextOff === 0) break;
        if (gStep === MAX_IFD_WALK - 1) return false;
        gps = t + nextOff;
      }
    }
    const nextIfdPtr = ifd + 2 + count * 12;
    if (!inside(nextIfdPtr, 4)) break;
    const nextIfdOff = view.getUint32(nextIfdPtr, little);
    if (nextIfdOff === 0) break;
    if (steps === MAX_IFD_WALK - 1) return false;
    ifd = t + nextIfdOff;
  }
  return found;
}

/** Writes over bytes in place, keeping what was there, to put back (`PlacePatch`), when asked to. */
type Writer = (at: number, value: number, length: number) => void;

function writer(b: Uint8Array, patch: PlacePatch | null): Writer {
  return (at, value, length) => {
    if (length <= 0 || at < 0 || at + length > b.length) return;
    let changes = false;
    for (let i = at; i < at + length; i++) if (b[i] !== value) changes = true;
    if (!changes) return;
    patch?.push([at, b.slice(at, at + length)]);
    b.fill(value, at, at + length);
  };
}

function writeBytes(b: Uint8Array, patch: PlacePatch | null, at: number, next: Uint8Array) {
  if (at < 0 || at + next.length > b.length) return;
  let changes = false;
  for (let i = 0; i < next.length; i++) if (b[at + i] !== next[i]) changes = true;
  if (!changes) return;
  patch?.push([at, b.slice(at, at + next.length)]);
  b.set(next, at);
}

/** Empties all GPS directories of the TIFF at `t`, in place: their entries and out-of-line payloads zeroed, and counts cleared. */
function emptyGps(b: Uint8Array, t: number, write: Writer, dirs: { at: number; count: number }[] | false = gpsDirs(b, t)): boolean {
  if (dirs === false) return false;
  if (!dirs.length) return true;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  for (const gps of dirs) {
    for (let k = 0; k < gps.count; k++) {
      const e = gps.at + 2 + k * 12;
      const size = (SIZES[view.getUint16(e + 2, little)] ?? 1) * view.getUint32(e + 4, little);
      if (size > 4) {
        const off = t + view.getUint32(e + 8, little);
        if (!Number.isSafeInteger(off) || off < t + 8 || off + size > b.length) return false;
        write(off, 0, size);
      }
      write(e, 0, 12);
    }
    write(gps.at, 0, 2);
    const nextPtr = gps.at + 2 + gps.count * 12;
    if (nextPtr + 4 <= b.length) write(nextPtr, 0, 4);
  }
  return true;
}

const XMP_FIELD =
  /GPS(?:Latitude|Longitude|Altitude|DestLatitude|DestLongitude|DestBearing|DestDistance|ImgDirection|Speed|Track|AreaInformation|ProcessingMethod|MapDatum|TimeStamp|DateStamp)(?:Ref)?\s*(?:=\s*"([^"]*)"|=\s*'([^']*)'|(?:\s+[^>]*)?>([^<]*)<)/g;
const XMP_OPEN = [ascii('<x:xmpmeta'), ascii('<rdf:RDF')];
const XMP_CLOSE = [ascii('</x:xmpmeta>'), ascii('</rdf:RDF>')];

/**
 * Where the file's XMP is: each packet, from its opening tag to its closing one (or the file's end), so only those
 * are read as text rather than the whole file, which is mostly the picture (since 2026-12-06).
 */
function xmpRanges(bytes: Uint8Array, regions: Regions): [number, number][] {
  const ranges: [number, number][] = [];
  for (const [lo, hi] of regions) {
    let from = lo;
    for (;;) {
      const starts = XMP_OPEN.map((o) => find(bytes, o, from, hi)).filter((i) => i >= 0);
      if (!starts.length) break;
      const start = Math.min(...starts);
      const ends = XMP_CLOSE.map((c) => {
        const i = find(bytes, c, start, hi);
        return i >= 0 ? i + c.length : -1;
      }).filter((i) => i >= 0);
      const end = ends.length ? Math.max(...ends) : hi;
      ranges.push([start, end]);
      from = end;
    }
  }
  return ranges;
}

/** Each GPS field in the file's XMP: where its value is, its value, and whether it's only a reference (N, E). */
function* xmpFields(bytes: Uint8Array, regions: Regions): Generator<{ at: number; value: string; ref: boolean }> {
  const latin1 = new TextDecoder('latin1');
  for (const [start, end] of xmpRanges(bytes, regions)) {
    const text = latin1.decode(bytes.subarray(start, end));
    for (const m of text.matchAll(XMP_FIELD)) {
      const value = m[1] ?? m[2] ?? m[3] ?? '';
      yield { at: start + m.index! + m[0].length - 1 - value.length, value, ref: /Ref$/.test(m[0].split(/[\s=>]/)[0]) };
    }
  }
}

/** Whether the bytes still say where the photo was taken: a GPS directory with entries, or an XMP GPS field with a value. */
export function saysPlace(bytes: Uint8Array, regions: Regions = regionsOf(bytes)): boolean {
  for (const t of tiffStarts(bytes, regions)) {
    const dirs = gpsDirs(bytes, t);
    if (dirs && dirs.some((gps) => gps.count > 0)) return true;
  }
  for (const t of cr3Gps(bytes)) {
    const dirs = ownDirectory(bytes, t);
    if (dirs && dirs.some((gps) => gps.count > 0)) return true;
  }
  for (const f of xmpFields(bytes, regions)) if (f.value.trim() && !f.ref) return true;
  return clipBytes(bytes, regions).some(([at, length]) => bytes.subarray(at, at + length).some((v) => v !== 0x20 && v !== 0));
}

/**
 * The bytes without where the photo was taken, and what was changed, to put back; null when the file's EXIF doesn't
 * read, or it still says where after (so it isn't sent as it is). `bytes` isn't changed unless `inPlace` (the
 * server, which keeps no patch, saving a copy of the whole file). `strict` refuses a kind of file it can't read, too,
 * for an original, which has the copy shown to fall back on.
 */
export function stripPlace(bytes: Uint8Array, { inPlace = false, keepPatch = true, strict = false } = {}): { bytes: Uint8Array; patch: PlacePatch } | null {
  if (strict && !known(bytes)) return null;
  const out = inPlace ? bytes : bytes.slice();
  const patch: PlacePatch = [];
  const patchRef = keepPatch ? patch : null;
  const write = writer(out, patchRef);
  // Where it is, read once: taking a place out changes no length, so it stays where it was.
  const pngChunks = isPng(out) ? pngRegions(out) : null;
  if (isPng(out) && !pngChunks) return null;
  if (pngChunks?.some(([s, e]) => isCompressedPngMeta(out, s, e))) return null;
  const regions = pngChunks ?? regionsOf(out);
  for (const t of tiffStarts(out, regions)) if (!emptyGps(out, t, write)) return null;
  for (const t of cr3Gps(out)) if (!emptyGps(out, t, write, ownDirectory(out, t))) return null;
  for (const [at, length] of clipBytes(out, regions)) write(at, 0x20, length);
  for (const f of [...xmpFields(out, regions)]) write(f.at, 0x20, f.value.length);
  if (pngChunks) {
    const crcBuf = new Uint8Array(4);
    const crcView = new DataView(crcBuf.buffer);
    for (const [typeStart, dataEnd] of pngChunks) {
      if (dataEnd + 4 <= out.length) {
        crcView.setUint32(0, crc32(out.subarray(typeStart, dataEnd)), false);
        writeBytes(out, patchRef, dataEnd, crcBuf);
      }
    }
  }
  if (saysPlace(out, regions)) return null;
  return { bytes: out, patch };
}

/** The bytes with a patch put back: the file as it was before `stripPlace`. One that doesn't fit is left out. */
export function applyPatch(bytes: Uint8Array, patch: PlacePatch): Uint8Array {
  const out = bytes.slice();
  // Last written first, so where two overlap, the first's bytes, as they were before any, are what stay.
  for (const [at, was] of [...patch].reverse()) if (at >= 0 && at + was.length <= out.length) out.set(was, at);
  return out;
}
