import { useSyncExternalStore } from 'react';

/**
 * Whether the owner has paused this version of the app (`src/domain/appVersions.ts`): the owner's words, "" when there
 * are none, or null when it isn't. Every answer from the server says, so it's as fresh as the last one.
 */
let paused: string | null = null;
const listeners = new Set<() => void>();

export function heardPaused(header: string | null): void {
  let next = header === null || header === '1' ? header && '' : header;
  try {
    next = next && decodeURIComponent(next);
  } catch {
    next = '';
  }
  if (next === paused) return;
  paused = next;
  for (const l of listeners) l();
}

export const usePaused = (): string | null =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => paused,
    () => null,
  );
