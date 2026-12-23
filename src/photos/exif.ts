import type { PhotoCamera, PhotoFacts } from '../domain/content';
import { stripPlace, type PlacePatch } from '../domain/exifPlace';
import { extractRawPreview, isRawBytes, isRawFile } from './raw';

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
  if (!m || m[1] === '0000') return undefined;
  const y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mm = +m[5], ss = +(m[6] ?? '0');
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return undefined;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return undefined;
  let zone = '';
  if (typeof offset === 'string') {
    const zm = /^([+-])(\d{2}):(\d{2})$/.exec(offset.trim());
    if (zm && (+zm[2] < 14 || (+zm[2] === 14 && +zm[3] === 0)) && +zm[3] <= 59) zone = zm[0];
  }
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
  const opts = { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false, ifd1: false, reviveValues: false, translateValues: false };
  const bytes = await bytesOf(blob);
  const reader = await exifr();
  let raw: Raw | undefined;
  try {
    raw = (await reader.parse(bytes, opts)) as Raw | undefined;
  } catch {
    raw = undefined;
  }
  // Formats exifr can't parse directly (Fujifilm RAF, Canon CR3) carry full EXIF on their embedded JPEG preview.
  if (!raw && (isRawFile(blob) || isRawBytes(bytes, blob))) {
    const preview = extractRawPreview(bytes);
    if (preview) raw = (await reader.parse(preview.jpeg, opts).catch(() => undefined)) as Raw | undefined;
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
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    const sign = v[0] < 0 ? -1 : 1;
    return sign * (Math.abs(v[0]) + Math.abs(v[1] ?? 0) / 60 + Math.abs(v[2] ?? 0) / 3600);
  }
  return undefined;
}

export function placeIn(raw: Raw): { lat: number; lng: number } | undefined {
  const lat = degrees(raw.GPSLatitude);
  const lng = degrees(raw.GPSLongitude);
  if (lat === undefined || lng === undefined) return undefined;
  const latRef = typeof raw.GPSLatitudeRef === 'string' ? raw.GPSLatitudeRef.replace(/\0/g, '').trim().toUpperCase() : '';
  const lngRef = typeof raw.GPSLongitudeRef === 'string' ? raw.GPSLongitudeRef.replace(/\0/g, '').trim().toUpperCase() : '';
  const signedLat = latRef.startsWith('S') ? -Math.abs(lat) : latRef.startsWith('N') ? Math.abs(lat) : lat;
  const signedLng = lngRef.startsWith('W') ? -Math.abs(lng) : lngRef.startsWith('E') ? Math.abs(lng) : lng;
  if (Math.abs(signedLat) > 90 || Math.abs(signedLng) > 180) return undefined;
  const rLat = Math.round(signedLat * 1e6) / 1e6 + 0;
  const rLng = Math.round(signedLng * 1e6) / 1e6 + 0;
  if (rLat === 0 && rLng === 0) return undefined;
  return { lat: rLat, lng: rLng };
}

/** Whether the file still says where it was taken, in its EXIF or its XMP, at any depth of what's read. */
export async function hasPlace(blob: Blob): Promise<boolean> {
  const bytes = await bytesOf(blob);
  const reader = await exifr();
  const opts = { tiff: false, ifd0: {}, exif: false, gps: true, xmp: true, icc: false, iptc: false, reviveValues: false };
  const said = (v: unknown) => (typeof v === 'string' ? v.trim() !== '' : (degrees(v) ?? 0) !== 0);
  const look = (o: unknown, depth: number): boolean =>
    !!o && typeof o === 'object' && depth < 6 && Object.entries(o).some(([k, v]) => (/^GPS(Latitude|Longitude)$/.test(k) && said(v)) || look(v, depth + 1));
  try {
    const raw = await reader.parse(bytes, opts);
    if (look(raw, 0)) return true;
  } catch {
    // Fall through to embedded preview check for RAW containers (e.g. Canon CR3).
  }
  if (isRawFile(blob) || isRawBytes(bytes, blob)) {
    const preview = extractRawPreview(bytes);
    if (preview) {
      try {
        const rawPreview = await reader.parse(preview.jpeg, opts);
        if (look(rawPreview, 0)) return true;
      } catch {
        // Unreadable preview.
      }
    }
  }
  return false;
}

/**
 * The file without where it was taken (`stripPlace`), and what was changed, to put back for whoever took it: checked
 * again with the reader. Null when where it was taken couldn't be taken out, so it isn't kept as it is.
 */
export async function withoutPlace(blob: Blob, strict = false): Promise<{ blob: Blob; patch: PlacePatch } | null> {
  const stripped = stripPlace(new Uint8Array(await blob.arrayBuffer()), { strict });
  if (!stripped) return null;
  const out = new Blob([stripped.bytes as BlobPart], { type: blob.type });
  return (await hasPlace(out)) ? null : { blob: out, patch: stripped.patch };
}
