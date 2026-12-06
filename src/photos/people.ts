import {
  assignFacesToPeople,
  EMPTY_PEOPLE,
  encodeDescriptor,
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
const IDLE: PeopleProgress = { running: false, loadingModel: false, done: 0, total: 0, error: null };

/** Generates a clean SVG avatar data URL for seeded demo people (since demo photos are minimal illustrations). */
function demoAvatar(initials: string, bg: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="${bg}"/><circle cx="48" cy="36" r="17" fill="#fff" opacity=".92"/><path d="M20 88c2-18 14-28 28-28s26 10 28 28" fill="#fff" opacity=".92"/><text x="48" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="${bg}">${initials}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Deterministic 128-dim unit-like descriptor for demo people clusters. */
function demoDescriptor(seed: number): string {
  const arr = new Float32Array(128);
  for (let i = 0; i < 128; i++) arr[i] = Math.sin((i + 1) * seed) * 0.15;
  return encodeDescriptor(arr);
}

/**
 * Sample on-device People data seeded once for the demo account's illustrative photos (whose vector shapes don't have
 * photographic faces) so People filtering, renaming, merging, search-by-name, and Details face chips can be tried out
 * of the box against `npm run demo`. Real uploaded photos are scanned by `@vladmandic/face-api` on-device.
 */
export function buildDemoPeople(items: readonly { id: string; vaultId: string }[]): PeopleData | null {
  const byId = new Map(items.map((i) => [i.id, i.vaultId]));
  const beachVault = byId.get('demo-photo-beach-family');
  const cakeVault = byId.get('demo-photo-cake');
  const lakeVault = byId.get('demo-photo-lake-retake');
  if (!beachVault && !cakeVault && !lakeVault) return null;

  const samAvatar = demoAvatar('S', '#2b7a78');
  const avaAvatar = demoAvatar('A', '#d97706');
  const samDesc = demoDescriptor(1.7);
  const avaDesc = demoDescriptor(4.3);
  const now = Date.now();
  const faces: DetectedFace[] = [];
  const scanned: string[] = [];

  if (beachVault) {
    scanned.push('demo-photo-beach-family');
    faces.push(
      { id: 'demo-face-sam-1', photoId: 'demo-photo-beach-family', vaultId: beachVault, box: { x: 0.28, y: 0.48, w: 0.14, h: 0.18 }, descriptor: samDesc, personId: 'demo-person-sam', avatar: samAvatar },
      { id: 'demo-face-ava-1', photoId: 'demo-photo-beach-family', vaultId: beachVault, box: { x: 0.45, y: 0.56, w: 0.12, h: 0.16 }, descriptor: avaDesc, personId: 'demo-person-ava', avatar: avaAvatar },
    );
  }
  if (lakeVault) {
    scanned.push('demo-photo-lake-retake');
    faces.push({
      id: 'demo-face-sam-2',
      photoId: 'demo-photo-lake-retake',
      vaultId: lakeVault,
      box: { x: 0.42, y: 0.4, w: 0.14, h: 0.18 },
      descriptor: samDesc,
      personId: 'demo-person-sam',
      avatar: samAvatar,
    });
  }
  if (cakeVault) {
    scanned.push('demo-photo-cake');
    faces.push({
      id: 'demo-face-ava-2',
      photoId: 'demo-photo-cake',
      vaultId: cakeVault,
      box: { x: 0.36, y: 0.34, w: 0.16, h: 0.2 },
      descriptor: avaDesc,
      personId: 'demo-person-ava',
      avatar: avaAvatar,
    });
  }

  const people = [];
  if (faces.some((f) => f.personId === 'demo-person-sam')) {
    people.push({ id: 'demo-person-sam', name: 'Sam', coverFaceId: faces.find((f) => f.personId === 'demo-person-sam')!.id, updatedAt: now });
  }
  if (faces.some((f) => f.personId === 'demo-person-ava')) {
    people.push({ id: 'demo-person-ava', name: 'Ava', coverFaceId: faces.find((f) => f.personId === 'demo-person-ava')!.id, updatedAt: now });
  }
  return people.length ? { scanned, faces, people } : null;
}

/**
 * On-device People / face clustering store (since 2026-12-07). Persists detected face crops, 128-dim descriptors, and
 * person names locally in IndexedDB meta — 100% private on this device, works offline, and works on encrypted spaces.
 */
export class PhotoPeopleStore {
  private data: PeopleData = EMPTY_PEOPLE;
  private progress: PeopleProgress = IDLE;
  private listeners = new Set<() => void>();
  private hydrated = false;
  private stopRequested = false;

  constructor(
    private meta: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> },
    private detect: (blob: Blob) => Promise<RawDetectedFace[]> = detectFacesInBlob,
    private now: () => number = Date.now,
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  getState = (): PeopleData => this.data;

  getProgress = (): PeopleProgress => this.progress;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private emit() {
    this.listeners.forEach((l) => l());
  }

  private async update(next: PeopleData) {
    this.data = next;
    this.emit();
    await this.meta.set(CACHE, next).catch(() => undefined);
  }

  private setProgress(next: PeopleProgress) {
    this.progress = next;
    this.emit();
  }

  async loadCached(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    const saved = (await this.meta.get(CACHE).catch(() => null)) as PeopleData | null;
    if (saved && Array.isArray(saved.scanned) && Array.isArray(saved.faces) && Array.isArray(saved.people)) {
      this.data = saved;
      this.emit();
    }
  }

  /** Seeds demo people once if the demo account has no local People index yet (never overwrites user edits or resets). */
  async seedDemoIfEmpty(items: readonly { id: string; vaultId: string }[]): Promise<void> {
    await this.loadCached();
    const touched = await this.meta.get(`${CACHE}:init`).catch(() => null);
    if (touched || this.data.scanned.length || this.data.people.length) return;
    const seeded = buildDemoPeople(items);
    if (!seeded) return;
    await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
    await this.update(seeded);
  }

  /**
   * Scans unscanned photos (including in unlocked encrypted spaces!) on-device, persisting every few photos so
   * closing the tab resumes cleanly from where it left off.
   */
  async scanPhotos(
    items: readonly { id: string; displayId: string; vaultId: string }[],
    fetchBlob: (displayId: string) => Promise<Blob | null>,
  ): Promise<PeopleProgress> {
    await this.loadCached();
    if (this.progress.running) return this.progress;
    const already = new Set(this.data.scanned);
    const todo = items.filter((item) => !already.has(item.id));
    if (!todo.length) {
      this.setProgress(IDLE);
      return this.progress;
    }

    this.stopRequested = false;
    await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
    this.setProgress({ running: true, loadingModel: true, done: 0, total: todo.length, error: null });
    let done = 0;
    let error: string | null = null;

    try {
      for (const item of todo) {
        if (this.stopRequested) break;
        const blob = await fetchBlob(item.displayId).catch(() => null);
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
        const detected: Omit<DetectedFace, 'personId'>[] = rawFaces.map((f) => ({
          id: `face-${this.newId()}`,
          photoId: item.id,
          vaultId: item.vaultId,
          box: f.box,
          descriptor: f.descriptor,
          avatar: f.avatar,
        }));
        const next = assignFacesToPeople(this.data, detected, [item.id], this.now(), () => `person-${this.newId()}`);
        this.data = next;
        done++;
        this.setProgress({ running: true, loadingModel: false, done, total: todo.length, error: null });
        if (done % 3 === 0 || detected.length > 0) {
          await this.meta.set(CACHE, this.data).catch(() => undefined);
        }
      }
      await this.meta.set(CACHE, this.data).catch(() => undefined);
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
    await this.update(renamePerson(this.data, personId, name, this.now()));
  }

  async merge(sourceId: string, targetId: string) {
    await this.loadCached();
    await this.update(mergePeople(this.data, sourceId, targetId, this.now()));
  }

  async removeFace(faceId: string) {
    await this.loadCached();
    await this.update(removeFaceFromPerson(this.data, faceId, this.now(), () => `person-${this.newId()}`));
  }

  async toggleHide(personId: string) {
    await this.loadCached();
    await this.update(toggleHidePerson(this.data, personId, this.now()));
  }

  async clearAll() {
    this.stopRequested = true;
    await this.meta.set(`${CACHE}:init`, true).catch(() => undefined);
    await this.update(EMPTY_PEOPLE);
    this.setProgress(IDLE);
  }
}
