/**
 * Camera RAW photo support (DNG, CR3, CR2, NEF, ARW, RAF, ORF, RW2, PEF, SRW and similar): browsers outside Safari
 * can't decode RAW files, so we extract the largest embedded JPEG preview on the device to make the shown copy while
 * keeping the RAW file itself as the original.
 */

import { isHeicFile } from './heic';

const RAW_MIME_BY_EXT: Record<string, string> = {
  dng: 'image/x-adobe-dng',
  cr2: 'image/x-canon-cr2',
  cr3: 'image/x-canon-cr3',
  nef: 'image/x-nikon-nef',
  nrw: 'image/x-nikon-nrw',
  arw: 'image/x-sony-arw',
  raf: 'image/x-fuji-raf',
  orf: 'image/x-olympus-orf',
  rw2: 'image/x-panasonic-rw2',
  pef: 'image/x-pentax-pef',
  srw: 'image/x-samsung-srw',
  erf: 'image/x-epson-erf',
  '3fr': 'image/x-hasselblad-3fr',
  iiq: 'image/x-phaseone-iiq',
  mrw: 'image/x-minolta-mrw',
  raw: 'image/x-dcraw',
};

const RAW_MIMES = new Set([...Object.values(RAW_MIME_BY_EXT), 'image/dng', 'image/x-raw', 'image/x-sony-sr2', 'image/x-sony-srf']);
const RAW_EXT = new RegExp(`\\.(${Object.keys(RAW_MIME_BY_EXT).join('|')})$`, 'i');

/** File-picker `accept` list for the camera RAW formats we extract previews from. */
export const RAW_ACCEPT = Object.keys(RAW_MIME_BY_EXT)
  .map((ext) => `.${ext}`)
  .join(',');

/** Whether this is a web browser on Android, where Android strips EXIF GPS from media handed to browsers. */
export function isAndroidBrowser(userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  return /Android/i.test(userAgent);
}

/** Notice shown on Android web when uploaded photos/videos arrive without EXIF GPS location. */
export const ANDROID_LOCATION_NOTE = 'Android removes photo locations from browser uploads. You can add a location in photo Details (ⓘ).';

/**
 * File-picker `accept` attribute for "Photo or video" inputs:
 * - On mobile (iOS, iPadOS, Android), strictly `image/*,video/*` so browsers open the native Photo Library / Photo
 *   Picker instead of falling back to the generic Files picker (adding file extensions like `.heic` or `.raf` makes
 *   Android Chrome and iOS Safari drop out of the native photo picker).
 * - On desktop, includes `.heic,.heif` and camera RAW extensions so OS file dialogs don't gray them out.
 */
export function mediaPickerAccept(
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  touchPoints = typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0,
): string {
  const mobile = /Android|iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1);
  return mobile ? 'image/*,video/*' : `image/*,.heic,.heif,${RAW_ACCEPT},video/*`;
}

export interface RawPreview {
  /** Largest embedded JPEG preview bytes found in the RAW file. */
  jpeg: Uint8Array;
  /** Container EXIF orientation (1–8), when the RAW header carries one. */
  orientation?: number;
  /** Full RAW sensor dimensions (before orientation), when the header reports them. */
  source?: { width: number; height: number };
}

const fourcc = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const u16be = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32be = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);
const isJpegAt = (b: Uint8Array, at: number, len: number) => at >= 0 && len >= 128 && at + len <= b.length && b[at] === 0xff && b[at + 1] === 0xd8 && b[at + 2] === 0xff;

function extOf(name?: string | null): string | null {
  const m = name ? RAW_EXT.exec(name) : null;
  return m ? m[1].toLowerCase() : null;
}

/** Whether a MIME type or filename identifies a camera RAW photo. */
export function isRawMimeOrName(mime?: string | null, name?: string | null): boolean {
  const clean = mime?.split(';')[0].trim().toLowerCase() ?? '';
  return (!!clean && RAW_MIMES.has(clean)) || extOf(name) !== null;
}

/** Whether a file looks like a camera RAW photo by its MIME type or extension. */
export function isRawFile(file: Blob): boolean {
  return isRawMimeOrName(file.type, file instanceof File ? file.name : null);
}

/** Whether a picked, pasted or dropped file is a picture to keep as a photo: an SVG isn't, and is kept as a file. */
export const isPictureFile = (file: Blob) => (file.type.startsWith('image/') && file.type !== 'image/svg+xml') || isHeicFile(file) || isRawFile(file);

/** Whether the opening bytes identify a camera RAW container (RAF, CR3, ORF, RW2, or TIFF with a RAW extension). */
export function isRawBytes(bytes: Uint8Array, file?: Blob): boolean {
  return rawMimeFromBytes(bytes, file) !== null;
}

