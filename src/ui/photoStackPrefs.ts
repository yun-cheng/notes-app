import { useSyncExternalStore } from 'react';

interface StoredStackPrefs {
  unstacked: string[];
  topPicks: Record<string, string>;
}

export interface PhotoStackPrefs {
  unstacked: ReadonlySet<string>;
  topPicks: ReadonlyMap<string, string>;
}

const KEY = 'notes-app:photo-stacks';
const EMPTY: PhotoStackPrefs = { unstacked: new Set(), topPicks: new Map() };

function read(): PhotoStackPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<StoredStackPrefs>;
    const unstacked = new Set(Array.isArray(raw.unstacked) ? raw.unstacked.filter((x): x is string => typeof x === 'string') : []);
    const topPicks = new Map<string, string>();
    if (raw.topPicks && typeof raw.topPicks === 'object') {
      for (const [k, v] of Object.entries(raw.topPicks)) if (typeof v === 'string') topPicks.set(k, v);
    }
    return { unstacked, topPicks };
  } catch {
    return EMPTY;
  }
}

let current: PhotoStackPrefs = typeof window === 'undefined' ? EMPTY : read();
const listeners = new Set<() => void>();

function save(next: PhotoStackPrefs) {
  current = next;
  try {
    const data: StoredStackPrefs = {
      unstacked: [...next.unstacked].slice(-500),
      topPicks: Object.fromEntries([...next.topPicks.entries()].slice(-500)),
    };
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    // Kept in memory for this visit.
  }
  listeners.forEach((l) => l());
}

/** Permanently expands a specific Photo Stack back into individual tiles on this device. */
export function unstackPhotoGroup(stackKey: string) {
  if (current.unstacked.has(stackKey)) return;
  const unstacked = new Set(current.unstacked);
  unstacked.add(stackKey);
  save({ unstacked, topPicks: current.topPicks });
}

/** Re-stacks a previously unstacked group (used for Undo). */
export function restackPhotoGroup(stackKey: string) {
  if (!current.unstacked.has(stackKey)) return;
  const unstacked = new Set(current.unstacked);
  unstacked.delete(stackKey);
  save({ unstacked, topPicks: current.topPicks });
}

/** Chooses a different shot as the Top pick for a Photo Stack on this device. */
export function setStackTopPick(stackKey: string, photoId: string) {
  if (current.topPicks.get(stackKey) === photoId) return;
  const topPicks = new Map(current.topPicks);
  topPicks.set(stackKey, photoId);
  save({ unstacked: current.unstacked, topPicks });
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const usePhotoStackPrefs = (): PhotoStackPrefs => useSyncExternalStore(subscribe, () => current, () => EMPTY);
