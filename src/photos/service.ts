import { HEADER_BYTES, headerBytesNeeded, openAttachment, readHeader, sealAttachment, sealedFacts, sealedVault, type SealedFacts } from '../crypto/attachmentSeal';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { isMotion, isOriginal, motionId, originalId, posterId, type PhotoCamera, type PhotoFacts, type PhotoMotion, type PhotoOriginal } from '../domain/content';
import type { PlacePatch } from '../domain/exifPlace';
import type { PhotoPlace } from '../domain/photoPlaces';
import type { JSONNode } from '../domain/types';
import type { PhotoPlaces } from './places';
import type { PhotoVisionStore } from './vision';
import type { PhotoPeopleStore } from './people';
import { extractMotionVideo } from './motionPhoto';
import { blankVideoPlace, readVideoMeta } from './videoMeta';
import type { VideoMeta } from '../domain/videoMeta';
import { readPhotoFacts, withoutPlace } from './exif';
import type { PhotoInspector, PhotoRecord, PhotoStore, PhotoTransport, PreparedPhoto, VideoFacts } from './types';
import { videoType } from './video';

export type PhotoProblem = 'needs_drive' | 'not_configured' | 'offline' | 'expired' | 'error' | null;

export interface PhotoState {
  /** Photos added on this device that the server doesn't have yet. */
  pending: number;
  /** Why uploading is stuck, if it is. */
  problem: PhotoProblem;
  /** The spaces with photos waiting because their owner's Google Drive isn't connected. */
  noDrive: string[];
  /** A big one going up in pieces now, and how far along it is, from 0 to 1. */
  sending: { id: string; done: number } | null;
}

/** What a video's block keeps (`FileInfo`). */
export interface VideoAttrs {
  id: string;
  name: string;
  mime: string;
  size: number;
  poster: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  /** When and on what it was shot, as its file says (since 2026-12-06). */
  taken?: string;
  camera?: PhotoCamera;
}

const RETRY_MS = 60_000;
/** The largest file the server takes (MAX_FILE_BYTES there), and the largest video (MAX_VIDEO_BYTES). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
/** The largest original kept beside a shrunk photo (MAX_ORIGINAL_BYTES on the server): a camera's RAW fits. */
export const MAX_ORIGINAL_BYTES = 200 * 1024 * 1024;
const INSPECTOR: PhotoInspector = { read: readPhotoFacts, clean: withoutPlace };
const NOTHING_KNOWN: VideoFacts = { poster: null, width: null, height: null, duration: null };
const SEALED_TYPE = 'application/octet-stream';

/**
 * Said of a file this browser isn't allowed to read. A picture copied in an app that keeps its files to itself, as
 * Telegram does on a Mac, comes to the page only as that app's file, which macOS won't let the browser open, and
 * there's nothing else on the clipboard to take instead. Without this, saving it failed as "DataError Failed to write
 * blobs (IOError)".
 */
export const UNREADABLE = 'This browser isn’t allowed to read that file, as with a picture copied in an app that keeps its files to itself (Telegram on a Mac does). Save it to a folder first, then add it from there.';

/** Throws, saying why, for a file the browser can't read: picked, pasted or dropped from somewhere it may not open. */
async function mustRead(blob: Blob): Promise<void> {
  try {
    await blob.slice(0, 1).arrayBuffer();
  } catch {
    throw new Error(UNREADABLE);
  }
}
/**
 * The largest fetched from the server that's kept on this device. A longer video plays from the server each time,
 * as one not sealed streams, rather than filling the device's storage: a sealed one is fetched whole each time.
 */
export const KEEP_BYTES = 64 * 1024 * 1024;

/** The vault keys open on this device (the `Keyring`), to seal what's added to an encrypted vault and open it again. */
export interface VaultKeys {
  isEncrypted(vaultId: string): boolean;
  key(vaultId: string): CryptoKey | undefined;
  /** Whether any of the account's vaults is encrypted: until one is, nothing on the server is sealed. */
  anyEncrypted(): boolean;
  subscribe(listener: () => void): () => void;
}

/** Thrown adding to an encrypted vault that isn't open here, as what's added to it is sealed with its key. */
export class VaultClosed extends Error {}

/** Thrown showing a sealed one its vault's key doesn't open: damaged, or sealed with another key. Asking again won't help. */
export class SealedUnreadable extends Error {}

/** A file's size for people: "820 KB", "3.4 MB", "15 GB", "2 TB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes >= 1024 ** 4) return `${+(bytes / 1024 ** 4).toFixed(1)} TB`;
  if (bytes >= 1024 ** 3) return `${+(bytes / 1024 ** 3).toFixed(1)} GB`;
  const mb = bytes / 1024 / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** Why a file can't be attached as it is (too big to upload, or empty), or null when it can. */
