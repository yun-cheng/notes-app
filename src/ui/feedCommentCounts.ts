import { useSyncExternalStore } from 'react';

const MAX_ENTRIES = 500;
let counts: ReadonlyMap<string, number> = new Map();
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): ReadonlyMap<string, number> {
  return counts;
}

/** Records a fresher live-fetched comment count for a feed card so its card badge updates immediately. */
export function setLiveFeedCommentCount(cardId: string, count: number): void {
  if (!cardId || !Number.isFinite(count) || count < 0) return;
  const rounded = Math.round(count);
  if (counts.get(cardId) === rounded) return;
  const next = new Map(counts);
  next.set(cardId, rounded);
  if (next.size > MAX_ENTRIES) {
    const oldest = next.keys().next().value;
    if (oldest) next.delete(oldest);
  }
  counts = next;
  for (const fn of listeners) fn();
}

/** Clears all cached live comment counts on account switch or sign-out. */
export function clearLiveFeedCommentCounts(): void {
  if (!counts.size) return;
  counts = new Map();
  for (const fn of listeners) fn();
}

export function useLiveFeedCommentCounts(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useLiveFeedCommentCount(cardId: string): number | undefined {
  const map = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return map.get(cardId);
}