function isFujiRaf(b: Uint8Array): boolean {
  if (b.length < 96) return false;
  const sig = 'FUJIFILMCCD-RAW ';
  for (let i = 0; i < sig.length; i++) if (b[i] !== sig.charCodeAt(i)) return false;
  return true;
}

function isCanonCr3(b: Uint8Array): boolean {
  if (b.length < 16 || fourcc(b, 4) !== 'ftyp') return false;
  const major = fourcc(b, 8);
  if (major === 'crx ') return true;
  const size = Math.min(b.length, u32be(b, 0) || b.length);
  for (let at = 16; at + 4 <= size; at += 4) if (fourcc(b, at) === 'crx ') return true;
  return false;
}

function tiffOrder(b: Uint8Array, at = 0): 'le' | 'be' | null {
  if (at + 8 > b.length) return null;
  // Standard TIFF (DNG, CR2, NEF, ARW, PEF, SRW), Olympus ORF ("IIRO"), Panasonic RW2 ("IIU\0").
  if (b[at] === 0x49 && b[at + 1] === 0x49) {
    const magic = b[at + 2] | (b[at + 3] << 8);
    if (magic === 42 || magic === 0x4f52 || magic === 0x0055) return 'le';
  }
  if (b[at] === 0x4d && b[at + 1] === 0x4d && b[at + 2] === 0 && b[at + 3] === 42) return 'be';
  return null;
}

function rawMimeFromBytes(bytes: Uint8Array, file?: Blob): string | null {
  if (isFujiRaf(bytes)) return 'image/x-fuji-raf';
  if (isCanonCr3(bytes)) return 'image/x-canon-cr3';
  if (bytes.length >= 4 && bytes[0] === 0x49 && bytes[1] === 0x49) {
    const magic = bytes[2] | (bytes[3] << 8);
    if (magic === 0x4f52) return 'image/x-olympus-orf';
    if (magic === 0x0055) return 'image/x-panasonic-rw2';
  }
  if (file) {
    const ext = file instanceof File ? extOf(file.name) : null;
    if (ext) return RAW_MIME_BY_EXT[ext];
    const mime = file.type.split(';')[0].trim().toLowerCase();
    if (RAW_MIMES.has(mime)) return mime;
  }
  return null;
}

/** The `image/x-*` MIME type for a RAW file, from its name, type or magic bytes; null if it isn't one. */
export function rawMime(file: Blob, head?: Uint8Array): string | null {
  const ext = file instanceof File ? extOf(file.name) : null;
  if (ext) return RAW_MIME_BY_EXT[ext];
  const mime = file.type.split(';')[0].trim().toLowerCase();
  if (RAW_MIMES.has(mime)) return mime;
  return head ? rawMimeFromBytes(head) : null;
}

/** Fujifilm RAF: header bytes 84..88 hold the embedded JPEG offset and 88..92 its length (big-endian). */
function previewFromRaf(b: Uint8Array): RawPreview | null {
  if (!isFujiRaf(b)) return null;
  const offset = u32be(b, 84);
  const length = u32be(b, 88);
  if (!isJpegAt(b, offset, length)) return null;
  return { jpeg: b.subarray(offset, offset + length) };
}

/** Walks ISO BMFF boxes in `[start, end)`. */
function isoBoxes(b: Uint8Array, start: number, end: number): { type: string; body: number; end: number }[] {
  const boxes = [];
  let at = start;
  while (at + 8 <= end) {
    let size = u32be(b, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) break;
      size = u32be(b, at + 8) * 2 ** 32 + u32be(b, at + 12);
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) break;
    boxes.push({ type: fourcc(b, at + 4), body: at + header, end: at + size });
    at += size;
  }
  return boxes;
}

