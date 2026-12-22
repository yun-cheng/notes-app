import {
  assignFacesToPeople,
  EMPTY_PEOPLE,
  mergePeople,
  removeFaceFromPerson,
  renamePerson,
  toggleHidePerson,
  type DetectedFace,
  type PeopleData,
} from '../domain/photoPeople';
import { detectFacesInBlob, type RawDetectedFace } from './faceDetect';

export interface PeopleProgress {
  running: boolean;
  loadingModel: boolean;
  done: number;
  total: number;
  error: string | null;
}

const CACHE = 'photoPeople';
/** While scanning, how often what was found is kept: each time writes all of it. */
const SAVE_MS = 5000;
const IDLE: PeopleProgress = { running: false, loadingModel: false, done: 0, total: 0, error: null };

/** Sealing what's found in an encrypted space, with its key while it's open here. */
export interface PeopleSeal {
  isEncrypted(vaultId: string): boolean;
  isOpen(vaultId: string): boolean;
  seal(vaultId: string, text: string): Promise<string | null>;
  open(vaultId: string, data: string): Promise<string | null>;
  subscribe(listener: () => void): () => void;
}

const SEALED = `${CACHE}:sealed`;
/** Which space each photo scanned in an encrypted space is in, as its faces say; one with none has only this. */
type Scanned = Record<string, string>;

/**
 * On-device People / face clustering store (since 2026-12-07). Persists detected face crops, 128-dim descriptors, and
 * person names locally in IndexedDB meta — 100% private on this device, works offline, and works on encrypted spaces.
 *
 * What's found in an encrypted space is kept sealed with its key, apart from the rest (since 2026-12-08; before, its
 * face crops and names were kept readable): it's in memory only while the space is open here, and a person known only
 * from there goes with it.
 */
export class PhotoPeopleStore {
  private data: PeopleData = EMPTY_PEOPLE;
  private progress: PeopleProgress = IDLE;
  private listeners = new Set<() => void>();
  private hydrated = false;
  private loading: Promise<void> | null = null;
  private keysDirty = false;
  private stopRequested = false;
  private active = true;
  private unsubSealer: (() => void) | null = null;