export function fileProblem(file: File): string | null {
  if (file.size > MAX_FILE_BYTES) return `${file.name || 'That file'} is ${fileSize(file.size)}. Files can be up to ${fileSize(MAX_FILE_BYTES)}.`;
  if (!file.size) return `${file.name || 'That file'} is empty.`;
  return null;
}

/**
 * Photos are saved on the device first and uploaded in the background, so adding one works
 * offline. A photo from another device is fetched once and then kept here.
 */
export class PhotoService {
  private state: PhotoState = { pending: 0, problem: null, noDrive: [], sending: null };
  private listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private disposed = false;
  private urls = new Map<string, Promise<string | null>>();
  /** Shrunk copies for thumbnails, by ID and size, the least recently asked for let go past `MAX_THUMBS`. */
  private thumbs = new Map<string, Promise<string | null>>();
  /** The vault each sealed one shown here is in, so it stops showing once that vault locks. */
  private opened = new Map<string, string>();
  /** Whether each the server has is sealed, from the server's list or else its start. */
  private sealedThere = new Map<string, boolean>();
  /** The start of each fetched from the server, which never changes, so the Trash refreshing fetches none again. */
  private starts = new Map<string, Uint8Array>();
  /** In-flight remote attachment downloads deduplicated by ID so concurrent `url()` + `thumbUrl()` fetch/decrypt once. */
  private inflightDownloads = new Map<string, Promise<Blob | null>>();

  constructor(
    private store: PhotoStore,
    private transport: PhotoTransport,
    private prepare: (file: Blob) => Promise<PreparedPhoto>,
    private newId: () => string = () => crypto.randomUUID(),
    private now: () => number = Date.now,
    private probe: (file: Blob) => Promise<VideoFacts> = async () => NOTHING_KNOWN,
    private keys: VaultKeys | null = null,
    private inspect: PhotoInspector = INSPECTOR,
  ) {
    keys?.subscribe(() => this.dropLocked());
  }

  /** Forgets the addresses of sealed ones whose vault is locked now, so nothing of a locked vault stays readable in memory. */
  private dropLocked() {
    for (const [id, vaultId] of this.opened) {
      if (this.keys?.key(vaultId)) continue;
      this.opened.delete(id);
      const url = this.urls.get(id);
      this.urls.delete(id);
      void url?.then((u) => u && URL.revokeObjectURL(u), () => undefined);
      this.dropThumbs(id);
    }
  }

  private dropThumbs(id?: string) {
    for (const [key, url] of this.thumbs) {
      if (id !== undefined && !key.startsWith(`${id}@`)) continue;
      this.thumbs.delete(key);
      void url.then((u) => u && URL.revokeObjectURL(u), () => undefined);
    }
  }

  private pruneOpened(id: string) {
    if (this.urls.has(id)) return;
    for (const key of this.thumbs.keys()) {
      if (key.startsWith(`${id}@`)) return;
    }
    this.opened.delete(id);
  }

  /** Revokes and clears all cached object URLs and thumbnails (called on account switch / teardown). */
  dispose() {
    this.disposed = true;
    for (const url of this.urls.values()) void url.then((u) => u && URL.revokeObjectURL(u), () => undefined);
    this.urls.clear();
    this.opened.clear();
    this.dropThumbs();
  }

  /**
   * Keeps one added here, to upload: sealed with its vault's key when that vault is encrypted, so neither this
   * device's storage nor the server holds it readable. Its name, type and shape go in the seal.
   */
  private async keep(record: PhotoRecord, facts: Omit<SealedFacts, 'size'>, seal = !!this.keys?.isEncrypted(record.vaultId)): Promise<void> {
    await mustRead(record.blob);
    if (!seal) return this.store.putPhoto(record);
    const key = this.keys?.key(record.vaultId);
    if (!key) throw new VaultClosed('Open the space first.');
    const blob = await sealAttachment(key, record.blob, record.id, record.vaultId, facts);
    await this.store.putPhoto({ id: record.id, vaultId: record.vaultId, blob, mime: SEALED_TYPE, width: null, height: null, sealed: 1, uploaded: 0, addedAt: record.addedAt });
  }

  /**
   * A sealed one opened with its vault's key, with what it says of itself; one not sealed as it is. Null while that
   * vault is locked here; `SealedUnreadable` if its key doesn't open it.
   */
  private async open(blob: Blob, id: string): Promise<{ blob: Blob; facts: SealedFacts | null } | null> {
    const vaultId = await sealedVault(blob);
    if (!vaultId) return { blob, facts: null };
    const key = this.keys?.key(vaultId);
    if (!key) return null;
    const opened = await openAttachment(key, blob, id);
    // Locked while it was being opened: it isn't shown, or kept in memory.
    if (!this.keys?.key(vaultId)) return null;
    if (!opened) throw new SealedUnreadable(`Attachment ${id} doesn't open with its space's key.`);
    this.opened.set(id, vaultId);
    return opened;
  }

