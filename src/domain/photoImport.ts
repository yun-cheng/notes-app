import { localOffset } from './photoInfo';
import { readZip } from './unzip';
import { pairLivePhotoFiles } from '../photos/motionPhoto';
import { isPictureFile } from '../photos/raw';
import { isVideoFile } from '../photos/video';

/** Metadata recovered from a Google Takeout sidecar `.json` file beside a photo or video. */
export interface TakeoutMeta {
  /** ISO-8601 UTC timestamp from `photoTakenTime` (falling back to `creationTime`). */
  taken?: string;
  lat?: number;
  lng?: number;
  description?: string;
  favorite?: boolean;
  album?: string;
}

export interface ImportMediaItem {
  path: string;
  kind: 'photo' | 'video';
  /** Its name, type and size; from a ZIP, its bytes come only with `open`. */
  file: File;
  /** The file itself, and its Live Photo clip, read from a ZIP as they're imported. */
  open(): Promise<{ file: File; motionVideo?: File }>;
  /** Companion Apple Live Photo `.MOV`/`.MP4` clip paired from the same folder. */
  motionVideo?: File;
  meta?: TakeoutMeta;
}

export interface ImportPlan {
  items: ImportMediaItem[];
  photos: number;
  videos: number;
  livePhotos: number;
  withSidecar: number;
  skipped: number;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  '3gp': 'video/3gpp',
  avi: 'video/x-msvideo',
  json: 'application/json',
};

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

const baseName = (path: string): string => {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
};

const dirName = (path: string): string => {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(0, slash + 1) : '';
};

const normPath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/+/, '');

/** Skips macOS / Windows archive metadata clutter. */
export function isJunkPath(path: string): boolean {
  const p = normPath(path);
  if (!p || p.endsWith('/')) return true;
  const parts = p.split('/');
  if (parts.some((seg) => seg === '__MACOSX' || seg === '.Trash')) return true;
  const base = parts[parts.length - 1];
  return base.startsWith('._') || base === '.DS_Store' || base.toLowerCase() === 'thumbs.db';
}

const isZipFile = (file: File) => file.name.toLowerCase().endsWith('.zip') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';

const MAX_TIME_MS = 253_402_300_799_000;
const MAX_ZIP_ENTRIES = 50_000;
const MAX_JSON_SIDECAR_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_JSON_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_ENTRY_BYTES = 256 * 1024 * 1024;

/** Parses a Google Takeout photo/video sidecar JSON string, or returns null if not a Takeout media record. */
export function parseTakeoutJson(text: string): TakeoutMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const hasTakeoutShape =
    'photoTakenTime' in obj ||
    'creationTime' in obj ||
    'geoData' in obj ||
    'geoDataExif' in obj ||
    'favorited' in obj ||
    ('title' in obj && 'description' in obj);
  if (!hasTakeoutShape) return null;

  const meta: TakeoutMeta = {};

  // Timestamp: prefer photoTakenTime.timestamp, fall back to creationTime.timestamp.
  for (const field of ['photoTakenTime', 'creationTime'] as const) {
    const rec = obj[field];
    if (rec && typeof rec === 'object' && 'timestamp' in rec) {
      const sec = Number((rec as { timestamp?: unknown }).timestamp);
      const ms = sec * 1000;
      if (Number.isFinite(ms) && ms > 0 && ms <= MAX_TIME_MS) {
        // Strip fractional milliseconds so `taken` matches `PhotoFacts` (`YYYY-MM-DDTHH:mm:ssZ`).
        meta.taken = new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
        break;
      }
    }
  }

  // Coordinates: prefer geoData (user-edited in Google Photos), fall back to geoDataExif; ignore (0, 0) placeholders.
  for (const field of ['geoData', 'geoDataExif'] as const) {
    const rec = obj[field];
    if (rec && typeof rec === 'object') {
      const lat = Number((rec as { latitude?: unknown }).latitude);
      const lng = Number((rec as { longitude?: unknown }).longitude);
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        Math.abs(lat) <= 90 &&
        Math.abs(lng) <= 180 &&
        (Math.abs(lat) > 1e-6 || Math.abs(lng) > 1e-6)
      ) {
        meta.lat = Math.round(lat * 1e6) / 1e6;
        meta.lng = Math.round(lng * 1e6) / 1e6;
        break;
      }
    }
  }

  if (typeof obj.description === 'string') {
    const desc = obj.description.trim();
    if (desc) meta.description = desc;
  }
  if (obj.favorited === true) meta.favorite = true;

  return Object.keys(meta).length ? meta : null;
}

const GENERIC_TAKEOUT_DIRS = /^(takeout|google photos|photos from \d{4}|archive|trash|failed videos)$/i;

