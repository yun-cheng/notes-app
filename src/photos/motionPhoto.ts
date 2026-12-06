/**
 * Live Photos and Android Motion Photos support (since 2026-12-06):
 * - Extracts the embedded MP4 video clip from Google Pixel / Android Motion Photos (XMP `GCamera:MicroVideoOffset`,
 *   XMP `Container:Item` `MotionPhoto` `Length`, or Samsung `MotionPhoto_Data` marker + ISO BMFF `ftyp` box) while
 *   keeping the untouched original file intact.
 * - Pairs Apple Live Photo uploads when a photo (`IMG_1234.HEIC` / `.JPG`) and its matching companion `.MOV`/`.MP4`
 *   clip (`IMG_1234.MOV`) are dropped or picked together.
 */

import { isHeicFile } from './heic';
import { isRawFile } from './raw';
import { isVideoFile } from './video';

const MAX_LIVE_PAIR_BYTES = 30 * 1024 * 1024;
const MIN_MP4_BYTES = 1024;

const u32be = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

/** True when `bytes` at `at` starts an ISO BMFF `ftyp` box (`[size:4]['f','t','y','p']`). */
function isFtypBox(bytes: Uint8Array, at: number): boolean {
  if (at < 0 || at + 12 > bytes.length) return false;
  const size = u32be(bytes, at);
  if (size < 16 || size > 128 || at + size > bytes.length) return false;
  return bytes[at + 4] === 0x66 && bytes[at + 5] === 0x74 && bytes[at + 6] === 0x79 && bytes[at + 7] === 0x70;
}

