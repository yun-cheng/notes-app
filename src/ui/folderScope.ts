import { useSyncExternalStore } from 'react';
import { BUILTIN_ALL, BUILTIN_FEEDS, BUILTIN_PERSONAL, BUILTIN_SHARED, filterVaultsByFolder, type ChatFolder } from '../domain/chatFolders';
import { isFeedSpace } from '../domain/chatSettings';
import type { Vault } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';

/**
 * The folder picked above the list of spaces (All, Shared, Personal, or one of the account's own), kept on this device.
 * Besides narrowing the list, it scopes the views across spaces (Today, the calendar, Photos, Search) to its spaces.
 */
const KEY = 'notes-app:chat-folder';
let folderAccountId: string | null = null;
const folderKey = (accountId: string | null) => (accountId ? `${KEY}:${accountId}` : KEY);

function readPicked(accountId: string | null): string {
  try {
    return localStorage.getItem(folderKey(accountId)) || BUILTIN_ALL;
  } catch {
    return BUILTIN_ALL;
  }
}

let picked: string = readPicked(null);
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function setFolderScopeAccount(accountId: string | null) {
  folderAccountId = accountId;
  picked = readPicked(accountId);
  listeners.forEach((l) => l());
}

export function forgetFolderScope(accountId: string) {
  if (folderAccountId === accountId) {
    picked = BUILTIN_ALL;
    listeners.forEach((l) => l());
  }
  try {
    localStorage.removeItem(`${KEY}:${accountId}`);
    localStorage.removeItem(KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function pickFolder(id: string) {
  picked = id;
  try {
    localStorage.setItem(folderKey(folderAccountId), id);
  } catch {
    // Picked for this visit only.
  }
  listeners.forEach((l) => l());
}

export interface FolderTab {
  id: string;
  label: string;
}

/** The folder tabs there are, given the spaces shown and the account's own folders: Feeds when any Feed Space exists; Shared and Personal when some space is shared. */
export function folderTabs(shown: readonly Vault[], folders: readonly ChatFolder[]): FolderTab[] {
  const hasShared = shown.some((v) => (v.members ?? 1) > 1);
  const hasFeeds = shown.some((v) => isFeedSpace(v));
  return [
    { id: BUILTIN_ALL, label: 'All' },
    ...(hasFeeds ? [{ id: BUILTIN_FEEDS, label: 'Feeds' }] : []),
    ...(hasShared ? [{ id: BUILTIN_SHARED, label: 'Shared' }, { id: BUILTIN_PERSONAL, label: 'Personal' }] : []),
    ...folders.map((f) => ({ id: f.id, label: f.name })),
  ];
}

/** The folder picked, if it's still one there is (a custom one may have been deleted elsewhere), else All. */
export function useFolder(shown: readonly Vault[], folders: readonly ChatFolder[]): FolderTab {
  const id = useSyncExternalStore(subscribe, () => picked, () => BUILTIN_ALL);
  const tabs = folderTabs(shown, folders);
  return tabs.find((t) => t.id === id) ?? tabs[0];
}

/**
 * The folder picked, with the IDs of its spaces, or none when it's All: what a view across spaces keeps to.
 * Recomputed only when the spaces, the folders or the pick change.
 */
export function useFolderScope(): { folder: FolderTab; ids: readonly string[] } | null {
  const id = useSyncExternalStore(subscribe, () => picked, () => BUILTIN_ALL);
  return useCardsSelect(
    (v) => {
      if (id === BUILTIN_ALL) return null;
      const shown = v.vaults.filter((vault) => !vault.archived_at && !(vault.hidden && v.locked.has(vault.id)));
      const folder = folderTabs(shown, v.chatFolders).find((t) => t.id === id);
      if (!folder || folder.id === BUILTIN_ALL) return null;
      return { folder, ids: filterVaultsByFolder(shown, folder.id, v.chatFolders).map((vault) => vault.id) };
    },
    (a, b) => a === b || (!!a && !!b && a.folder.id === b.folder.id && a.folder.label === b.folder.label && a.ids.join() === b.ids.join()),
  );
}