function albumFromPath(path: string): string | undefined {
  const parts = normPath(path).split('/');
  if (parts.length < 2) return undefined;
  const folder = parts[parts.length - 2].trim();
  if (!folder || GENERIC_TAKEOUT_DIRS.test(folder)) return undefined;
  return folder;
}

/**
 * Matches a photo/video path to its Google Takeout sidecar JSON text, handling Takeout's naming quirks:
 * `<file>.json`, `<file>.supplemental-metadata.json`, `<file>.suppl*.json`, 46-char filename truncation,
 * numbered duplicate suffixes (`IMG_1234(1).jpg` -> `IMG_1234.jpg(1).json`), and `title` fallback in the same folder.
 */
export function matchTakeoutSidecar(
  mediaPath: string,
  jsonByLowerPath: ReadonlyMap<string, string>,
  jsonByDirTitle?: ReadonlyMap<string, string>,
): string | null {
  const norm = normPath(mediaPath);
  const dir = dirName(norm).toLowerCase();
  const name = baseName(norm);
  const lowerName = name.toLowerCase();

  const directCandidates = [
    `${dir}${lowerName}.json`,
    `${dir}${lowerName}.supplemental-metadata.json`,
    `${dir}${lowerName}.supplemental-metadat.json`,
    `${dir}${lowerName}.supplemental-meta.json`,
    `${dir}${lowerName}.suppl.json`,
    `${dir}${lowerName.slice(0, 46)}.json`,
  ];
  for (const key of directCandidates) {
    const hit = jsonByLowerPath.get(key);
    if (hit !== undefined) return hit;
  }

  // Numbered duplicates: Takeout writes `IMG_1234(1).jpg` alongside `IMG_1234.jpg(1).json` or `...supplemental-metadata(1).json`.
  const dup = /^(.+)\((\d+)\)(\.[^.]+)$/.exec(lowerName);
  if (dup) {
    const base = `${dup[1]}${dup[3]}`;
    const num = dup[2];
    const dupCandidates = [
      `${dir}${base}(${num}).json`,
      `${dir}${base}.supplemental-metadata(${num}).json`,
      `${dir}${base}.supplemental-metadat(${num}).json`,
      `${dir}${base}.suppl(${num}).json`,
    ];
    for (const key of dupCandidates) {
      const hit = jsonByLowerPath.get(key);
      if (hit !== undefined) return hit;
    }
  }

  // Fallback: match by JSON `title` inside the same directory.
  if (jsonByDirTitle) {
    const byTitle = jsonByDirTitle.get(`${dir}${lowerName}`);
    if (byTitle !== undefined) return byTitle;
  }

  return null;
}

interface RawEntry {
  path: string;
  file: File;
}

/**
 * Unpacks picked files, folders, or ZIP archives (Google Takeout, iCloud Photos export, or local folders), pairs
 * Apple Live Photos per directory, and matches Google Takeout `.json` sidecars to each photo or video.
 */