/** Canon CR3: inspects `moov` tracks (full-size JPEG preview sample) and the Canon `uuid -> PRVW` box. */
function previewFromCr3(b: Uint8Array): RawPreview | null {
  if (!isCanonCr3(b)) return null;
  const top = isoBoxes(b, 0, b.length);
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) return null;
  let best: Uint8Array | null = null;
  const consider = (offset: number, length: number) => {
    if (isJpegAt(b, offset, length) && (!best || length > best.length)) best = b.subarray(offset, offset + length);
  };

  for (const child of isoBoxes(b, moov.body, moov.end)) {
    if (child.type === 'uuid' && child.body + 16 < child.end) {
      for (const sub of isoBoxes(b, child.body + 16, child.end)) {
        // Canon PRVW box: 8-byte header, 4 bytes unknown, 2 width, 2 height, 2 unknown, 4 length, then JPEG bytes.
        if (sub.type === 'PRVW' && sub.body + 16 < sub.end) {
          const len = u32be(b, sub.body + 12);
          consider(sub.body + 16, len);
        }
      }
    } else if (child.type === 'trak') {
      const mdia = isoBoxes(b, child.body, child.end).find((x) => x.type === 'mdia');
      const minf = mdia && isoBoxes(b, mdia.body, mdia.end).find((x) => x.type === 'minf');
      const stbl = minf && isoBoxes(b, minf.body, minf.end).find((x) => x.type === 'stbl');
      if (!stbl) continue;
      const subs = isoBoxes(b, stbl.body, stbl.end);
      const stsz = subs.find((x) => x.type === 'stsz');
      const stco = subs.find((x) => x.type === 'stco');
      const co64 = subs.find((x) => x.type === 'co64');
      if (!stsz || (!stco && !co64)) continue;
      const sampleSize = stsz.body + 12 <= stsz.end ? u32be(b, stsz.body + 4) || (stsz.body + 16 <= stsz.end ? u32be(b, stsz.body + 12) : 0) : 0;
      let offset = 0;
      if (stco && stco.body + 12 <= stco.end && u32be(b, stco.body + 4) >= 1) offset = u32be(b, stco.body + 8);
      else if (co64 && co64.body + 16 <= co64.end && u32be(b, co64.body + 4) >= 1) offset = u32be(b, co64.body + 8) * 2 ** 32 + u32be(b, co64.body + 12);
      if (offset && sampleSize) consider(offset, sampleSize);
    }
  }
  return best ? { jpeg: best } : null;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

/**
 * TIFF-based RAWs (DNG, CR2, NEF, ARW, PEF, SRW, ORF, RW2): walks every IFD and SubIFD to find the largest embedded
 * JPEG preview, plus IFD0 orientation and the full sensor dimensions.
 */
function previewFromTiff(b: Uint8Array): RawPreview | null {
  const order = tiffOrder(b, 0);
  if (!order) return null;
  const little = order === 'le';
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);

  const readInts = (entry: number): number[] => {
    const type = u16(entry + 2);
    const count = u32(entry + 4);
    const size = TYPE_SIZE[type];
    if (!size || count === 0 || count > 64) return [];
    const total = size * count;
    const at = total <= 4 ? entry + 8 : u32(entry + 8);
    if (at + total > b.length) return [];
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const p = at + i * size;
      if (type === 3) out.push(u16(p));
      else if (type === 4 || type === 13) out.push(u32(p));
      else if (type === 1) out.push(b[p]);
    }
    return out;
  };

  let best: Uint8Array | null = null;
  let orientation: number | undefined;
  let maxPixels = 0;
  let source: { width: number; height: number } | undefined;
  const seen = new Set<number>();

  const consider = (offset: number, length: number) => {
    if (isJpegAt(b, offset, length) && (!best || length > best.length)) best = b.subarray(offset, offset + length);
  };

  // Panasonic RW2 stores its first IFD offset at bytes 4..8, sometimes right after 16-byte header.
  const firstIfd = u32(4);
  const queue: { at: number; root: boolean }[] = firstIfd >= 8 && firstIfd < b.length ? [{ at: firstIfd, root: true }] : [];

  while (queue.length && seen.size < 64) {
    const { at, root } = queue.shift()!;
    if (seen.has(at) || at + 2 > b.length) continue;
    seen.add(at);
    const count = u16(at);
    if (count > 512 || at + 2 + count * 12 > b.length) continue;

    let jpegOff = 0;
    let jpegLen = 0;
    let stripOff = 0;
    let stripLen = 0;
    let compression = 0;
    let width = 0;
    let height = 0;

    for (let i = 0; i < count; i++) {
      const e = at + 2 + i * 12;
      const tag = u16(e);
      const type = u16(e + 2);
      const cnt = u32(e + 4);
      if (tag === 0x002e && (type === 7 || type === 1) && cnt > 128) {
        // Panasonic RW2 JpgFromRaw.
        consider(u32(e + 8), cnt);
      } else if (tag === 0x0100) {
        width = readInts(e)[0] ?? 0;
      } else if (tag === 0x0101) {
        height = readInts(e)[0] ?? 0;
      } else if (tag === 0x0103) {
        compression = readInts(e)[0] ?? 0;
      } else if (tag === 0x0111) {
        stripOff = readInts(e)[0] ?? 0;
      } else if (tag === 0x0112 && root && orientation === undefined) {
        const o = readInts(e)[0];
        if (o >= 1 && o <= 8) orientation = o;
      } else if (tag === 0x0117) {
        stripLen = readInts(e)[0] ?? 0;
      } else if (tag === 0x014a) {
        // SubIFDs: DNG, NEF and ARW put full-resolution RAW and large JPEG previews here.
        for (const sub of readInts(e)) if (sub >= 8 && sub < b.length) queue.push({ at: sub, root: false });
      } else if (tag === 0x0201) {
        jpegOff = readInts(e)[0] ?? 0;
      } else if (tag === 0x0202) {
        jpegLen = readInts(e)[0] ?? 0;
      }
    }

    if (jpegOff && jpegLen) consider(jpegOff, jpegLen);
    if (stripOff && stripLen && (compression === 6 || compression === 7 || isJpegAt(b, stripOff, stripLen))) consider(stripOff, stripLen);
    if (width > 0 && height > 0 && width * height > maxPixels) {
      maxPixels = width * height;
      source = { width, height };
    }

    const nextPos = at + 2 + count * 12;
    if (nextPos + 4 <= b.length) {
      const next = u32(nextPos);
      if (next >= 8 && next < b.length) queue.push({ at: next, root: false });
    }
  }

  return best ? { jpeg: best, orientation, source } : null;
}