  /** This device's copy, as kept: sealed, for one in an encrypted vault. */
  local = (id: string) => this.store.getPhoto(id);

  /**
   * Copies a photo or file under a new ID for `vaultId`, sealed or not as `seal` says, to replace it in its entries
   * when its vault starts or stops being encrypted: the server keeps one as it came, so the old can't become the
   * new. `facts` are what its block says of it (a file's name and type, a video's shape and length); a sealed one
   * says the rest itself. False when it can't be had now: not on the server yet, offline, or sealed in a vault
   * locked here.
   */
  async copyAs(id: string, by: string, vaultId: string, seal: boolean, facts: { file: boolean } & Partial<Omit<SealedFacts, 'size'>>, clean: boolean | 'video' = false): Promise<boolean | PlacePatch | null> {
    const local = await this.store.getPhoto(id);
    const raw = local?.blob ?? (await this.transport.download(id).catch(() => null));
    const opened = raw && (await this.open(raw, id).catch(() => null));
    if (!opened) return false;
    // A photo's original sealed for a space that doesn't share where photos were taken: taken out first, as the
    // server can't take it out of a sealed one, what was taken kept for its owner (`clean`).
    // A video's: the few bytes saying where it was shot blanked, found in its header (`readVideoMeta`).
    const cleaned =
      clean === 'video'
        ? await readVideoMeta(opened.blob)
            .then((said) => (said.unread ? null : blankVideoPlace(opened.blob, said.placeBytes)))
            .catch(() => null)
        : clean
          ? await this.inspect.clean(opened.blob, true)
          : null;
    if (clean && !cleaned) return null;
    const blob = cleaned?.blob ?? opened.blob;
    const told: Partial<SealedFacts> = opened.facts ?? (local ? { mime: local.mime, name: local.file?.name, width: local.width, height: local.height, duration: local.duration } : {});
    const mime = facts.mime || told.mime || blob.type || SEALED_TYPE;
    const name = facts.name ?? told.name ?? 'Untitled';
    const shape = { width: facts.width ?? told.width ?? null, height: facts.height ?? told.height ?? null, duration: facts.duration ?? told.duration ?? null };
    await this.keep(
      { id: by, vaultId, ...(facts.file ? { file: { name } } : {}), blob, mime, ...shape, uploaded: 0, addedAt: this.now() },
      { mime, ...(facts.file ? { name } : {}), ...shape },
      seal,
    );
    this.publish({ pending: this.state.pending + 1 });
    // When decrypting (`!seal`) while the vault is still marked encrypted, defer upload until `vaults.encryption` is cleared.
    if (seal || !this.keys?.isEncrypted(vaultId)) void this.upload();
    return cleaned ? cleaned.patch : true;
  }

  /** Notes which of the server's are sealed (`GET /attachments`), so a video's start needn't be fetched to tell. */
  learn(stored: readonly { id: string; sealed?: number }[]) {
    for (const a of stored) this.sealedThere.set(a.id, !!a.sealed);
  }

  /**
   * Whether one the server has, and this device doesn't, is sealed: from the server's list, or else its first bytes.
   * Only an answer the server gave is kept: offline, or not uploaded yet, it's asked again next time.
   */
  private async isSealedThere(id: string): Promise<boolean> {
    if (!this.keys?.anyEncrypted() || !this.transport.start) return false;
    const known = this.sealedThere.get(id);
    if (known !== undefined) return known;
    const start = await this.startThere(id);
    if (!start) return false;
    const sealed = !!readHeader(start);
    this.sealedThere.set(id, sealed);
    return sealed;
  }

  /** One's first bytes on the server, enough for its header, fetched once; null when the server didn't answer, to ask again. */
  private async startThere(id: string): Promise<Uint8Array | null> {
    const known = this.starts.get(id);
    if (known) return known;
    let start = (await this.transport.start?.(id, HEADER_BYTES).catch(() => null)) ?? null;
    if (!start) return null;
    const need = headerBytesNeeded(start);
    if (need) {
      const extended = (await this.transport.start?.(id, need).catch(() => null)) ?? null;
      if (!extended || extended.length < need) return null;
      start = extended;
    }
    this.starts.set(id, start);
    return start;
  }

