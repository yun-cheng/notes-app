import type { PhotoFacts } from '../domain/content';
import type { PlacePatch } from '../domain/exifPlace';

/** A photo, or a file attached as it is, kept on this device: one added here waiting to upload, or one fetched to show. */
export interface PhotoRecord {
  id: string;
  /** Set for a file of any kind, kept as it is, rather than a photo. */
  file?: { name: string };
  /** The vault it was added in. Empty for a photo fetched from the server. */
  vaultId: string;
  blob: Blob;
  mime: string;
  width: number | null;
  height: number | null;
  /** A video's length in seconds, sent with it so the server can tell it while it's in the Trash. */
  duration?: number | null;
  /**
   * 1 for one in an encrypted vault, kept here and sent only sealed (`src/crypto/attachmentSeal.ts`): `blob` is the
   * sealed bytes, `mime` says nothing, and its name, shape and length are sealed in it.
   */
  sealed?: 1;
  /** 0 until the server has it. A number, so IndexedDB can index it. */
  uploaded: 0 | 1;
  addedAt: number;
}

export interface PhotoStore {
  putPhoto(photo: PhotoRecord): Promise<void>;
  getPhoto(id: string): Promise<PhotoRecord | undefined>;
  pendingPhotos(): Promise<PhotoRecord[]>;
  markPhotoUploaded(id: string): Promise<void>;
  /** Drops this device's copy, of one deleted for good. */
  deletePhoto(id: string): Promise<void>;
}

export type UploadResult = 'ok' | 'needs_drive' | 'not_configured' | 'rejected';

export interface PhotoTransport {
  /** Sends it; a big file goes in pieces, `sent` told how far along it is, from 0 to 1. */
  upload(photo: PhotoRecord, sent?: (done: number) => void): Promise<UploadResult>;
  /** The photo, or null if the server doesn't have it yet. */
  download(id: string): Promise<Blob | null>;
  /** Its first `bytes`, to tell whether it's sealed and what it is, or null if the server doesn't have it yet. */
  start?(id: string, bytes: number): Promise<Uint8Array | null>;
  /** Where a video plays from on the server, a range at a time, rather than fetched whole first. */
  address?(id: string): string;
}

/** What a video was found to be when added (`probeVideo`): null for what the browser couldn't tell. */
export interface VideoFacts {
  /** A still from it, to show before it plays. */
  poster: Blob | null;
  width: number | null;
  height: number | null;
  /** Its length, in seconds. */
  duration: number | null;
}

export interface PreparedPhoto {
  blob: Blob;
  mime: string;
  width: number | null;
  height: number | null;
  /** The size in pixels of the picture it was made from, when that was shrunk. */
  source?: { width: number; height: number };
  /** The original's MIME type, inferred when the browser left `file.type` blank (a HEIC on Chrome, say). */
  sourceMime?: string;
}

/** What's read from a photo's file, and how where it was taken is taken out of it (`src/photos/exif.ts`). */
export interface PhotoInspector {
  read(blob: Blob): Promise<PhotoFacts>;
  /** The file without where it was taken, with what was changed, or null when that couldn't be taken out (`strict`: nor for a kind of file it can't read). */
  clean(blob: Blob, strict?: boolean): Promise<{ blob: Blob; patch: PlacePatch } | null>;
}

export class MemoryPhotoStore implements PhotoStore {
  photos = new Map<string, PhotoRecord>();
  async putPhoto(photo: PhotoRecord) {
    this.photos.set(photo.id, photo);
  }
  async getPhoto(id: string) {
    return this.photos.get(id);
  }
  async pendingPhotos() {
    return [...this.photos.values()].filter((p) => !p.uploaded).sort((a, b) => a.addedAt - b.addedAt);
  }
  async markPhotoUploaded(id: string) {
    const photo = this.photos.get(id);
    if (photo) this.photos.set(id, { ...photo, uploaded: 1 });
  }
  async deletePhoto(id: string) {
    this.photos.delete(id);
  }
}