/** Bounded fallback scan for an embedded JPEG (`FF D8 FF` ... `FF D9`) in uncommon RAW formats. */
function scanEmbeddedJpeg(b: Uint8Array): RawPreview | null {
  let best: Uint8Array | null = null;
  let at = 0;
  // Cap the search at 16 MB from the start so a huge sensor dump without a preview never stalls the device.
  const limit = Math.min(b.length, 16 * 1024 * 1024);
  while (at + 4 < limit) {
    const start = b.indexOf(0xff, at);
    if (start < 0 || start + 4 >= limit) break;
    if (b[start + 1] === 0xd8 && b[start + 2] === 0xff && (b[start + 3] === 0xe0 || b[start + 3] === 0xe1 || b[start + 3] === 0xdb)) {
      // Walk JPEG markers to SOS, then find EOI (`FF D9`).
      let p = start + 2;
      let valid = false;
      while (p + 4 <= b.length && b[p] === 0xff) {
        const m = b[p + 1];
        if (m === 0xda) {
          valid = true;
          p += 2 + u16be(b, p + 2);
          break;
        }
        if (m === 0xd9) break;
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
          p += 2;
          continue;
        }
        const len = u16be(b, p + 2);
        if (len < 2 || p + 2 + len > b.length) break;
        p += 2 + len;
      }
      if (valid) {
        let eoi = -1;
        for (let k = p; k + 1 < b.length; k++) {
          if (b[k] === 0xff && b[k + 1] === 0xd9) {
            eoi = k + 2;
            break;
          }
        }
        if (eoi === -1) break;
        if (eoi > start + 128) {
          const slice = b.subarray(start, eoi);
          if (!best || slice.length > best.length) best = slice;
          at = eoi;
          continue;
        }
      }
    }
    at = start + 1;
  }
  return best ? { jpeg: best } : null;
}

/** Extracts the largest embedded JPEG preview from a camera RAW file, or null when none can be found. */
export function extractRawPreview(bytes: Uint8Array): RawPreview | null {
  return previewFromRaf(bytes) ?? previewFromCr3(bytes) ?? previewFromTiff(bytes) ?? scanEmbeddedJpeg(bytes);
}

/** Whether a JPEG's own EXIF APP1 block already specifies an Orientation tag (0x0112). */
export function jpegHasOrientation(jpeg: Uint8Array): boolean {
  if (jpeg.length < 20 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  let at = 2;
  while (at + 4 <= jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1];
    if (marker === 0xda || marker === 0xd9) return false;
    const len = u16be(jpeg, at + 2);
    if (len < 2 || at + 2 + len > jpeg.length) return false;
    if (marker === 0xe1 && len >= 16 && fourcc(jpeg, at + 4) === 'Exif' && jpeg[at + 8] === 0 && jpeg[at + 9] === 0) {
      const t = at + 10;
      const order = tiffOrder(jpeg, t);
      if (order) {
        const little = order === 'le';
        const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
        const ifd = t + view.getUint32(t + 4, little);
        if (ifd + 2 <= at + 2 + len) {
          const count = view.getUint16(ifd, little);
          for (let i = 0; i < count && ifd + 2 + (i + 1) * 12 <= at + 2 + len; i++) {
            if (view.getUint16(ifd + 2 + i * 12, little) === 0x0112) return true;
          }
        }
      }
    }
    at += 2 + len;
  }
  return false;
}