  /**
   * What a sealed one is (its type, name, size and shape), from its start, here or on the server; null for one not
   * sealed, or in a vault locked here. The server knows none of it.
   */
  async sealedFacts(id: string): Promise<SealedFacts | null> {
    const local = await this.store.getPhoto(id);
    let start: Uint8Array | null = null;
    if (local) {
      if (local.sealed) {
        start = new Uint8Array(await local.blob.slice(0, HEADER_BYTES).arrayBuffer());
        const need = headerBytesNeeded(start);
        if (need && need <= local.blob.size) start = new Uint8Array(await local.blob.slice(0, need).arrayBuffer());
      }
    } else {
      start = await this.startThere(id);
    }
    if (!start) return null;
    const header = readHeader(start);
    const key = header && this.keys?.key(header.vaultId);
    return key ? sealedFacts(key, start, id) : null;
  }

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private publish(change: Partial<PhotoState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((l) => l());
  }

  /**
   * Adds a photo or video and returns the block an entry shows it with. Where it was taken is kept apart from the
   * entry, for whoever added it, and the others where the space shares it: `at`, else what its file says, and
   * `placed` tells whether the file did.
   */
  async addBlock(
    kind: 'photo' | 'video',
    file: File | Blob,
    vaultId: string,
    { motionVideo, at, id, skipVision, skipPlaces }: { motionVideo?: File; at?: { lat: number; lng: number }; id?: string; skipVision?: boolean; skipPlaces?: boolean } = {},
  ): Promise<{ node: JSONNode; placed: boolean }> {
    const sharePlaces = !!this.places?.sharesPlaces(vaultId);
    const added = async () => {
      if (kind === 'video') {
        const { place, ...attrs } = await this.addVideo(file as File, vaultId, { sharePlaces, id, skipVision });
        return { place, attrs };
      }
      const { id: photoId, width, height, facts, place } = await this.addPhoto(file, vaultId, { sharePlaces, motionVideo, id, skipVision });
      return { place, attrs: { id: photoId, ...(width && height ? { width, height } : {}), ...facts } };
    };
    const { place, attrs } = await added();
    if (!skipPlaces && (place || at)) await this.places?.put(attrs.id, vaultId, { ...place, ...at });
    return { node: { type: kind === 'photo' ? 'photo' : 'file', attrs: { ...attrs } }, placed: !skipPlaces && !!(place?.lat || place?.lng) };
  }

  /** Shrinks and saves a photo for a card in `vaultId`, and returns its ID right away. */
  async add(file: Blob, vaultId: string): Promise<string> {
    return (await this.addPhoto(file, vaultId)).id;
  }

