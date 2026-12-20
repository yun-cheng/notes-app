import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'notes.feed.readIds.v1';
const MAX_READ_IDS = 2000;

let cache: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();
let storageListenerBound = false;

function ensureStorageListener() {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY || e.key === null) {
      cache = null;
      for (const fn of listeners) fn();
    }
  });
}

function loadFromStorage(): ReadonlySet<string> {
  ensureStorageListener();
  if (cache) return cache;
  try {
    if (typeof localStorage === 'undefined') {
      cache = new Set();
      return cache;
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cache = new Set();
      return cache;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(-MAX_READ_IDS);
      cache = new Set(ids);
      return cache;
    }
  } catch {
    // Ignore storage quota / parse errors.
  }
  cache = new Set();
  return cache;
}

function persist(next: ReadonlySet<string>) {
  cache = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...next].slice(-MAX_READ_IDS)));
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

/** Marks a feed card as read by the current user (persisted locally, bounded to 2,000 recent IDs). */
export function markFeedCardRead(cardId: string): void {
  if (!cardId) return;
  const current = loadFromStorage();
  if (current.has(cardId)) return;
  const next = new Set(current);
  next.add(cardId);
  if (next.size > MAX_READ_IDS) {
    const oldest = next.values().next().value;
    if (oldest) next.delete(oldest);
  }
  persist(next);
}

/** Marks a feed card as unread so it stands out again in the feed list. */
export function markFeedCardUnread(cardId: string): void {
  if (!cardId) return;
  const current = loadFromStorage();
  if (!current.has(cardId)) return;
  const next = new Set(current);
  next.delete(cardId);
  persist(next);
}

export function isFeedCardRead(cardId: string): boolean {
  return loadFromStorage().has(cardId);
}

/** Returns an immutable snapshot of currently read feed card IDs (for deferred hiding on page refresh). */
export function getReadFeedIdsSnapshot(): ReadonlySet<string> {
  return new Set(loadFromStorage());
}

/** Reactive set of feed card IDs the user has already read. */
export function useReadFeedIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, loadFromStorage, loadFromStorage);
}

/** Reactive boolean for a single card's read state. */
export function useIsFeedCardRead(cardId: string, enabled: boolean): boolean {
  const ids = useSyncExternalStore(subscribe, loadFromStorage, loadFromStorage);
  return enabled && ids.has(cardId);
}
