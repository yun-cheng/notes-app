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
  /** Those changed since `since`, and how many there are in all. */
  list(since?: number): Promise<{ items: VisionRow[]; count: number }>;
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
  private loading: Promise<void> | null = null;
  private hydrated = false;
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
    this.hidden = new Set(vaultIds);
    for (const id of vaultIds) this.purgeVault(id);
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
      next.set(r.photo_id, toVision(r));
      const vec = decodeEmbedding(r.embedding);
      if (vec) vecs.set(r.photo_id, vec);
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

  private async persist() {
    await this.meta.set(CACHE, [...this.rows.values()]).catch(() => undefined);
  }

  /** Hydrates cached vision entries from IndexedDB immediately so offline search works before the first network sync. */
  async loadCached(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    const cached = (await this.meta.get(CACHE).catch(() => null)) as VisionRow[] | null;
    if (!cached?.length) return;
    for (const r of cached) this.rows.set(r.photo_id, r);
    this.publish();
  }

  /** Refreshes the vision index from the server (at most once per minute unless `force`). */
  load(force = false): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      await this.loadCached();
      if (!force && this.now() - this.last < EVERY_MS) return;
      this.last = this.now();
      try {
        // Only what's new, unless that doesn't add up to what the server has: one deleted, or a space joined or left.
        const since = [...this.rows.values()].reduce((most, r) => Math.max(most, r.updated_at), 0);
        let got = await this.api.list(since);
        const merged = new Map(since ? this.rows : []);
        const fresh = got.items.filter((r) => merged.get(r.photo_id)?.updated_at !== r.updated_at);
        for (const r of got.items) merged.set(r.photo_id, r);
        if (since && merged.size !== got.count) {
          got = await this.api.list();
          this.rows = new Map(got.items.map((r) => [r.photo_id, r]));
        } else if (!fresh.length) return;
        else this.rows = merged;
        await this.persist();
        this.publish();
      } catch {
        // Offline: cached index continues to power search.
      }
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  /** Drops any cached vision rows for a space that just became encrypted. */
  purgeVault(vaultId: string) {
    let changed = false;
    for (const [id, r] of this.rows) {
      if (r.vault_id === vaultId) {
        this.rows.delete(id);
        changed = true;
      }
    }
    if (changed) {
      void this.persist();
      this.publish();
    }
  }

  /** Indexes one photo on demand (used by Details "Scan photo" / "Rescan" and the background queue). */
  async analyze(photoId: string, vaultId: string, blob: Blob, { force = false }: { force?: boolean } = {}): Promise<VisionAnalyzeResult> {
    if (this.isEncrypted(vaultId)) return { ok: false, reason: 'encrypted', message: 'Photos in a private space aren’t scanned.' };
    if (!force && this.rows.has(photoId)) return { ok: true, row: this.rows.get(photoId)! };
    const small = await this.prepare(blob);
    const res = await this.api.analyze(photoId, vaultId, small, force);
    if (res.ok) {
      this.rows.set(res.row.photo_id, res.row);
      await this.persist();
      this.publish();
    }
    return res;
  }

  /** Queues a freshly uploaded non-encrypted photo for automatic background indexing when photo search is enabled. */
  enqueue(photoId: string, vaultId: string, blob: Blob) {
    if (!this.isEnabled() || this.isEncrypted(vaultId) || this.rows.has(photoId)) return;
    if (this.queue.some((q) => q.photoId === photoId)) return;
    this.queue.push({ photoId, vaultId, blob });
    void this.drain();
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        if (!this.isEnabled()) {
          this.queue = [];
          break;
        }
        const next = this.queue.shift()!;
        if (this.isEncrypted(next.vaultId) || this.rows.has(next.photoId)) continue;
        const res = await this.analyze(next.photoId, next.vaultId, next.blob).catch((): VisionAnalyzeResult => ({ ok: false, reason: 'error' }));
        if (!res.ok && (res.reason === 'limited' || res.reason === 'unavailable')) {
          this.queue = [];
          break;
        }
      }
    } finally {
      this.draining = false;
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
    if (this.progress.running) return this.progress;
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
        if (this.stopRequested) break;
        const blob = await fetchBlob(item.displayId).catch(() => null);
        if (blob) {
          const res = await this.analyze(item.id, item.vaultId, blob).catch((): VisionAnalyzeResult => ({ ok: false, reason: 'error' }));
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
      this.setProgress({ running: false, done, total: todo.length, limited, unavailable });
    }
    return this.progress;
  }

  stopScan() {
    this.stopRequested = true;
  }
}
