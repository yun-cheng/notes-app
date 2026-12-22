import { isEncryptedPayload } from '../crypto/vaultKeys';
import { motionId, originalId } from '../domain/content';
import { applyPatch, type PlacePatch } from '../domain/exifPlace';
import { parsePlace, placeJson, type PhotoPlace } from '../domain/photoPlaces';
import { SyncHttpError } from '../sync/engine';

/** A place as the server sends it (`GET /photo-places`). */
export interface PlaceRow {
  photo_id: string;
  vault_id: string;
  data: string;
  mine: boolean;
}

export interface PlacesApi {
  /** All of them, and the `version` they stand at; no `places` when it is still the one given. */
  list(version?: string): Promise<{ places?: PlaceRow[]; version?: string }>;
  put(photoId: string, vaultId: string, data: string): Promise<void>;
  remove(photoId: string): Promise<void>;
}

/** Sealing and opening a place in an encrypted space, with the space's key, bound to the photo and the space. */
export interface PlaceSeal {
  isEncrypted(vaultId: string): boolean;
  seal(vaultId: string, photoId: string, text: string): Promise<string | null>;
  open(vaultId: string, photoId: string, data: string): Promise<string | null>;
  subscribe(listener: () => void): () => void;
}

/** A place readable here: whose it is, and where. */
export interface KnownPlace {
  vaultId: string;
  mine: boolean;
  place: PhotoPlace;
}

const CACHE = 'photoPlaces';
const PENDING = 'photoPlacesPending';
/** The server's version of what's in `CACHE`, so it's sent again only once it changes. */
const VERSION = 'photoPlacesVersion';
/** Asked of the server at most this often, after a sync. */
const EVERY_MS = 60_000;

/**
 * Where photos were taken, as this account may know it (since 2026-12-05): its own photos', and others' in spaces
 * that share photo locations. Kept apart from the entries, which everyone in a space reads (`PhotoPlace`). Kept on
 * the device as the server sent it (sealed where it's sealed) to show offline, opened in memory with each space's key;
 * one added here waits to be sent, offline too.
 */
export class PhotoPlaces {
  private rows = new Map<string, PlaceRow>();
  private pending = new Map<string, { vaultId: string; data: string } | null>();
  private known = new Map<string, KnownPlace>();
  private listeners = new Set<() => void>();
  private last = 0;
  private version = '';
  private hydrated = false;
  private hydrating: Promise<void> | null = null;
  private loading: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  private shares = new Map<string, boolean>();
  /** What was taken out of each of this account's photos' files, by attachment ID. */
  private patches = new Map<string, PlacePatch>();
  /** Sealed places opened already, by what they are sealed, so each is opened once. */
  private opened = new Map<string, string>();
  /** Monotonic generation counter so locking an encrypted vault aborts in-flight async decodes. */
  private decodeRun = 0;

