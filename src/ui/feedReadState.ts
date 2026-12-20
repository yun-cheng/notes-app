import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'notes.feed.readIds.v1';
const TIMES_STORAGE_KEY = 'notes.feed.readTimes.v1';
const MAX_READ_IDS = 2000;
const RE_READ_BUMP_MIN_MS = 1000;

interface ReadStateSnapshot {
  ids: ReadonlySet<string>;
  times: ReadonlyMap<string, number>;
}

let cache: ReadStateSnapshot | null = null;
const listeners = new Set<() => void>();
let storageListenerBound = false;

function ensureStorageListener() {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY || e.key === TIMES_STORAGE_KEY || e.key === null) {
      cache = null;
      for (const fn of listeners) fn();
    }
  });
}

function loadFromStorage(): ReadStateSnapshot {
  ensureStorageListener();
  if (cache) return cache;
  const ids = new Set<string>();
  const times = new Map<string, number>();
  try {
    if (typeof localStorage !== 'undefined') {
      const rawTimes = localStorage.getItem(TIMES_STORAGE_KEY);
      const parsedTimes: Record<string, number> = {};
      if (rawTimes) {
        const obj = JSON.parse(rawTimes);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj)) {
            if (typeof k === 'string' && k.length > 0 && typeof v === 'number' && Number.isFinite(v) && v > 0) {
              parsedTimes[k] = v;
            }
          }
        }
      }
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const clean = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(-MAX_READ_IDS);
          // Preserve insertion order for legacy entries that lack an explicit timestamp.
          clean.forEach((id, idx) => {
            ids.add(id);
            times.set(id, parsedTimes[id] ?? idx + 1);
          });
        }
      } else {
        const entries = Object.entries(parsedTimes)
          .sort((a, b) => a[1] - b[1])
          .slice(-MAX_READ_IDS);
        for (const [id, ts] of entries) {
          ids.add(id);
          times.set(id, ts);
        }
      }
    }
  } catch {
    // Ignore storage quota / parse errors.
  }
  cache = { ids, times };
  return cache;
}

function persist(nextIds: Set<string>, nextTimes: Map<string, number>) {
  // Trim oldest entries by read order when exceeding MAX_READ_IDS.
  if (nextIds.size > MAX_READ_IDS) {
    const ordered = [...nextIds].sort((a, b) => (nextTimes.get(a) ?? 0) - (nextTimes.get(b) ?? 0));
    const dropCount = ordered.length - MAX_READ_IDS;
    for (let i = 0; i < dropCount; i++) {
      nextIds.delete(ordered[i]);
      nextTimes.delete(ordered[i]);
    }
  }
  cache = { ids: nextIds, times: nextTimes };
  try {
    if (typeof localStorage !== 'undefined') {
      const idList = [...nextIds].slice(-MAX_READ_IDS);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(idList));
      const timesObj: Record<string, number> = {};
      for (const id of idList) {
        const ts = nextTimes.get(id);
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) timesObj[id] = ts;
      }
      localStorage.setItem(TIMES_STORAGE_KEY, JSON.stringify(timesObj));
    }
  } catch {
    // Ignore storage quota errors.
  }
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Marks a feed card as read by the current user and records its read timestamp (persisted locally,
 * bounded to 2,000 recent IDs). Re-opening an already-read post updates its read timestamp so
 * "Read time" sort reflects most-recently-read order without thrashing within the same second.
 */
export function markFeedCardRead(cardId: string, readAt?: number): void {
  if (!cardId) return;
  const current = loadFromStorage();
  const prevTs = current.times.get(cardId);
  const now = Date.now();
  let ts: number;
  if (typeof readAt === 'number' && Number.isFinite(readAt)) {
    ts = Math.max(1, Math.floor(readAt));
  } else {
    let maxRecent = 0;
    for (const v of current.times.values()) {
      if (v > maxRecent && v <= now + 10_000) maxRecent = v;
    }
    ts = Math.max(now, maxRecent + 1);
  }
  let latestId: string | null = null;
  let latestTs = 0;
  for (const [id, v] of current.times.entries()) {
    if (v >= latestTs) {
      latestTs = v;
      latestId = id;
    }
  }
  // Only debounce duplicate re-renders of the ALREADY most-recently-read card (e.g. StrictMode double-effect),
  // never suppressing legitimate rapid A -> B -> A re-read ordering within 1 second.
  if (current.ids.has(cardId) && latestId === cardId && prevTs !== undefined && Math.abs(ts - prevTs) < RE_READ_BUMP_MIN_MS) {
    return;
  }
  const nextIds = new Set(current.ids);
  // Delete and re-add so Set iteration order also reflects most-recent read order.
  nextIds.delete(cardId);
  nextIds.add(cardId);
  const nextTimes = new Map(current.times);
  nextTimes.set(cardId, ts);
  persist(nextIds, nextTimes);
}

/** Marks a feed card as unread so it stands out again in the feed list. */
export function markFeedCardUnread(cardId: string): void {
  if (!cardId) return;
  const current = loadFromStorage();
  if (!current.ids.has(cardId)) return;
  const nextIds = new Set(current.ids);
  nextIds.delete(cardId);
  const nextTimes = new Map(current.times);
  nextTimes.delete(cardId);
  persist(nextIds, nextTimes);
}

export function isFeedCardRead(cardId: string): boolean {
  return loadFromStorage().ids.has(cardId);
}

export function getFeedCardReadAt(cardId: string): number | undefined {
  return loadFromStorage().times.get(cardId);
}

/** Returns an immutable snapshot of currently read feed card IDs (for deferred hiding on page refresh). */
export function getReadFeedIdsSnapshot(): ReadonlySet<string> {
  return new Set(loadFromStorage().ids);
}

/** Returns an immutable snapshot of cardId -> readAt timestamps (ms). */
export function getReadFeedTimesSnapshot(): ReadonlyMap<string, number> {
  return new Map(loadFromStorage().times);
}

/** Reactive set of feed card IDs the user has already read. */
export function useReadFeedIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => loadFromStorage().ids, () => loadFromStorage().ids);
}

/** Reactive map of cardId -> readAt timestamp (ms) for ordering read posts by read time. */
export function useReadFeedTimes(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribe, () => loadFromStorage().times, () => loadFromStorage().times);
}

/** Reactive boolean for a single card's read state. */
export function useIsFeedCardRead(cardId: string, enabled: boolean): boolean {
  const ids = useSyncExternalStore(subscribe, () => loadFromStorage().ids, () => loadFromStorage().ids);
  return enabled && ids.has(cardId);
}

/** Test-only helper to clear the in-memory snapshot cache so storage migration & reload paths can be unit-tested. */
export function resetReadFeedCacheForTest(): void {
  cache = null;
}