  constructor(
    private meta: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> },
    private detect: (blob: Blob) => Promise<RawDetectedFace[]> = detectFacesInBlob,
    private now: () => number = Date.now,
    private newId: () => string = () => crypto.randomUUID(),
    private sealer: PeopleSeal | null = null,
  ) {
    this.bindSealer();
  }

  private bindSealer() {
    if (this.unsubSealer || !this.sealer) return;
    this.unsubSealer = this.sealer.subscribe(() => {
      if (!this.active) return;
      if (this.hydrated) void this.serial(() => this.matchKeys());
      else this.keysDirty = true;
    });
  }

  /** Enables scanning/key watching on mount (and StrictMode remount) and halts background scans on teardown. */
  start(): () => void {
    this.active = true;
    this.bindSealer();
    return () => {
      this.active = false;
      this.stopRequested = true;
      this.unsubSealer?.();
      this.unsubSealer = null;
    };
  }

  /** The photos scanned in encrypted spaces open now, by space; and those spaces' bundles as they're kept. */
  private scannedIn: Scanned = {};
  private bundles: Record<string, string> = {};
  private opened = new Set<string>();
  private work: Promise<unknown> = Promise.resolve();

  /** One at a time, so a space locking while something's saved doesn't mix the two. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.work.then(work);
    this.work = run.catch(() => undefined);
    return run;
  }

  /** Which space each photo scanned is in, as far as is known. */
  private spacesOf(faces: readonly DetectedFace[]): (photoId: string) => string | undefined {
    const spaces = new Map(faces.map((f) => [f.photoId, f.vaultId]));
    return (id) => this.scannedIn[id] ?? spaces.get(id);
  }

  /** Brings in what's kept of spaces opened since, and lets go of those locked (including newly encrypted ones). */
  private async matchKeys() {
    const { sealer } = this;
    if (!sealer || !this.active) return;
    let data = this.data;
    const toEvict = new Set<string>();
    for (const id of [...this.opened]) {
      if (!sealer.isOpen(id)) {
        this.opened.delete(id);
        toEvict.add(id);
      }
    }
    // Also evict faces/scanned entries for spaces that became encrypted & locked before being migrated into `bundles`.
    const spaceOfInitial = this.spacesOf(data.faces);
    for (const f of data.faces) if (sealer.isEncrypted(f.vaultId) && !sealer.isOpen(f.vaultId)) toEvict.add(f.vaultId);
    for (const p of data.scanned) {
      const v = spaceOfInitial(p);
      if (v && sealer.isEncrypted(v) && !sealer.isOpen(v)) toEvict.add(v);
    }
    let needsPlaintextPurge = false;
    for (const id of toEvict) {
      const faces = data.faces.filter((f) => f.vaultId !== id);
      const left = new Set(faces.map((f) => f.personId));
      const gone = new Set(data.faces.filter((f) => f.vaultId === id && !left.has(f.personId)).map((f) => f.personId));
      const spaceOf = this.spacesOf(data.faces);
      const scanned = data.scanned.filter((p) => spaceOf(p) !== id);
      if (faces.length !== data.faces.length || scanned.length !== data.scanned.length) needsPlaintextPurge = true;
      data = { scanned, faces, people: data.people.filter((p) => !gone.has(p.id)) };
      for (const [p, v] of Object.entries(this.scannedIn)) if (v === id) delete this.scannedIn[p];
    }
    for (const [id, bundle] of Object.entries(this.bundles)) {
      if (this.opened.has(id) || !sealer.isOpen(id)) continue;
      const text = await sealer.open(id, bundle).catch(() => null);
      if (!text || !this.active || !sealer.isOpen(id)) continue;
      this.opened.add(id);
      const kept = JSON.parse(text) as PeopleData;
      const people = new Map(data.people.map((p) => [p.id, p]));
      for (const p of kept.people) if ((people.get(p.id)?.updatedAt ?? -1) < p.updatedAt) people.set(p.id, p);
      const had = new Set(data.faces.map((f) => f.id));
      data = { scanned: [...new Set([...data.scanned, ...kept.scanned])], faces: [...data.faces, ...kept.faces.filter((f) => !had.has(f.id))], people: [...people.values()] };
      for (const p of kept.scanned) this.scannedIn[p] = id;
    }
    // Check if an open space just became encrypted and has unsealed faces in memory that must migrate out of CACHE.
    const unsealedOpenEncrypted = data.faces.some((f) => sealer.isEncrypted(f.vaultId) && sealer.isOpen(f.vaultId) && !this.bundles[f.vaultId]);
    if (data !== this.data) {
      this.data = data;
      this.emit();
    }
    if (needsPlaintextPurge || unsealedOpenEncrypted) {
      await this.persistNow();
    }
  }

  /** Persists current state without re-entering `this.serial` (must be called inside `serial`). */
  private async persistNow(): Promise<void> {
    const { sealer, data } = this;
    const parts = new Map<string, PeopleData>();
    const open: PeopleData = { scanned: [], faces: [], people: [] };
    const partOf = (vaultId: string | undefined) => {
      if (!vaultId || !sealer?.isEncrypted(vaultId)) return open;
      return parts.get(vaultId) ?? parts.set(vaultId, { scanned: [], faces: [], people: [] }).get(vaultId)!;
    };
    const spaceOf = this.spacesOf(data.faces);
    for (const p of data.scanned) partOf(spaceOf(p)).scanned.push(p);
    for (const f of data.faces) partOf(f.vaultId).faces.push(f);
    for (const part of [open, ...parts.values()]) {
      const here = new Set(part.faces.map((f) => f.personId));
      part.people = data.people.filter((p) => here.has(p.id));
    }
    for (const [id, part] of parts) {
      const sealed = await sealer!.seal(id, JSON.stringify(part)).catch(() => null);
      if (!sealed) continue;
      this.bundles[id] = sealed;
      this.opened.add(id);
    }
    await this.meta.set(CACHE, open).catch(() => undefined);
    if (sealer) await this.meta.set(SEALED, this.bundles).catch(() => undefined);
  }

  /** Keeps it all: the open spaces' as it is, each encrypted space's sealed, and never one's without its key. */
  private save(): Promise<void> {
    return this.serial(() => this.persistNow());
  }

  getState = (): PeopleData => this.data;

  getProgress = (): PeopleProgress => this.progress;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private emit() {
    this.listeners.forEach((l) => l());
  }

  private async update(transform: (cur: PeopleData) => PeopleData) {
    await this.serial(async () => {
      if (!this.active) return;
      this.data = transform(this.data);
      this.emit();
      await this.persistNow();
    });
  }

  /** Encryption scope for clustering isolation: encrypted vaults cluster strictly within themselves, open vaults together. */
  private scopeOfVault(vaultId: string | undefined): string | null {
    return vaultId && this.sealer?.isEncrypted(vaultId) ? vaultId : null;
  }

  /** Assigns detected faces strictly within the same encryption scope so encrypted person names never cross into plaintext CACHE. */
  private assignScoped(data: PeopleData, detected: readonly Omit<DetectedFace, 'personId'>[], photoId: string, vaultId: string): PeopleData {
    const scope = this.scopeOfVault(vaultId);
    const inScopeFaces: DetectedFace[] = [];
    const outScopeFaces: DetectedFace[] = [];
    for (const f of data.faces) {
      if (this.scopeOfVault(f.vaultId) === scope) inScopeFaces.push(f);
      else outScopeFaces.push(f);
    }
    const inScopePersonIds = new Set(inScopeFaces.map((f) => f.personId));
    const outScopePersonIds = new Set(outScopeFaces.map((f) => f.personId));
    const inScopePeople = data.people.filter((p) => inScopePersonIds.has(p.id) && !outScopePersonIds.has(p.id));
    const outScopePeople = data.people.filter((p) => !inScopePersonIds.has(p.id) || outScopePersonIds.has(p.id));
    const scoped: PeopleData = { scanned: data.scanned, faces: inScopeFaces, people: inScopePeople };
    const updated = assignFacesToPeople(scoped, detected, [photoId], this.now(), () => `person-${this.newId()}`);
    const mergedPeople = new Map(outScopePeople.map((p) => [p.id, p]));
    for (const p of updated.people) mergedPeople.set(p.id, p);
    return {
      scanned: updated.scanned,
      faces: [...outScopeFaces, ...updated.faces],
      people: [...mergedPeople.values()],
    };
  }

  private setProgress(next: PeopleProgress) {
    this.progress = next;
    this.emit();
  }

  loadCached(): Promise<void> {
    if (!this.active || this.hydrated) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const saved = (await this.meta.get(CACHE).catch(() => null)) as PeopleData | null;
      if (!this.active) return;
      if (saved && Array.isArray(saved.scanned) && Array.isArray(saved.faces) && Array.isArray(saved.people)) {
        // Kept readable before 2026-12-08, an encrypted space's: let go, to be scanned again, sealed.
        const faces = saved.faces.filter((f) => !this.sealer?.isEncrypted(f.vaultId));
        if (faces.length !== saved.faces.length) {
          const dropped = new Set(saved.faces.filter((f) => this.sealer?.isEncrypted(f.vaultId)).map((f) => f.photoId));
          const here = new Set(faces.map((f) => f.personId));
          this.data = { scanned: saved.scanned.filter((p) => !dropped.has(p)), faces, people: saved.people.filter((p) => here.has(p.id)) };
          await this.meta.set(CACHE, this.data).catch(() => undefined);
        } else this.data = saved;
        this.emit();
      }
      if (this.sealer) {
        this.bundles = ((await this.meta.get(SEALED).catch(() => null)) as Record<string, string> | null) ?? {};
        if (!this.active) return;
        await this.serial(() => this.matchKeys());
      }
      if (this.active) {
        this.hydrated = true;
        // Drain any lock/unlock events that arrived while IDB hydration was in flight.
        while (this.active && this.keysDirty) {
          this.keysDirty = false;
          await this.serial(() => this.matchKeys());
        }
      }
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Seeds demo people once if the demo account has no local People index yet (never overwrites user edits or resets). */
  async seedDemoIfEmpty(items: readonly { id: string; vaultId: string }[]): Promise<void> {
    await this.loadCached();
    if (!this.active) return;
    const touched = await this.meta.get(`${CACHE}:init`).catch(() => null);
    if (!this.active || touched || this.data.scanned.length || this.data.people.length) return;
    const { buildDemoPeople } = await import('./demoPeople');
    const seeded = buildDemoPeople(items);
    if (!this.active || !seeded) return;
    await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
    await this.update(() => seeded);
  }

  /**
   * Scans unscanned photos (including in unlocked encrypted spaces!) on-device, persisting every few seconds so
   * closing the tab resumes cleanly from where it left off.
   */
  async scanPhotos(
    items: readonly { id: string; displayId: string; vaultId: string }[],
    fetchBlob: (displayId: string) => Promise<Blob | null>,
  ): Promise<PeopleProgress> {
    await this.loadCached();
    if (!this.active || this.progress.running) return this.progress;
    const already = new Set(this.data.scanned);
    const todo = items.filter((item) => !already.has(item.id));
    if (!todo.length) {
      this.setProgress(IDLE);
      return this.progress;
    }

    this.stopRequested = false;
    await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
    if (!this.active) return this.progress;
    this.setProgress({ running: true, loadingModel: true, done: 0, total: todo.length, error: null });
    let done = 0;
    let saved = this.now();
    let error: string | null = null;

    try {
      for (const item of todo) {
        if (this.stopRequested || !this.active) break;
        if (this.sealer?.isEncrypted(item.vaultId) && !this.sealer.isOpen(item.vaultId)) {
          done++;
          this.setProgress({ running: true, loadingModel: false, done, total: todo.length, error: null });
          continue;
        }
        const blob = await fetchBlob(item.displayId).catch(() => null);
        if (this.stopRequested || !this.active) break;
        if (!blob) {
          done++;
          this.setProgress({ running: true, loadingModel: false, done, total: todo.length, error: null });
          continue;
        }
        let rawFaces: RawDetectedFace[];
        try {
          rawFaces = await this.detect(blob);
        } catch (err) {
          error = err instanceof Error ? err.message : 'Face detection could not load on this browser.';
          break;
        }
        if (this.stopRequested || !this.active) break;
        const detected: Omit<DetectedFace, 'personId'>[] = rawFaces.map((f) => ({
          id: `face-${this.newId()}`,
          photoId: item.id,
          vaultId: item.vaultId,
          box: f.box,
          descriptor: f.descriptor,
          avatar: f.avatar,
        }));
        await this.serial(async () => {
          if (this.stopRequested || !this.active) return;
          // The space locked while it was looked at: nothing of it is kept.
          if (this.sealer?.isEncrypted(item.vaultId) && !this.sealer.isOpen(item.vaultId)) return;
          if (this.sealer?.isEncrypted(item.vaultId)) {
            this.scannedIn[item.id] = item.vaultId;
            // Let go of if it locks before it's kept; one with something kept already is opened by `matchKeys`.
            if (!this.bundles[item.vaultId]) this.opened.add(item.vaultId);
          }
          this.data = this.assignScoped(this.data, detected, item.id, item.vaultId);
          done++;
          this.setProgress({ running: true, loadingModel: false, done, total: todo.length, error: null });
          if (this.now() - saved >= SAVE_MS) {
            await this.persistNow();
            saved = this.now();
          }
        });
      }
      if (this.active) await this.save();
    } finally {
      this.setProgress({ running: false, loadingModel: false, done, total: todo.length, error });
    }
    return this.progress;
  }

  stopScan() {
    this.stopRequested = true;
  }

  async rename(personId: string, name: string) {
    await this.loadCached();
    await this.update((cur) => renamePerson(cur, personId, name, this.now()));
  }

  async merge(sourceId: string, targetId: string) {
    await this.loadCached();
    await this.update((cur) => {
      // Never merge people across distinct encryption boundaries (prevents leaking encrypted names into plaintext CACHE).
      const scopesOf = (pid: string) => new Set(cur.faces.filter((f) => f.personId === pid).map((f) => this.scopeOfVault(f.vaultId)));
      const srcScopes = scopesOf(sourceId);
      const dstScopes = scopesOf(targetId);
      if (srcScopes.size > 0 && dstScopes.size > 0) {
        const same = srcScopes.size === dstScopes.size && [...srcScopes].every((s) => dstScopes.has(s));
        if (!same) return cur;
      }
      return mergePeople(cur, sourceId, targetId, this.now());
    });
  }

  async removeFace(faceId: string) {
    await this.loadCached();
    await this.update((cur) => removeFaceFromPerson(cur, faceId, this.now(), () => `person-${this.newId()}`));
  }

  async toggleHide(personId: string) {
    await this.loadCached();
    await this.update((cur) => toggleHidePerson(cur, personId, this.now()));
  }

  async clearAll() {
    this.stopRequested = true;
    await this.loading?.catch(() => undefined);
    await this.serial(async () => {
      await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
      this.bundles = {};
      this.scannedIn = {};
      this.opened.clear();
      this.data = EMPTY_PEOPLE;
      this.emit();
      await this.persistNow();
    });
    this.setProgress(IDLE);
  }
}
