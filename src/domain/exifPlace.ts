/**
 * Where a photo was taken, as its file says it, taken out of the file's bytes in place (since 2026-12-05): the EXIF
 * GPS directory emptied and XMP's GPS fields blanked, every length and offset kept, the picture untouched. Plain
 * bytes, so the app does it before a photo leaves the device and the server as it sends an original on to someone
 * its space doesn't show where photos were taken. What was changed is kept as a patch, to put it back for the person
 * who took it (`applyPatch`).
 */

/** Bytes changed, by where they were: a run starting at `at`, as it was. */
export type PlacePatch = [at: number, was: Uint8Array][];

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const EXIF_HEADER = ascii('Exif\0\0');

function find(bytes: Uint8Array, pattern: number[], from = 0): number {
  const first = pattern[0];
  outer: for (let i = bytes.indexOf(first, from); i !== -1 && i <= bytes.length - pattern.length; i = bytes.indexOf(first, i + 1)) {
    for (let j = 1; j < pattern.length; j++) if (bytes[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
}

const isTiff = (b: Uint8Array, at: number) =>
  at >= 0 && at + 8 <= b.length && ((b[at] === 0x49 && b[at + 1] === 0x49 && b[at + 2] === 0x2a && b[at + 3] === 0) || (b[at] === 0x4d && b[at + 1] === 0x4d && b[at + 2] === 0 && b[at + 3] === 0x2a));

/** Where each EXIF block's TIFF starts: after "Exif\0\0" (JPEG, HEIC, AVIF, some WebP), in PNG's eXIf chunk, in WebP's EXIF chunk. */
function tiffStarts(bytes: Uint8Array): number[] {
  const starts = new Set<number>();
  for (let i = find(bytes, EXIF_HEADER); i !== -1; i = find(bytes, EXIF_HEADER, i + 1)) if (isTiff(bytes, i + 6)) starts.add(i + 6);
  for (const [tag, skip] of [['eXIf', 4], ['EXIF', 8]] as const)
    for (let i = find(bytes, ascii(tag)); i !== -1; i = find(bytes, ascii(tag), i + 1)) if (isTiff(bytes, i + skip)) starts.add(i + skip);
  return [...starts];
}

const SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** The GPS directory of the TIFF at `t`: where it is and how many entries it says it has; null for none, false for a TIFF that doesn't read. */
function gpsOf(b: Uint8Array, t: number): { at: number; count: number } | null | false {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  const inside = (at: number, length: number) => at >= 0 && at + length <= b.length;
  const ifd0 = t + view.getUint32(t + 4, little);
  if (!inside(ifd0, 2)) return false;
  const count = view.getUint16(ifd0, little);
  if (!inside(ifd0 + 2, count * 12)) return false;
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x8825) continue;
    const gps = t + view.getUint32(entry + 8, little);
    if (!inside(gps, 2)) return false;
    const n = view.getUint16(gps, little);
    return inside(gps + 2, n * 12) ? { at: gps, count: n } : false;
  }
  return null;
}

/** Empties the GPS directory of the TIFF at `t`, in place: its entries and what they point to zeroed, and it says it holds none. */
function emptyGps(b: Uint8Array, t: number): boolean {
  const gps = gpsOf(b, t);
  if (gps === false) return false;
  if (!gps) return true;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  for (let k = 0; k < gps.count; k++) {
    const e = gps.at + 2 + k * 12;
    const size = (SIZES[view.getUint16(e + 2, little)] ?? 1) * view.getUint32(e + 4, little);
    if (size > 4) {
      const at = t + view.getUint32(e + 8, little);
      if (at >= 0 && at + size <= b.length) b.fill(0, at, at + size);
    }
    b.fill(0, e, e + 12);
  }
  view.setUint16(gps.at, 0, little);
  return true;
}

const XMP_FIELD = /GPS(?:Latitude|Longitude|Altitude|DestLatitude|DestLongitude|DestBearing|ImgDirection|Speed|TimeStamp)(?:Ref)?\s*(?:=\s*"([^"]*)"|>([^<]*)<)/g;

/** Blanks, in place, the values of the GPS fields in any XMP the file has (as attributes or elements), keeping their lengths. */
function blankXmpPlace(bytes: Uint8Array) {
  const text = new TextDecoder('latin1').decode(bytes);
  for (const m of text.matchAll(XMP_FIELD)) {
    const value = m[1] ?? m[2] ?? '';
    const at = m.index! + m[0].length - 1 - value.length;
    bytes.fill(0x20, at, at + value.length);
  }
}

/** Whether the bytes still say where the photo was taken: a GPS directory with entries, or an XMP GPS field with a value. */
export function saysPlace(bytes: Uint8Array): boolean {
  for (const t of tiffStarts(bytes)) {
    const gps = gpsOf(bytes, t);
    if (gps && gps.count > 0) return true;
  }
  const text = new TextDecoder('latin1').decode(bytes);
  for (const m of text.matchAll(XMP_FIELD)) if ((m[1] ?? m[2] ?? '').trim() && !/Ref$/.test(m[0].split(/[\s=>]/)[0])) return true;
  return false;
}

/**
 * The bytes without where the photo was taken, and what was changed, to put back; null when the file's EXIF doesn't
 * read, or it still says where after (so it isn't sent as it is). `bytes` isn't changed.
 */
export function stripPlace(bytes: Uint8Array): { bytes: Uint8Array; patch: PlacePatch } | null {
  const out = bytes.slice();
  for (const t of tiffStarts(out)) if (!emptyGps(out, t)) return null;
  blankXmpPlace(out);
  if (saysPlace(out)) return null;
  const patch: PlacePatch = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] === bytes[i]) continue;
    let end = i;
    while (end < out.length && out[end] !== bytes[end]) end++;
    patch.push([i, bytes.slice(i, end)]);
    i = end;
  }
  return { bytes: out, patch };
}

/** The bytes with a patch put back: the file as it was before `stripPlace`. One that doesn't fit is left out. */
export function applyPatch(bytes: Uint8Array, patch: PlacePatch): Uint8Array {
  const out = bytes.slice();
  for (const [at, was] of patch) if (at >= 0 && at + was.length <= out.length) out.set(was, at);
  return out;
}
