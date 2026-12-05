import type { PhotoCamera, PhotoFacts } from '../domain/content';

/**
 * What a photo's file says of itself, and taking where it was taken out of it (since 2026-12-05). The reader
 * (`exifr`) is loaded only when a photo is added, so it costs nothing until then.
 */

type Raw = Record<string, unknown>;
const exifr = () => import('exifr').then((m) => m.default);
/** Its bytes: the reader reads a Blob through FileReader, which not every place this runs has. */
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const str = (v: unknown) => (typeof v === 'string' && v.replace(/\0/g, '').trim() ? v.replace(/\0/g, '').trim() : undefined);

/** "2024:05:03 14:22:10" and "+09:00", as a camera writes them, as `2024-05-03T14:22:10+09:00`; undefined for anything else. */
export function takenAt(date: unknown, offset?: unknown): string | undefined {
  const m = typeof date === 'string' ? /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(date.trim()) : null;
  if (!m || m[1] === '0000' || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return undefined;
  const zone = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${zone}`;
}

/** The camera's name as people say it: "Apple iPhone 15 Pro", "Canon EOS R5" (not "Canon Canon EOS R5"). */
export function cameraName(camera: Pick<PhotoCamera, 'make' | 'model'>): string | undefined {
  const { make, model } = camera;
  if (!model) return make;
  if (!make || model.toLowerCase().startsWith(make.split(' ')[0].toLowerCase())) return model;
  return `${make.replace(/ (corporation|corp\.?|co\.,? ?ltd\.?|imaging|company)$/i, '')} ${model}`;
}

/**
 * When, where and on what the photo was taken, as much as its file says. Nothing for a file it can't read. `place`
 * only when the file holds a real one (not 0, 0, which a camera without a fix can write).
 */
export async function readPhotoFacts(blob: Blob): Promise<PhotoFacts> {
  let raw: Raw | undefined;
  try {
    raw = (await (await exifr()).parse(await bytesOf(blob), { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false, ifd1: false, reviveValues: false, translateValues: false })) as Raw | undefined;
  } catch {
    return {};
  }
  if (!raw) return {};
  const facts: PhotoFacts = {};
  const taken = takenAt(raw.DateTimeOriginal ?? raw.CreateDate, raw.OffsetTimeOriginal ?? raw.OffsetTime);
  if (taken) facts.taken = taken;
  const place = placeIn(raw);
  if (place) facts.place = place;
  const camera: PhotoCamera = {};
  const make = str(raw.Make);
  const model = str(raw.Model);
  const lens = str(raw.LensModel);
  if (make) camera.make = make;
  if (model) camera.model = model;
  if (lens) camera.lens = lens;
  const f = num(raw.FNumber);
  const exposure = num(raw.ExposureTime);
  const iso = num(Array.isArray(raw.ISO) ? raw.ISO[0] : raw.ISO);
  const focal = num(raw.FocalLength);
  const focal35 = num(raw.FocalLengthIn35mmFormat);
  if (f) camera.f = Math.round(f * 100) / 100;
  if (exposure) camera.exposure = exposure;
  if (iso) camera.iso = Math.round(iso);
  if (focal) camera.focal = Math.round(focal * 100) / 100;
  if (focal35) camera.focal35 = Math.round(focal35);
  if (Object.keys(camera).length) facts.camera = camera;
  return facts;
}

/** Degrees from a GPS value: a number already, or degrees, minutes and seconds. */
function degrees(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'number' && Number.isFinite(x))) return v[0] + (v[1] ?? 0) / 60 + (v[2] ?? 0) / 3600;
  return undefined;
}

function placeIn(raw: Raw): { lat: number; lng: number } | undefined {
  const lat = degrees(raw.GPSLatitude);
  const lng = degrees(raw.GPSLongitude);
  if (lat === undefined || lng === undefined) return undefined;
  const signed = { lat: String(raw.GPSLatitudeRef).toUpperCase().startsWith('S') ? -lat : lat, lng: String(raw.GPSLongitudeRef).toUpperCase().startsWith('W') ? -lng : lng };
  if (Math.abs(signed.lat) > 90 || Math.abs(signed.lng) > 180 || (signed.lat === 0 && signed.lng === 0)) return undefined;
  return { lat: Math.round(signed.lat * 1e6) / 1e6, lng: Math.round(signed.lng * 1e6) / 1e6 };
}

/** Whether the file still says where it was taken, in its EXIF or its XMP, at any depth of what's read. */
export async function hasPlace(blob: Blob): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await (await exifr()).parse(await bytesOf(blob), { tiff: false, ifd0: {}, exif: false, gps: true, xmp: true, icc: false, iptc: false, reviveValues: false });
  } catch {
    return false;
  }
  const said = (v: unknown) => (typeof v === 'string' ? v.trim() !== '' : (degrees(v) ?? 0) !== 0);
  const look = (o: unknown, depth: number): boolean =>
    !!o && typeof o === 'object' && depth < 6 && Object.entries(o).some(([k, v]) => (/^GPS(Latitude|Longitude)$/.test(k) && said(v)) || look(v, depth + 1));
  return look(raw, 0);
}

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

const isTiff = (b: Uint8Array, at: number) => at >= 0 && at + 8 <= b.length && ((b[at] === 0x49 && b[at + 1] === 0x49 && b[at + 2] === 0x2a && b[at + 3] === 0) || (b[at] === 0x4d && b[at + 1] === 0x4d && b[at + 2] === 0 && b[at + 3] === 0x2a));

/** Where each EXIF block's TIFF starts: after "Exif\0\0" (JPEG, HEIC, AVIF, some WebP), in PNG's eXIf chunk, in WebP's EXIF chunk. */
function tiffStarts(bytes: Uint8Array): number[] {
  const starts = new Set<number>();
  for (let i = find(bytes, EXIF_HEADER); i !== -1; i = find(bytes, EXIF_HEADER, i + 1)) if (isTiff(bytes, i + 6)) starts.add(i + 6);
  for (const [tag, skip] of [['eXIf', 4], ['EXIF', 8]] as const)
    for (let i = find(bytes, ascii(tag)); i !== -1; i = find(bytes, ascii(tag), i + 1)) if (isTiff(bytes, i + skip)) starts.add(i + skip);
  return [...starts];
}

const SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/**
 * Empties the GPS directory of the TIFF at `t`, in place, keeping every length and offset: its entries and what they
 * point to are zeroed, and it says it holds none. False when the TIFF doesn't read as one.
 */
function emptyGps(b: Uint8Array, t: number): boolean {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const little = b[t] === 0x49;
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);
  const inside = (at: number, length: number) => at >= 0 && at + length <= b.length;
  const ifd0 = t + u32(t + 4);
  if (!inside(ifd0, 2)) return false;
  const count = u16(ifd0);
  if (!inside(ifd0 + 2, count * 12)) return false;
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (u16(entry) !== 0x8825) continue;
    const gps = t + u32(entry + 8);
    if (!inside(gps, 2)) return false;
    const n = u16(gps);
    if (!inside(gps + 2, n * 12)) return false;
    for (let k = 0; k < n; k++) {
      const e = gps + 2 + k * 12;
      const size = (SIZES[u16(e + 2)] ?? 1) * u32(e + 4);
      if (size > 4) {
        const at = t + u32(e + 8);
        if (inside(at, size)) b.fill(0, at, at + size);
      }
      b.fill(0, e, e + 12);
    }
    view.setUint16(gps, 0, little);
  }
  return true;
}

/** Blanks, in place, the values of the GPS fields in any XMP the file has (as attributes or elements), keeping their lengths. */
function blankXmpPlace(bytes: Uint8Array) {
  const textOf = new TextDecoder('latin1').decode(bytes);
  const field = /GPS(?:Latitude|Longitude|Altitude|DestLatitude|DestLongitude|DestBearing|ImgDirection|Speed|TimeStamp)(?:Ref)?\s*(?:=\s*"([^"]*)"|>([^<]*)<)/g;
  for (let m = field.exec(textOf); m; m = field.exec(textOf)) {
    const value = m[1] ?? m[2] ?? '';
    const at = m.index + m[0].length - 1 - value.length;
    bytes.fill(0x20, at, at + value.length);
  }
}

/**
 * The file without where it was taken: its EXIF GPS emptied and its XMP's blanked, nothing else changed, the image
 * itself untouched. Null when where it was taken couldn't be taken out, so it isn't kept as it is.
 */
export async function withoutPlace(blob: Blob): Promise<Blob | null> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  for (const t of tiffStarts(bytes)) if (!emptyGps(bytes, t)) return null;
  blankXmpPlace(bytes);
  const out = new Blob([bytes], { type: blob.type });
  return (await hasPlace(out)) ? null : out;
}