  /**
   * `add`, telling the size the photo is kept at too, for its block to keep, so its shape is known before it loads,
   * and what its file says of it (`PhotoFacts`). A photo shrunk for showing keeps its original beside it, as it came
   * (since 2026-12-05), sent up after it and dropped from this device once the server has it.
   *
   * Where it was taken isn't in the block, which everyone in the space reads: it comes back as `place`, for its owner's
   * own record (`PhotoPlace`). The copy shown never says it: a photo kept as it is has it taken out. Nor does the
   * original in an encrypted space that doesn't share photo locations (`sharePlaces`), as the server can't take it
   * out of a sealed one as it sends it on; elsewhere the original keeps it, and the server takes it out for others.
   * What's taken out is in `place.patches`, to put back for the owner. A photo it can't be taken out of where it must
   * isn't added as it is: the original is left out, or the photo, kept as it is, isn't added, saying why.
   */
  async addPhoto(
    file: Blob,
    vaultId: string,
    { sharePlaces = false, motionVideo, id: fixedId, skipVision = false }: { sharePlaces?: boolean; motionVideo?: File; id?: string; skipVision?: boolean } = {},
  ): Promise<{ id: string; width: number | null; height: number | null; facts: PhotoFacts; place?: PhotoPlace }> {
    await mustRead(file);
    const [prepared, read, embeddedMotion] = await Promise.all([
      this.prepare(file),
      this.inspect.read(file).catch((): PhotoFacts => ({})),
      motionVideo ? Promise.resolve(null) : extractMotionVideo(file).catch(() => null),
    ]);
    const { place: at, ...facts }: PhotoFacts = read;
    const id = fixedId ?? this.newId();
    const added = this.now();
    const patches: Record<string, PlacePatch> = {};
    let shown = prepared.blob;
    if (shown === file) {
      const clean = await this.inspect.clean(file);
      if (!clean) throw new Error('This photo says where it was taken, and that couldn’t be taken out of it, so it wasn’t added.');
      shown = clean.blob;
      if (clean.patch.length) patches[id] = clean.patch;
    }
    const savedIds: string[] = [];
    const sealed = !!this.keys?.isEncrypted(vaultId);
    try {
      await this.keep({ id, vaultId, ...prepared, blob: shown, uploaded: 0, addedAt: added }, { mime: prepared.mime, width: prepared.width, height: prepared.height });
      savedIds.push(id);
      if (prepared.blob !== file && file.size <= MAX_ORIGINAL_BYTES) {
        const clean = sealed && !sharePlaces ? await this.inspect.clean(file, true) : null;
        const kept = sealed && !sharePlaces ? clean?.blob : file;
        if (kept) {
          const mime = (file.type && file.type !== SEALED_TYPE ? file.type : prepared.sourceMime) || file.type || SEALED_TYPE;
          const name = (file instanceof File && file.name) || `Photo.${mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg'}`;
          const original: PhotoOriginal = { id: originalId(id), name, mime, size: kept.size, width: prepared.source?.width ?? null, height: prepared.source?.height ?? null };
          await this.keep({ id: original.id, vaultId, file: { name }, blob: kept, mime, width: original.width, height: original.height, uploaded: 0, addedAt: added + 1 }, { mime, name, width: original.width, height: original.height });
          savedIds.push(original.id);
          if (clean?.patch.length) patches[original.id] = clean.patch;
          facts.original = original;
        }
      }
      const motionSource = motionVideo ? { blob: motionVideo as Blob, mime: videoType(motionVideo), file: motionVideo } : embeddedMotion ? { blob: embeddedMotion.blob, mime: embeddedMotion.mime, file: new File([embeddedMotion.blob], 'motion.mp4', { type: embeddedMotion.mime }) } : null;
      if (motionSource && motionSource.blob.size > 0 && motionSource.blob.size <= MAX_VIDEO_BYTES) {
        // A sticker's animation (`STICKER_ANIMATION_MIME`) is no video: nothing to probe, and nothing in it says where.
        const clip = motionSource.mime.startsWith('video/');
        const [vFacts, vMeta] = clip
          ? await Promise.all([
              this.probe(motionSource.file).catch(() => NOTHING_KNOWN),
              readVideoMeta(motionSource.file).catch((): VideoMeta & { unread?: boolean } => ({ placeBytes: [], unread: true })),
            ])
          : [NOTHING_KNOWN, { placeBytes: [] } as VideoMeta & { unread?: boolean }];
        // Fail closed: if a Live Photo clip's GPS metadata couldn't be inspected before sealing in a private-location space, omit the clip.
        if (!(clip && sealed && !sharePlaces && vMeta.unread)) {
          const blank = sealed && !sharePlaces && vMeta.placeBytes.length ? await blankVideoPlace(motionSource.file, vMeta.placeBytes) : null;
          const mId = motionId(id);
          const mBlob = blank?.blob ?? motionSource.blob;
          const motion: PhotoMotion = { id: mId, mime: motionSource.mime, size: mBlob.size, ...(vFacts.duration ? { duration: vFacts.duration } : {}) };
          await this.keep(
            { id: mId, vaultId, file: { name: motionSource.file.name }, blob: mBlob, mime: motion.mime, width: vFacts.width, height: vFacts.height, duration: vFacts.duration, uploaded: 0, addedAt: added + 2 },
            { mime: motion.mime, name: motionSource.file.name, width: vFacts.width, height: vFacts.height, duration: vFacts.duration },
          );
          savedIds.push(mId);
          if (blank?.patch.length) patches[mId] = blank.patch;
          facts.motion = motion;
        }
      }
    } catch (err) {
      await Promise.all(savedIds.map((sid) => this.store.deletePhoto(sid).catch(() => undefined)));
      throw err;
    }
    this.publish({ pending: this.state.pending + savedIds.length });
    void this.upload();
    if (!sealed && !skipVision) this.vision?.enqueue(id, vaultId, shown);
    const place: PhotoPlace = { ...(at ? { lat: at.lat, lng: at.lng } : {}), ...(Object.keys(patches).length ? { patches } : {}) };
    return { id, width: prepared.width, height: prepared.height, facts, ...(Object.keys(place).length ? { place } : {}) };
  }

  /**
   * Saves a rendered non-destructive edited display copy of an existing photo (since 2026-12-06).
   * Sealed automatically in encrypted spaces and uploaded to Drive; the untouched original stays under its own ID.
   */
  async addEditedPhoto(blob: Blob, vaultId: string, width: number, height: number): Promise<string> {
    const id = this.newId();
    const mime = blob.type || 'image/jpeg';
    await this.keep({ id, vaultId, blob, mime, width, height, uploaded: 0, addedAt: this.now() }, { mime, width, height });
    this.publish({ pending: this.state.pending + 1 });
    void this.upload();
    return id;
  }

  /**
   * Puts back what was taken out of a photo's file before it left the device (`PhotoPlace.patches`), for the person
   * who added it: set by the app (`photoPlaces`), which alone knows whose each is.
   */
  restore: ((id: string, blob: Blob) => Promise<Blob>) | null = null;

