import { cleanLabels, decodeEmbedding, semanticPhotoMatches, type PhotoVision } from '../domain/photoVision';

/** A vision record as the server sends it (`GET /photo-vision` and `POST /photo-vision/:id`). */
export interface VisionRow {
  photo_id: string;
  vault_id: string;
  summary: string;
  labels: string[];
  ocr: string;
  embedding?: string;
  updated_at: number;
}

export type VisionAnalyzeResult =
  | { ok: true; row: VisionRow }
  | { ok: false; reason: 'limited' | 'unavailable' | 'encrypted' | 'error'; message?: string };

export interface VisionApi {
  /** Those changed since `since`, how many there are in all, and the `version` that is; no `items` when it's still the one given. */
  list(since?: number, version?: string): Promise<{ items?: VisionRow[]; count?: number; version?: string }>;
  analyze(photoId: string, vaultId: string, blob: Blob, force?: boolean): Promise<VisionAnalyzeResult>;
  embed(text: string): Promise<string | null>;
  remove(photoId: string): Promise<void>;
}

export interface VisionProgress {
  running: boolean;
  done: number;
  total: number;
  limited: boolean;
  unavailable: boolean;
}

const CACHE = 'photoVision';
/** The server's version of what's in `CACHE`, so it's asked for again only once it changes. */
const VERSION = 'photoVisionVersion';
/** While many photos are scanned, how often what was read is shown to search and kept: each time costs the whole index. */
const BATCH_MS = 5000;
/** Refresh from the server at most once per minute after a sync unless forced. */
const EVERY_MS = 60_000;
/** Long edge sent to the vision model: crisp enough for fine OCR text while keeping payloads ~40–100 KB. */
const VISION_MAX_EDGE = 768;
const VISION_QUALITY = 0.78;
const EMPTY_PROGRESS: VisionProgress = { running: false, done: 0, total: 0, limited: false, unavailable: false };

/**
 * Downscales an image blob to a compact <= 768px JPEG for vision indexing. Falls back to the original blob if the
 * runtime has no canvas/bitmap support (e.g. unit tests) or the image is already small.
 */
export async function prepareVisionBlob(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return blob;
  try {
    const bmp = await createImageBitmap(blob);
    try {
      const long = Math.max(bmp.width, bmp.height);
      if (long <= VISION_MAX_EDGE && blob.type === 'image/jpeg' && blob.size <= 250 * 1024) return blob;
      const scale = long > VISION_MAX_EDGE ? VISION_MAX_EDGE / long : 1;
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(bmp, 0, 0, w, h);
      const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', VISION_QUALITY));
      return out && out.size > 0 ? out : blob;
    } finally {
      bmp.close();
    }
  } catch {
    return blob;
  }
}

function toVision(row: VisionRow): PhotoVision {
  return {
    summary: row.summary,
    labels: cleanLabels(row.labels),
    ocr: row.ocr,
    ...(row.embedding ? { embedding: row.embedding } : {}),
    updatedAt: row.updated_at,
  };
}

/**
 * What Workers AI recognized inside non-encrypted photos (since 2026-12-07): synced from `/api/photo-vision`, cached
 * locally in IndexedDB meta for instant offline search, and automatically updated when new photos are added or when
 * the user scans older photos from Settings or Photo Details. Never touches encrypted spaces.
 */
export class PhotoVisionStore {
  private rows = new Map<string, VisionRow>();
  private known: ReadonlyMap<string, PhotoVision> = new Map();
  private vectors: ReadonlyMap<string, Int8Array> = new Map();
  private queryCache = new Map<string, Int8Array | null>();
  private progress: VisionProgress = EMPTY_PROGRESS;
  private listeners = new Set<() => void>();
  private last = 0;
  private version = '';
  /** Each row as search reads it, its embedding decoded, made once. */
  private read = new WeakMap<VisionRow, { vision: PhotoVision; vector: Int8Array | null }>();
  private batch: ReturnType<typeof setTimeout> | null = null;
  private loading: Promise<void> | null = null;
  private hydrating: Promise<void> | null = null;
  private hydrated = false;
  private versionCleared = false;
  private localWrites = new Map<string, VisionRow>();
  private queue: { photoId: string; vaultId: string; blob: Blob }[] = [];
  private draining = false;
  private stopRequested = false;