  constructor(
    private api: PlacesApi,
    private meta: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> },
    private sealer: PlaceSeal,
    private now: () => number = Date.now,
  ) {
    // A space locked, opened, or finished decrypting: refresh memory state and flush any newly unblocked pending places.
    sealer.subscribe(() => {
      this.decodeRun++;
      this.opened.clear();
      void this.decode();
      if (this.pending.size) void this.flush();
    });
  }

  getState = () => this.known;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Which spaces share photo locations, from their settings, for what's added to them. */
  setShares(shares: ReadonlyMap<string, boolean>) {
    this.shares = new Map(shares);
  }

  sharesPlaces = (vaultId: string) => !!this.shares.get(vaultId);

  /** Hydrates cached & pending places from IndexedDB so offline cold-starts never wipe queued writes. */
  loadCached(): Promise<void> {
    if (!this.active || this.hydrated) return Promise.resolve();
    if (this.hydrating) return this.hydrating;
    this.hydrating = (async () => {
      const cached = (await this.meta.get(CACHE).catch(() => null)) as PlaceRow[] | null;
      if (!this.active) return;
      const waiting = (await this.meta.get(PENDING).catch(() => null)) as [string, { vaultId: string; data: string } | null][] | null;
      if (!this.active) return;
      for (const r of cached ?? []) if (!this.rows.has(r.photo_id)) this.rows.set(r.photo_id, r);
      for (const [id, p] of waiting ?? []) if (!this.pending.has(id)) this.pending.set(id, p);
      if (cached) this.version = ((await this.meta.get(VERSION).catch(() => null)) as string | null) ?? '';
      if (!this.active) return;
      this.hydrated = true;
      await this.decode();
    })().finally(() => {
      this.hydrating = null;
    });
    return this.hydrating;
  }

  /** What was kept on this device, then the server's, at most every minute unless `force`. */
  load(force = false): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      await this.loadCached();
      if (!this.active) return;
      if (!force && this.now() - this.last < EVERY_MS) return;
      await this.flush();
      if (!this.active) return;
      try {
        const { places: rows, version = '' } = await this.api.list(this.version);
        if (!this.active) return;
        this.last = this.now();
        if (!rows) return;
        this.rows = new Map(rows.map((r) => [r.photo_id, r]));
        this.version = version;
        // The rows first: a version kept without them would never ask for them.
        await this.meta.set(CACHE, rows);
        if (!this.active) return;
        await this.meta.set(VERSION, version);
        if (!this.active) return;
        await this.decode();
      } catch {
        // Offline: what was kept shows.
      }
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  /** Opens each place this device can read now, with what's waiting to be sent over it. */
  private async decode() {
    const run = ++this.decodeRun;
    const all = new Map<string, { vaultId: string; data: string; mine: boolean }>();
    for (const r of this.rows.values()) all.set(r.photo_id, { vaultId: r.vault_id, data: r.data, mine: r.mine });
    for (const [id, p] of this.pending) {
      if (p) all.set(id, { ...p, mine: true });
      else all.delete(id);
    }
    const known = new Map<string, KnownPlace>();
    const patches = new Map<string, PlacePatch>();
    for (const [id, r] of all) {
      const sealed = isEncryptedPayload(r.data);
      const text = sealed ? (this.opened.get(r.data) ?? (await this.sealer.open(r.vaultId, id, r.data).catch(() => null))) : r.data;
      if (run !== this.decodeRun) return;
      if (sealed && text) this.opened.set(r.data, text);
      const place = text && parsePlace(text);
      if (!place) continue;
      known.set(id, { vaultId: r.vaultId, mine: r.mine, place });
      if (r.mine) for (const [att, patch] of Object.entries(place.patches ?? {})) patches.set(att, patch);
    }
    if (run !== this.decodeRun) return;
    this.known = known;
    this.patches = patches;
    this.listeners.forEach((l) => l());
  }

  /**
   * Keeps where a photo added here was taken, sealed in an encrypted space, and sends it. `seal` says which instead,
   * while a space's encryption goes on or off.
   */
  async put(photoId: string, vaultId: string, place: PhotoPlace, seal = this.sealer.isEncrypted(vaultId)): Promise<void> {
    await this.loadCached();
    const text = placeJson(place);
    const data = seal ? await this.sealer.seal(vaultId, photoId, text) : text;
    if (!data) throw new Error('Open the space first.');
    this.pending.set(photoId, { vaultId, data });
    await this.savePending();
    await this.decode();
    void this.flush();
  }

  /** Forgets one of this account's photos' places, here and on the server. */
  async remove(photoId: string): Promise<void> {
    await this.loadCached();
    if (!this.known.get(photoId)?.mine && !this.pending.get(photoId)) return;
    this.pending.set(photoId, null);
    await this.savePending();
    await this.decode();
    void this.flush();
  }

  /**
   * Moves this account's places to photos copied under new IDs (`resealVaults`), sealed or opened as
   * they are (`seal`), what was taken out of each original and clip kept for the copy's, with `patches` for what was taken out now.
   */
  async moved(pairs: { id: string; by: string | null }[], vaultId: string, patches: Record<string, PlacePatch> = {}, seal?: boolean): Promise<void> {
    await this.loadCached();
    for (const { id, by } of pairs) {
      if (!by) continue;
      const had = this.known.get(id);
      const to: Record<string, string> = { [id]: by, [originalId(id)]: originalId(by), [motionId(id)]: motionId(by) };
      const targetIds = new Set(Object.values(to));
      const matchedPatches: Record<string, PlacePatch> = {};
      for (const [att, patch] of Object.entries(patches)) if (targetIds.has(att)) matchedPatches[att] = patch;
      if (had?.mine) {
        const renamed: Record<string, PlacePatch> = {};
        for (const [att, patch] of Object.entries(had.place.patches ?? {})) renamed[to[att] ?? att] = patch;
        Object.assign(renamed, matchedPatches);
        await this.put(by, vaultId, { ...had.place, patches: renamed }, seal);
        await this.remove(id);
      } else if (Object.keys(matchedPatches).length) {
        // Persist newly stripped EXIF/video restoration patches even when no prior lat/lng existed (e.g. 3GPP loci).
        await this.put(by, vaultId, { patches: matchedPatches }, seal);
      }
    }
  }

  private async savePending() {
    await this.meta.set(PENDING, [...this.pending]).catch(() => undefined);
  }

  private active = true;

  /** Re-enables background flushing on mount / StrictMode remount and stops it on unmount. */
  start(): () => void {
    this.active = true;
    return () => {
      this.active = false;
    };
  }

  /** Sends what's waiting, serialized so concurrent puts/removes never race on the server or deadlock on 4xx. */
  private flush(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      do {
        this.flushAgain = false;
        for (const [id, p] of [...this.pending]) {
          if (!this.active) return;
          // Never send unsealed plaintext coordinates while the vault is encrypted (e.g. during decryption handoff).
          if (p && !isEncryptedPayload(p.data) && this.sealer.isEncrypted(p.vaultId)) continue;
          try {
            if (p) await this.api.put(id, p.vaultId, p.data);
            else await this.api.remove(id);
          } catch (err) {
            if (err instanceof SyncHttpError) {
              // Only drop genuinely permanent rejections (400 malformed, or 403 ownership/permission).
              // Defer 404 (unsynced new space) and encryption-handoff 403 without dropping so they flush after sync.
              const permanent = err.status === 400 || (err.status === 403 && !/encrypted/i.test(err.message));
              if (permanent) {
                if (this.pending.get(id) === p) {
                  this.pending.delete(id);
                  await this.savePending();
                  void this.decode();
                }
                continue;
              }
              if (err.status === 404 || err.status === 403) continue;
            }
            return;
          }
          if (!this.active) return;
          if (this.pending.get(id) !== p) continue;
          this.pending.delete(id);
          if (p) this.rows.set(id, { photo_id: id, vault_id: p.vaultId, data: p.data, mine: true });
          else this.rows.delete(id);
          await this.savePending();
        }
      } while (this.flushAgain && this.active);
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** The bytes of one of this account's photos' files with what was taken out put back; as they are otherwise. */
  restore = async (attachmentId: string, blob: Blob): Promise<Blob> => {
    const patch = this.patches.get(attachmentId);
    if (!patch) return blob;
    // A big one (a video) is made of slices of it around what's put back, so it isn't read whole; its runs never
    // overlap. A photo's is put back in its bytes, last written first.
    if (blob.size <= 16 * 1024 * 1024) return new Blob([applyPatch(new Uint8Array(await blob.arrayBuffer()), patch) as BlobPart], { type: blob.type });
    const parts: BlobPart[] = [];
    let from = 0;
    for (const [at, was] of [...patch].sort((a, b) => a[0] - b[0])) {
      if (at < from || at + was.length > blob.size) continue;
      parts.push(blob.slice(from, at), was as BlobPart);
      from = at + was.length;
    }
    parts.push(blob.slice(from));
    return new Blob(parts, { type: blob.type });
  };
}