  /** Where this account's photos were taken, and others' it may see, kept apart from the entries (`PhotoPlaces`). */
  places: PhotoPlaces | null = null;

  /** Recognized descriptions, labels and OCR text for non-encrypted photos (`PhotoVisionStore`). */
  vision: PhotoVisionStore | null = null;

  /** On-device face clustering / People index (`PhotoPeopleStore`), works offline and in encrypted spaces. */
  people: PhotoPeopleStore | null = null;

  /**
   * Saves a file of any kind for a card in `vaultId`, as it is, and returns what its block keeps: with a sound's
   * length in seconds, when known. Throws, saying why, for one too big to upload.
   */
  async addFile(file: File, vaultId: string, duration: number | null = null, fixedId?: string): Promise<{ id: string; name: string; mime: string; size: number; duration?: number }> {
    const problem = fileProblem(file);
    if (problem) throw new Error(problem);
    const id = fixedId ?? this.newId();
    const name = file.name || 'Untitled';
    // Without what a recorder adds to its type ("audio/webm;codecs=opus").
    const mime = file.type.split(';')[0].trim() || 'application/octet-stream';
    await this.keep({ id, vaultId, file: { name }, blob: file, mime, width: null, height: null, ...(duration ? { duration } : {}), uploaded: 0, addedAt: this.now() }, { mime, name, ...(duration ? { duration } : {}) });
    this.publish({ pending: this.state.pending + 1 });
    void this.upload();
    return { id, name, mime, size: file.size, ...(duration ? { duration } : {}) };
  }

  /**
   * Saves a video for a card in `vaultId`, as it is, with a still from it (a photo of its own, `posterId`) when this
   * browser can read it, and returns what its block keeps. Throws, saying why, for one too big to upload.
   */
  async addVideo(file: File, vaultId: string, { sharePlaces = false, id: fixedId, skipVision = false }: { sharePlaces?: boolean; id?: string; skipVision?: boolean } = {}): Promise<VideoAttrs & { place?: PhotoPlace }> {
    const name = file.name || 'Video';
    if (file.size > MAX_VIDEO_BYTES) throw new Error(`${name} is ${fileSize(file.size)}. Videos can be up to ${fileSize(MAX_VIDEO_BYTES)}.`);
    if (!file.size) throw new Error(`${name} is empty.`);
    const [facts, said] = await Promise.all([
      this.probe(file).catch(() => NOTHING_KNOWN),
      readVideoMeta(file).catch((): VideoMeta & { unread?: boolean } => ({ placeBytes: [], unread: true })),
    ]);
    // Where it was shot, as a photo's (since 2026-12-06): for its owner's record, not its block. In an encrypted space
    // that doesn't share it, blanked before it's sealed, kept to put back; elsewhere the server blanks it for others.
    const sealed = !!this.keys?.isEncrypted(vaultId);
    if (sealed && !sharePlaces && said.unread) {
      throw new Error('This video’s location metadata couldn’t be checked before sealing, so it wasn’t added.');
    }
    const blank = sealed && !sharePlaces && said.placeBytes.length ? await blankVideoPlace(file, said.placeBytes) : null;
    const id = fixedId ?? this.newId();
    const mime = videoType(file);
    const at = this.now();
    let poster: string | null = null;
    let posterBlob: Blob | null = null;
    const savedIds: string[] = [];
    try {
      if (facts.poster) {
        const prepared = await this.prepare(facts.poster).catch(() => null);
        if (prepared) {
          poster = posterId(id);
          posterBlob = prepared.blob;
          await this.keep({ id: poster, vaultId, ...prepared, uploaded: 0, addedAt: at }, { mime: prepared.mime, width: prepared.width, height: prepared.height });
          savedIds.push(poster);
        }
      }
      await this.keep(
        { id, vaultId, file: { name }, blob: blank?.blob ?? file, mime, width: facts.width, height: facts.height, duration: facts.duration, uploaded: 0, addedAt: at + 1 },
        { mime, name, width: facts.width, height: facts.height, duration: facts.duration },
      );
      savedIds.push(id);
    } catch (err) {
      await Promise.all(savedIds.map((sid) => this.store.deletePhoto(sid).catch(() => undefined)));
      throw err;
    }
    if (posterBlob && !sealed && !skipVision) this.vision?.enqueue(id, vaultId, posterBlob);
    this.publish({ pending: this.state.pending + savedIds.length });
    void this.upload();
    const place: PhotoPlace = {
      ...(said.place ? { lat: said.place.lat, lng: said.place.lng } : {}),
      ...(blank?.patch.length ? { patches: { [id]: blank.patch } } : {}),
    };
    return {
      id,
      name,
      mime,
      size: file.size,
      poster,
      width: facts.width,
      height: facts.height,
      duration: facts.duration,
      ...(said.taken ? { taken: said.taken } : {}),
      ...(said.camera ? { camera: said.camera } : {}),
      ...(Object.keys(place).length ? { place } : {}),
    };
  }