  constructor(
    private api: VisionApi,
    private meta: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> },
    private encrypted: (vaultId: string) => boolean,
    private isEnabled: () => boolean = () => true,
    private now: () => number = Date.now,
    private prepare: (blob: Blob) => Promise<Blob> = prepareVisionBlob,
  ) {}

  private hidden: ReadonlySet<string> = new Set();

  /** The private spaces, encrypted or locked by a PIN here: their photos are never scanned, nor is what was read of them kept. */
  setPrivate(vaultIds: readonly string[]) {
    // Every sync stores the spaces again, mostly the same.
    if (vaultIds.length === this.hidden.size && vaultIds.every((id) => this.hidden.has(id))) return;
    const opened = [...this.hidden].some((id) => !vaultIds.includes(id));
    this.hidden = new Set(vaultIds);
    // One no longer private here: what was left out of it is asked for again.
    if (opened) {
      this.version = '';
      this.versionCleared = true;
      void this.meta.set(VERSION, '').catch(() => undefined);
    }
    this.purge((r) => this.hidden.has(r.vault_id));
  }

  private isEncrypted = (vaultId: string) => this.encrypted(vaultId) || this.hidden.has(vaultId);

  getState = (): ReadonlyMap<string, PhotoVision> => this.known;

  getEmbeddings = (): ReadonlyMap<string, Int8Array> => this.vectors;

  getProgress = (): VisionProgress => this.progress;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private publish() {
    const next = new Map<string, PhotoVision>();
    const vecs = new Map<string, Int8Array>();
    for (const r of this.rows.values()) {
      if (this.isEncrypted(r.vault_id)) continue;
      let read = this.read.get(r);
      if (!read) this.read.set(r, (read = { vision: toVision(r), vector: decodeEmbedding(r.embedding) }));
      next.set(r.photo_id, read.vision);
      if (read.vector) vecs.set(r.photo_id, read.vector);
    }
    this.known = next;
    this.vectors = vecs;
    this.listeners.forEach((l) => l());
  }

  /**
   * Embeds a natural-language search query via Workers AI (cached in memory per query) and scores all locally synced
   * photo embeddings with cosine similarity. Returns an empty map offline or if no embeddings exist.
   */
  async searchSemantic(query: string): Promise<Map<string, number>> {
    const clean = query.trim().toLowerCase();
    if (clean.length < 2 || !this.vectors.size) return new Map();
    let qVec = this.queryCache.get(clean);
    if (qVec === undefined) {
      const b64 = await this.api.embed(clean).catch(() => null);
      // Offline, say: asked again next time, not kept as none.
      if (!b64) return new Map();
      qVec = decodeEmbedding(b64);
      // Cap cache size so long sessions never accumulate unbounded memory.
      if (this.queryCache.size >= 80) this.queryCache.delete(this.queryCache.keys().next().value!);
      this.queryCache.set(clean, qVec);
    }
    return qVec ? semanticPhotoMatches(qVec, this.vectors) : new Map();
  }

  private setProgress(next: VisionProgress) {
    this.progress = next;
    this.listeners.forEach((l) => l());
  }

  private async persist(): Promise<boolean> {
    return this.meta.set(CACHE, [...this.rows.values()]).then(
      () => true,
      () => false,
    );
  }

  /** Shows and keeps what was read, with what else is read in the next few seconds. */
  private soon() {
    if (!this.active) return;
    this.batch ??= setTimeout(() => void this.settle(), BATCH_MS);
  }

  /** Shows and keeps now what `soon` was waiting to. */
  private async settle() {
    if (this.batch !== null) {
      clearTimeout(this.batch);
      this.batch = null;
    } else {
      return;
    }
    if (!this.active) return;
    this.publish();
    await this.persist();
  }

  /** Hydrates cached vision entries from IndexedDB immediately so offline search works before the first network sync. */
  loadCached(): Promise<void> {
    if (!this.active || this.hydrated) return Promise.resolve();
    if (this.hydrating) return this.hydrating;
    this.hydrating = (async () => {
      const cached = (await this.meta.get(CACHE).catch(() => null)) as VisionRow[] | null;
      if (!this.active) return;
      if (!cached) {
        this.hydrated = true;
        return;
      }
      const savedVersion = ((await this.meta.get(VERSION).catch(() => null)) as string | null) ?? '';
      if (!this.active) return;
      if (!this.versionCleared) this.version = savedVersion;
      this.hydrated = true;
      if (!cached.length) return;
      let droppedPrivate = false;
      // One read since the app opened is newer than what was kept; never hydrate rows from private/encrypted spaces.
      for (const r of cached) {
        if (this.isEncrypted(r.vault_id)) {
          droppedPrivate = true;
          continue;
        }
        if (!this.rows.has(r.photo_id)) this.rows.set(r.photo_id, r);
      }
      this.publish();
      if (droppedPrivate) void this.persist();
    })().finally(() => {
      this.hydrating = null;
    });
    return this.hydrating;
  }

  /** Refreshes the vision index from the server (at most once per minute unless `force`). */
  load(force = false): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      await this.loadCached();
      if (!this.active) return;
      if (!force && this.now() - this.last < EVERY_MS) return;
      const writesAtStart = new Map(this.localWrites);
      const versionClearedAtStart = this.versionCleared;
      try {
        // Only what's new, unless that doesn't add up to what the server has: one deleted, or a space joined or left.
        const since = [...this.rows.values()].reduce((most, r) => Math.max(most, r.updated_at), 0);
        const got = await this.api.list(since, this.version);
        if (!this.active) return;
        this.last = this.now();
        if (!got.items) return;
        const merged = new Map(since ? this.rows : []);
        const fresh = got.items.filter((r) => merged.get(r.photo_id)?.updated_at !== r.updated_at);
        for (const r of fresh) merged.set(r.photo_id, r);
        let version = got.version ?? '';
        let changed = fresh.length > 0;
        if (since && merged.size !== got.count) {
          const all = await this.api.list();
          if (!this.active) return;
          this.rows = new Map((all.items ?? []).map((r) => [r.photo_id, r]));
          version = all.version ?? '';
          changed = true;
        } else this.rows = merged;
        // Preserve any freshly analyzed rows that completed while `api.list()` was in flight, and prune older entries.
        for (const [id, r] of this.localWrites) {
          if (writesAtStart.get(id) !== r && !this.isEncrypted(r.vault_id)) {
            this.rows.set(id, r);
            changed = true;
          }
        }
        for (const [id, r] of writesAtStart) {
          if (this.localWrites.get(id) === r) this.localWrites.delete(id);
        }
        for (const [id, r] of this.rows) {
          if (this.isEncrypted(r.vault_id)) {
            this.rows.delete(id);
            changed = true;
          }
        }
        const clearedDuringLoad = this.versionCleared && !versionClearedAtStart;
        if (!clearedDuringLoad) {
          this.version = version;
          this.versionCleared = false;
        }
        if (changed) this.publish();
        // The rows first: a version kept without them would never ask for them.
        if (!changed || (await this.persist())) {
          if (this.active && !clearedDuringLoad) await this.meta.set(VERSION, version);
        }
      } catch {
        // Offline: cached index continues to power search.
      }
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  /** Drops any cached vision rows for a space that just became encrypted. */
  purgeVault(vaultId: string) {
    this.purge((r) => r.vault_id === vaultId);
  }

  private purge(gone: (row: VisionRow) => boolean) {
    let changed = false;
    for (const [id, r] of this.rows) {
      if (gone(r)) {
        this.rows.delete(id);
        this.localWrites.delete(id);
        changed = true;
      }
    }
    if (changed) {
      void this.persist();
      this.publish();
    }
  }

  /** Indexes one photo on demand (used by Details "Scan photo" / "Rescan" and the background queue). */
  async analyze(photoId: string, vaultId: string, blob: Blob, { force = false, batch = false }: { force?: boolean; batch?: boolean } = {}): Promise<VisionAnalyzeResult> {
    if (!this.active) return { ok: false, reason: 'error' };
    if (this.isEncrypted(vaultId)) return { ok: false, reason: 'encrypted', message: 'Photos in a private space aren’t scanned.' };
    if (!force && this.rows.has(photoId)) return { ok: true, row: this.rows.get(photoId)! };
    const small = await this.prepare(blob);
    if (!this.active) return { ok: false, reason: 'error' };
    // Re-check privacy right before network upload in case the space turned private/encrypted during resize.
    if (this.isEncrypted(vaultId)) return { ok: false, reason: 'encrypted', message: 'Photos in a private space aren’t scanned.' };
    const res = await this.api.analyze(photoId, vaultId, small, force);
    if (!this.active) return { ok: false, reason: 'error' };
    // Re-check privacy before caching in case the space turned private/encrypted while Workers AI ran.
    if (this.isEncrypted(vaultId)) return { ok: false, reason: 'encrypted', message: 'Photos in a private space aren’t scanned.' };
    if (res.ok) {
      this.rows.set(res.row.photo_id, res.row);
      this.localWrites.set(res.row.photo_id, res.row);
      this.soon();
      if (!batch) await this.settle();
    }
    return res;
  }

  private active = true;

  /** Enables background indexing on mount / StrictMode remount and stops in-flight drains & timers on unmount. */
  start(): () => void {
    this.active = true;
    return () => {
      this.active = false;
      this.stopRequested = true;
      this.queue = [];
      if (this.batch !== null) {
        clearTimeout(this.batch);
        this.batch = null;
      }
    };
  }

  /** Queues a freshly uploaded non-encrypted photo for automatic background indexing when photo search is enabled. */
  enqueue(photoId: string, vaultId: string, blob: Blob) {
    if (!this.active || !this.isEnabled() || this.isEncrypted(vaultId) || this.rows.has(photoId)) return;
    if (this.queue.some((q) => q.photoId === photoId)) return;
    this.queue.push({ photoId, vaultId, blob });
    void this.drain();
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        if (!this.active || !this.isEnabled()) {
          this.queue = [];
          break;
        }
        const next = this.queue.shift()!;
        if (this.isEncrypted(next.vaultId) || this.rows.has(next.photoId)) continue;
        const res = await this.analyze(next.photoId, next.vaultId, next.blob, { batch: true }).catch((): VisionAnalyzeResult => ({ ok: false, reason: 'error' }));
        if (!this.active) break;
        if (!res.ok && (res.reason === 'limited' || res.reason === 'unavailable')) {
          this.queue = [];
          break;
        }
      }
    } finally {
      this.draining = false;
      if (this.active) await this.settle();
    }
  }

  /**
   * Scans older unindexed non-encrypted photos in sequence, updating `getProgress()` as each finishes.
   * Stops cleanly if cancelled, offline, or the daily quota / server capability limit is hit.
   */
  async scanMissing(
    items: readonly { id: string; displayId: string; vaultId: string }[],
    fetchBlob: (displayId: string) => Promise<Blob | null>,
  ): Promise<VisionProgress> {
    if (!this.active || this.progress.running) return this.progress;
    const todo = items.filter((item) => !this.isEncrypted(item.vaultId) && !this.rows.has(item.id));
    if (!todo.length) {
      this.setProgress(EMPTY_PROGRESS);
      return this.progress;
    }
    this.stopRequested = false;
    let done = 0;
    let limited = false;
    let unavailable = false;
    this.setProgress({ running: true, done: 0, total: todo.length, limited: false, unavailable: false });
    try {
      for (const item of todo) {
        if (this.stopRequested || !this.active || !this.isEnabled()) break;
        const blob = await fetchBlob(item.displayId).catch(() => null);
        if (this.stopRequested || !this.active || !this.isEnabled()) break;
        if (blob) {
          const res = await this.analyze(item.id, item.vaultId, blob, { batch: true }).catch((): VisionAnalyzeResult => ({ ok: false, reason: 'error' }));
          if (!this.active) break;
          if (!res.ok) {
            if (res.reason === 'limited') {
              limited = true;
              break;
            }
            if (res.reason === 'unavailable') {
              unavailable = true;
              break;
            }
          }
        }
        done++;
        this.setProgress({ running: true, done, total: todo.length, limited, unavailable });
      }
    } finally {
      if (this.active) await this.settle();
      this.setProgress({ running: false, done, total: todo.length, limited, unavailable });
    }
    return this.progress;
  }

  stopScan() {
    this.stopRequested = true;
  }
}