/** Finds an ASCII needle inside `bytes` starting from `from`. */
function indexOfAscii(bytes: Uint8Array, needle: string, from = 0): number {
  const n = needle.length;
  if (!n || from + n > bytes.length) return -1;
  const first = needle.charCodeAt(0);
  outer: for (let i = from; i <= bytes.length - n; i++) {
    if (bytes[i] !== first) continue;
    for (let j = 1; j < n; j++) if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** Reads the XMP packet text from a JPEG's APP1 segments (within the first 256 KB), or null if none. */
function readJpegXmp(bytes: Uint8Array): string | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const limit = Math.min(bytes.length, 262_144);
  let pos = 2;
  const header = 'http://ns.adobe.com/xap/1.0/\0';
  while (pos + 4 <= limit && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    if (marker === 0xff) {
      pos++;
      continue;
    }
    const segLen = (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (segLen < 2 || pos + 2 + segLen > bytes.length) break;
    if (marker === 0xe1 && segLen > header.length + 2) {
      const start = pos + 4;
      let match = true;
      for (let i = 0; i < header.length; i++) {
        if (bytes[start + i] !== header.charCodeAt(i)) {
          match = false;
          break;
        }
      }
      if (match) {
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(start + header.length, pos + 2 + segLen));
      }
    }
    pos += 2 + segLen;
  }
  return null;
}

/** Parses the byte offset of an embedded Motion Photo MP4 inside `bytes`, or null if not a Motion Photo. */
export function findMotionVideoOffset(bytes: Uint8Array): number | null {
  if (bytes.length < MIN_MP4_BYTES + 64) return null;

  // 1. Google / Android XMP metadata (both MicroVideoOffset and Container:Directory MotionPhoto Length).
  const xmp = readJpegXmp(bytes);
  if (xmp) {
    // Format A: GCamera:MicroVideoOffset="123456" (bytes from EOF)
    const micro = /MicroVideoOffset\s*=\s*["'](\d+)["']/.exec(xmp) ?? /<[^:>]*:MicroVideoOffset>\s*(\d+)\s*</.exec(xmp);
    if (micro) {
      const len = Number(micro[1]);
      const start = bytes.length - len;
      if (len >= MIN_MP4_BYTES && isFtypBox(bytes, start)) return start;
    }

    // Format B: Camera:MotionPhoto="1" + Container:Item with Mime="video/mp4" or Semantic="MotionPhoto" and Length="..."
    const hasMotionFlag = /MotionPhoto\s*=\s*["']1["']/.test(xmp) || /<[^:>]*:MotionPhoto>\s*1\s*</.test(xmp);
    if (hasMotionFlag) {
      // Find any Item block referencing video/mp4 or MotionPhoto with a numeric Length (attribute or element syntax).
      const itemBlocks = xmp.match(/<[^>]*Item\b[\s\S]*?(?:\/>|<\/[^>]*Item>)/g) ?? [];
      for (const block of itemBlocks) {
        if (!/video\/(?:mp4|quicktime)|MotionPhoto/i.test(block)) continue;
        const lenMatch = /Length\s*=\s*["'](\d+)["']/.exec(block) ?? /<[^:>]*:Length>\s*(\d+)\s*</.exec(block);
        if (!lenMatch) continue;
        const len = Number(lenMatch[1]);
        const start = bytes.length - len;
        if (len >= MIN_MP4_BYTES && isFtypBox(bytes, start)) return start;
      }
    }
  }

  // 2. Samsung Motion Photo marker: "MotionPhoto_Data" followed immediately by MP4 ftyp box.
  const samsung = indexOfAscii(bytes, 'MotionPhoto_Data', 0);
  if (samsung >= 0) {
    const start = samsung + 'MotionPhoto_Data'.length;
    if (bytes.length - start >= MIN_MP4_BYTES && isFtypBox(bytes, start)) return start;
  }

  // 3. Fallback when XMP declared MotionPhoto/MicroVideo but offset wasn't standard: scan for an MP4 ftyp box after JPEG header.
  if (xmp && (/MotionPhoto\s*=\s*["']1["']|MicroVideo\s*=\s*["']1["']/.test(xmp))) {
    let from = 64;
    while (from < bytes.length - MIN_MP4_BYTES) {
      const hit = indexOfAscii(bytes, 'ftyp', from);
      if (hit < 4) break;
      if (isFtypBox(bytes, hit - 4)) return hit - 4;
      from = hit + 4;
    }
  }

  return null;
}

/** Extracts an embedded Motion Photo MP4 clip from a JPEG/HEIC Blob, or returns null for regular still photos. */
export async function extractMotionVideo(blob: Blob): Promise<{ blob: Blob; mime: string } | null> {
  if (blob.size < MIN_MP4_BYTES + 64 || blob.size > 80 * 1024 * 1024) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const offset = findMotionVideoOffset(bytes);
  if (offset === null) return null;
  const clip = bytes.subarray(offset);
  if (clip.length < MIN_MP4_BYTES) return null;
  return { blob: new Blob([clip], { type: 'video/mp4' }), mime: 'video/mp4' };
}

const isPictureFile = (f: File) => (f.type.startsWith('image/') && f.type !== 'image/svg+xml') || isHeicFile(f) || isRawFile(f);

/** Lowercase filename without extension (e.g. "IMG_4127.HEIC" -> "img_4127"). */
function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).trim().toLowerCase();
}

export interface PairedUploadFile {
  file: File;
  /** Companion Apple Live Photo `.MOV`/`.MP4` clip paired with `file` when uploaded together. */
  motionVideo?: File;
}

/**
 * Pairs Apple Live Photo still + companion `.MOV`/`.MP4` files uploaded together (e.g. `IMG_4127.HEIC` + `IMG_4127.MOV`
 * sharing a basename where the video is <= 30 MB), returning the deduplicated list in original order.
 */
export function pairLivePhotoFiles(files: readonly File[]): PairedUploadFile[] {
  const photosByStem = new Map<string, number>();
  const videosByStem = new Map<string, number>();
  files.forEach((f, idx) => {
    const stem = stemOf(f.name);
    if (!stem) return;
    if (isPictureFile(f) && !photosByStem.has(stem)) photosByStem.set(stem, idx);
    else if (isVideoFile(f) && f.size > 0 && f.size <= MAX_LIVE_PAIR_BYTES && !videosByStem.has(stem)) videosByStem.set(stem, idx);
  });

  const consumedVideos = new Set<number>();
  const pairs = new Map<number, File>();
  for (const [stem, photoIdx] of photosByStem) {
    const videoIdx = videosByStem.get(stem);
    if (videoIdx !== undefined) {
      pairs.set(photoIdx, files[videoIdx]);
      consumedVideos.add(videoIdx);
    }
  }

  const out: PairedUploadFile[] = [];
  files.forEach((file, idx) => {
    if (consumedVideos.has(idx)) return;
    const motionVideo = pairs.get(idx);
    out.push(motionVideo ? { file, motionVideo } : { file });
  });
  return out;
}
