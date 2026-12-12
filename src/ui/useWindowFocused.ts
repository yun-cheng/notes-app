import { useSyncExternalStore } from 'react';

/**
 * Shared subscription for whether the browser window is currently visible and focused.
 * Uses a single set of global listeners so dozens of animated/video stickers add zero per-tile listener overhead.
 */

const listeners = new Set<() => void>();
let listening = false;

const readFocused = (): boolean => {
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'visible' && document.hasFocus();
};

const notify = () => listeners.forEach((l) => l());

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!listening && typeof window !== 'undefined') {
    listening = true;
    window.addEventListener('focus', notify);
    window.addEventListener('blur', notify);
    document.addEventListener('visibilitychange', notify);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && listening && typeof window !== 'undefined') {
      listening = false;
      window.removeEventListener('focus', notify);
      window.removeEventListener('blur', notify);
      document.removeEventListener('visibilitychange', notify);
    }
  };
}

export function useWindowFocused(): boolean {
  return useSyncExternalStore(subscribe, readFocused, () => true);
}