export async function collectImportItems(files: readonly File[]): Promise<ImportPlan> {
  const mediaEntries: RawEntry[] = [];
  const packed = new Map<File, () => Promise<File>>();
  const opened = async (file: File) => (await packed.get(file)?.()) ?? file;
  const jsonByLowerPath = new Map<string, string>();
  const jsonByDirTitle = new Map<string, string>();
  let skipped = 0;
  let totalZipEntries = 0;
  let totalJsonBytes = 0;

  const ingestJson = (path: string, text: string) => {
    const norm = normPath(path);
    const lower = norm.toLowerCase();
    jsonByLowerPath.set(lower, text);
    try {
      const parsed = JSON.parse(text) as { title?: unknown };
      if (typeof parsed?.title === 'string' && parsed.title.trim()) {
        const key = `${dirName(norm).toLowerCase()}${parsed.title.trim().toLowerCase()}`;
        if (!jsonByDirTitle.has(key)) jsonByDirTitle.set(key, text);
      }
    } catch {
      // Ignore malformed JSON.
    }
  };

  for (const file of files) {
    if (isZipFile(file)) {
      const entries = await readZip(file);
      totalZipEntries += entries.length;
      if (totalZipEntries > MAX_ZIP_ENTRIES) {
        throw new Error(`That archive has more than ${MAX_ZIP_ENTRIES.toLocaleString()} entries and can’t be imported at once.`);
      }
      for (const entry of entries) {
        if (isJunkPath(entry.path) || !entry.size) continue;
        const path = normPath(entry.path);
        const name = baseName(path);
        const ext = extOf(name);
        if (ext === 'json') {
          if (entry.size > MAX_JSON_SIDECAR_BYTES || totalJsonBytes >= MAX_TOTAL_JSON_BYTES) {
            skipped++;
            continue;
          }
          const remaining = Math.min(MAX_JSON_SIDECAR_BYTES, MAX_TOTAL_JSON_BYTES - totalJsonBytes);
          let blob: Blob;
          try {
            blob = await entry.open(remaining);
          } catch {
            skipped++;
            continue;
          }
          totalJsonBytes += blob.size;
          ingestJson(path, await blob.text());
          continue;
        }
        // Stands for it until it's imported: its name, type and size, without its bytes.
        const standIn = Object.defineProperty(new File([], name, { type: MIME_BY_EXT[ext] ?? '' }), 'size', { value: entry.size });
        if (isPictureFile(standIn) || isVideoFile(standIn)) {
          packed.set(standIn, async () => new File([await entry.open(MAX_MEDIA_ENTRY_BYTES)], name, { type: standIn.type }));
          mediaEntries.push({ path, file: standIn });
        } else {
          skipped++;
        }
      }
      continue;
    }

    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    const path = normPath(rel || file.name);
    if (isJunkPath(path)) continue;
    if (extOf(path) === 'json') {
      if (file.size > MAX_JSON_SIDECAR_BYTES || totalJsonBytes + file.size > MAX_TOTAL_JSON_BYTES) {
        skipped++;
        continue;
      }
      totalJsonBytes += file.size;
      ingestJson(path, await file.text());
      continue;
    }
    if (isPictureFile(file) || isVideoFile(file)) {
      mediaEntries.push({ path, file });
    } else {
      skipped++;
    }
  }

  // Group by directory before pairing Apple Live Photos so identical filenames in different folders never cross-pair.
  const byDir = new Map<string, RawEntry[]>();
  for (const entry of mediaEntries) {
    const d = dirName(entry.path).toLowerCase();
    (byDir.get(d) ?? byDir.set(d, []).get(d)!).push(entry);
  }

  const items: ImportMediaItem[] = [];
  let photos = 0;
  let videos = 0;
  let livePhotos = 0;
  let withSidecar = 0;

  for (const entries of byDir.values()) {
    const pathByFile = new Map<File, string>();
    for (const e of entries) pathByFile.set(e.file, e.path);
    const paired = pairLivePhotoFiles(entries.map((e) => e.file));
    for (const { file, motionVideo } of paired) {
      const path = pathByFile.get(file) ?? file.name;
      const kind: 'photo' | 'video' = isPictureFile(file) ? 'photo' : 'video';
      const jsonText = matchTakeoutSidecar(path, jsonByLowerPath, jsonByDirTitle);
      const parsed = jsonText ? parseTakeoutJson(jsonText) : null;
      const album = albumFromPath(path);
      const meta: TakeoutMeta | undefined = parsed || album ? { ...(parsed ?? {}), ...(album ? { album } : {}) } : undefined;
      if (parsed) withSidecar++;
      if (kind === 'photo') {
        photos++;
        if (motionVideo) livePhotos++;
      } else {
        videos++;
      }
      items.push({ path, kind, file, open: async () => ({ file: await opened(file), ...(motionVideo ? { motionVideo: await opened(motionVideo) } : {}) }), ...(motionVideo ? { motionVideo } : {}), ...(meta ? { meta } : {}) });
    }
  }

  return { items, photos, videos, livePhotos, withSidecar, skipped };
}

/**
 * When a photo was taken, from its own file and its Takeout record. The record has only the moment, in UTC, which
 * would put a morning in Taipei on the day before: so when both say the same moment, whatever the zone, the file's
 * is kept, on its camera's clock. A date corrected in Google Photos, or one the file doesn't say, is put on this
 * device's clock, the likeliest of any.
 */
export function takenFrom(file: string | undefined, record: string | undefined): string | undefined {
  if (!record) return file;
  const at = Date.parse(record);
  if (!Number.isFinite(at) || Math.abs(at) > MAX_TIME_MS) return file;
  if (file) {
    const zoned = /([+-]\d{2}:\d{2}|Z)$/.test(file);
    const fileAt = Date.parse(zoned ? file : `${file}Z`);
    if (Number.isFinite(fileAt)) {
      const off = Math.abs(fileAt - at) / 60_000;
      // Without a zone of its own, the two differ by the zone's offset: up to 14 hours, in quarters of one.
      if (zoned ? off <= 2 : off <= 14 * 60 + 2 && Math.min(off % 15, 15 - (off % 15)) <= 2) return file;
    }
  }
  const zone = localOffset(new Date(at));
  const [, sign, h, m] = /([+-])(\d{2}):(\d{2})/.exec(zone)!;
  const shifted = at + (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(m)) * 60_000;
  if (!Number.isFinite(shifted) || Math.abs(shifted) > MAX_TIME_MS) return file;
  return new Date(shifted).toISOString().slice(0, 19) + zone;
}
