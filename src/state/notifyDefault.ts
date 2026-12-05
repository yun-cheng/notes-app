import { useSyncExternalStore } from 'react';
import type { NotifyMode } from '../domain/notifications';
import { useServices } from './CardsContext';

/**
 * The account's default for being told of what's new in its shared spaces (Settings, Notifications), as the server
 * last said with a sync, kept on the device so the list of spaces shows which are quiet before the next one.
 */
const key = (accountId: string) => `notes-app:notify-default:${accountId}`;
const known = new Map<string, NotifyMode>();
const listeners = new Set<() => void>();

export function getNotifyDefault(accountId: string): NotifyMode {
  let mode = known.get(accountId);
  if (!mode) {
    try {
      const raw = localStorage.getItem(key(accountId));
      mode = raw === 'replies' || raw === 'off' ? raw : 'all';
    } catch {
      mode = 'all';
    }
    known.set(accountId, mode);
  }
  return mode;
}

/** What the server says it is, or what was just picked. */
export function setNotifyDefaultLocal(accountId: string, mode: NotifyMode) {
  if (getNotifyDefault(accountId) === mode) return;
  known.set(accountId, mode);
  try {
    localStorage.setItem(key(accountId), mode);
  } catch {
    // Kept for this visit.
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useNotifyDefault(): NotifyMode {
  const { accountId } = useServices();
  return useSyncExternalStore(subscribe, () => getNotifyDefault(accountId));
}