  /**
   * Where a video plays from: this device's copy when it has one (added here, or fetched whole before), else the
   * server, a range at a time, so a long one starts at once and isn't kept whole on every device. A sealed one is
   * fetched whole and opened first, as only this device can read it.
   */
  async playAddress(id: string): Promise<string | null> {
    if ((await this.store.getPhoto(id)) || !this.transport.address || (await this.isSealedThere(id))) return this.url(id);
    return this.transport.address(id);
  }

  /**
   * The photo or file itself, from this device or else the server, opened if it's sealed. Null if the server doesn't
   * have it yet, or it's sealed in a vault locked here; `SealedUnreadable` if it's sealed and its key doesn't open it. One fetched is kept here as it came, sealed if it was, unless
   * it's bigger than `KEEP_BYTES`.
   */
  /** Reads a blob only if already kept on this device (never hits the network). */
  async cachedBlob(id: string): Promise<Blob | null> {
    const local = await this.store.getPhoto(id);
    if (!local) return null;
    const got = local.sealed ? ((await this.open(local.blob, id))?.blob ?? null) : local.blob;
    return got && this.restore ? this.restore(id, got) : got;
  }

  async blob(id: string): Promise<Blob | null> {
    const got = await this.blobAsKept(id);
    return got && this.restore ? this.restore(id, got) : got;
  }

  private async blobAsKept(id: string): Promise<Blob | null> {
    const local = await this.store.getPhoto(id);
    if (local) return local.sealed ? ((await this.open(local.blob, id))?.blob ?? null) : local.blob;
    const existing = this.inflightDownloads.get(id);
    if (existing) return existing;
    const req = (async (): Promise<Blob | null> => {
      const blob = await this.transport.download(id);
      if (!blob) return null;
      const vaultId = await sealedVault(blob);
      // Nor is an original or motion video kept once fetched: originals are for zooming/saving, motion clips stream on demand.
      if (blob.size <= KEEP_BYTES && !isOriginal(id) && !isMotion(id)) {
        await this.store
          .putPhoto({ id, vaultId: vaultId ?? '', blob, mime: vaultId ? SEALED_TYPE : blob.type, width: null, height: null, ...(vaultId ? { sealed: 1 as const } : {}), uploaded: 1, addedAt: this.now() })
          .catch(() => undefined);
      }
      return vaultId ? ((await this.open(blob, id))?.blob ?? null) : blob;
    })().finally(() => {
      if (this.inflightDownloads.get(id) === req) this.inflightDownloads.delete(id);
    });
    this.inflightDownloads.set(id, req);
    return req;
  }

  /**
   * An object URL for a thumbnail: the photo shrunk to `edge` pixels on its longer side, so a grid of them doesn't
   * decode every one at full size. Kept for the most recently shown, and let go after.
   */
  thumbUrl(id: string, edge: number): Promise<string | null> {
    const key = `${id}@${edge}`;
    const had = this.thumbs.get(key);
    if (had) {
      // The most recently asked for go last, the first to be let go.
      this.thumbs.delete(key);
      this.thumbs.set(key, had);
      return had;
    }
    const made = this.blob(id).then(
      async (blob) => {
        if (!blob) {
          if (this.thumbs.get(key) === made) this.thumbs.delete(key);
          return null;
        }
        const shrunk = await shrink(blob, edge);
        // If this entry was evicted or revoked while decoding, avoid leaking an unreferenced object URL.
        if (this.thumbs.get(key) !== made) return null;
        return URL.createObjectURL(shrunk);
      },
      (err: unknown) => {
        if (this.thumbs.get(key) === made) this.thumbs.delete(key);
        throw err;
      },
    );
    this.thumbs.set(key, made);
    while (this.thumbs.size > MAX_THUMBS) {
      const [oldest, url] = this.thumbs.entries().next().value!;
      this.thumbs.delete(oldest);
      this.pruneOpened(oldest.slice(0, oldest.lastIndexOf('@')));
      void url.then((u) => u && URL.revokeObjectURL(u), () => undefined);
    }
    return made;
  }

