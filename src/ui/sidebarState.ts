import { useSyncExternalStore } from 'react';

/**
 * Whether a computer's sidebar is hidden, for more room for the page, kept on this device. Its own button hides it,
 * the one before each page's title shows it again, and Cmd+\ (Ctrl+\) does either, as in Notion and other apps.
 * A phone has no sidebar, so it's never asked there.
 */
const KEY = 'notes-app:sidebar-hidden';
let hidden: boolean = (() => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
})();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function setSidebarHidden(next: boolean) {
  hidden = next;
  try {
    if (next) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // Hidden for this visit only.
  }
  listeners.forEach((l) => l());
}

export const toggleSidebar = () => setSidebarHidden(!hidden);

export const isSidebarHidden = () => hidden;

export function useSidebarHidden(): boolean {
  return useSyncExternalStore(subscribe, () => hidden);
}