  /** An object URL for showing the photo, or opening the file, shared by every view of it. */
  url(id: string): Promise<string | null> {
    const existing = this.urls.get(id);
    if (existing) {
      this.urls.delete(id);
      this.urls.set(id, existing);
      return existing;
    }
    const created: Promise<string | null> = this.blob(id).then(
      (blob) => {
        if (!blob) {
          if (this.urls.get(id) === created) this.urls.delete(id);
          return null;
        }
        if (this.urls.get(id) !== created) return null;
        return URL.createObjectURL(blob);
      },
      (err: unknown) => {
        if (this.urls.get(id) === created) this.urls.delete(id);
        throw err;
      },
    );
    this.urls.set(id, created);
    while (this.urls.size > MAX_URLS) {
      const [oldest, oldestUrl] = this.urls.entries().next().value!;
      this.urls.delete(oldest);
      this.pruneOpened(oldest);
      void oldestUrl.then((u) => u && URL.revokeObjectURL(u), () => undefined);
    }
    return created;
  }

  /** Forgets a photo or file deleted for good: this device's copy, and any address made to show it. */
  async forget(id: string): Promise<void> {
    const url = this.urls.get(id);
    this.urls.delete(id);
    this.opened.delete(id);
    this.sealedThere.delete(id);
    this.starts.delete(id);
    void url?.then((u) => u && URL.revokeObjectURL(u), () => undefined);
    this.dropThumbs(id);
    await this.store.deletePhoto(id);
  }

  /**
   * Uploads waiting photos, oldest first. Stops at the first problem that would stop the rest too. A space whose owner
   * hasn't connected Google Drive holds up only its own.
   */
  upload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        if (this.disposed) break;
        await this.uploadOnce();
      } while (this.again && !this.disposed);
    })().finally(() => (this.running = null));
    return this.running;
  }

  private async uploadOnce() {
    if (this.disposed) return;
    const pending = await this.store.pendingPhotos().catch(() => null);
    if (!pending || this.disposed) return;
    let problem: PhotoProblem = null;
    let left = pending.length;
    const noDrive = new Set<string>();
    for (const photo of pending) {
      if (this.disposed) return;
      if (noDrive.has(photo.vaultId)) continue;
      // Never upload unsealed copies of an encrypted space until decryption completes and clears vaults.encryption.
      if (!photo.sealed && this.keys?.isEncrypted(photo.vaultId)) continue;
      try {
        const result = await this.transport.upload(photo, (done) => !this.disposed && this.publish({ sending: { id: photo.id, done } }));
        if (this.disposed) return;
        if (this.state.sending) this.publish({ sending: null });
        if (result === 'ok') {
          await this.store.markPhotoUploaded(photo.id);
          // An original isn't shown here: the server keeps it, and this device lets it go.
          if (isOriginal(photo.id)) await this.store.deletePhoto(photo.id);
          left--;
          continue;
        }
        if (result === 'rejected') {
          problem = 'error';
          continue;
        }
        if (result === 'needs_drive') {
          noDrive.add(photo.vaultId);
          continue;
        }
        problem = result;
        break;
      } catch (err) {
        if (this.disposed) return;
        if (this.state.sending) this.publish({ sending: null });
        problem = err instanceof SyncOffline ? 'offline' : err instanceof SyncAuthExpired ? 'expired' : 'error';
        if (problem !== 'error') break;
        console.error('Photo upload failed', err);
      }
    }
    if (this.disposed) return;
    if (noDrive.size && (!problem || problem === 'error')) problem = 'needs_drive';
    this.publish({ pending: left, problem: left ? problem : null, noDrive: [...noDrive] });
  }

  /** Uploads now, when the connection returns, on return to the app, and every minute while some wait. */
  start(): () => void {
    this.disposed = false;
    const run = () => void this.upload();
    const onVisible = () => document.visibilityState === 'visible' && run();
    window.addEventListener('online', run);
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (this.state.pending && document.visibilityState === 'visible') run();
    }, RETRY_MS);
    run();
    return () => {
      window.removeEventListener('online', run);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
      this.dispose();
    };
  }
}

/** How many shrunk thumbnails are kept at once. */
const MAX_THUMBS = 300;
/** How many full-size object URLs are kept at once before LRU revocation. */
const MAX_URLS = 200;

/** A picture no bigger than `edge` pixels on its longer side, as a JPEG; as it was when it's small already, a GIF (which would stop moving), or where the browser can't draw it. */
async function shrink(blob: Blob, edge: number): Promise<Blob> {
  if (blob.type === 'image/gif' || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return blob;
  try {
    const image = await createImageBitmap(blob);
    try {
      const scale = edge / Math.max(image.width, image.height);
      if (scale >= 1) return blob;
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
      const ctx = canvas.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      // A PNG or WebP may be clear in places (a sticker, a logo), which a JPEG would turn black: shrunk as WebP.
      const clear = blob.type === 'image/png' || blob.type === 'image/webp';
      return await canvas.convertToBlob({ type: clear ? 'image/webp' : 'image/jpeg', quality: 0.85 });
    } finally {
      image.close();
    }
  } catch {
    return blob;
  }
}
