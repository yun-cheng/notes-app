import { useSyncExternalStore } from 'react';
import type { CardIndex } from '../domain/cardIndex';

const keyFor = (accountId: string) => `notes-app:vault-seen:${accountId}`;
const cache = new Map<string, Record<string, number>>();
const listeners = new Set<() => void>();

function load(accountId: string): Record<string, number> {
  const existing = cache.get(accountId);
  if (existing) return existing;
  let parsed: Record<string, number> = {};
  try {
    const raw = localStorage.getItem(keyFor(accountId));
    if (raw) {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object') {
        parsed = Object.fromEntries(
          Object.entries(obj as Record<string, unknown>).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)),
        ) as Record<string, number>;
      }
    }
  } catch {
    // Storage unavailable: keep seen timestamps in memory for this session.
  }
  cache.set(accountId, parsed);
  return parsed;
}

/** Records that this device has seen entries in `vaultId` up to `at` (ms). */
export function markVaultSeen(accountId: string, vaultId: string, at: number): void {
  const current = load(accountId);
  if ((current[vaultId] ?? 0) >= at) return;
  const next = { ...current, [vaultId]: at };
  cache.set(accountId, next);
  try {
    localStorage.setItem(keyFor(accountId), JSON.stringify(next));
  } catch {
    // Ignore storage errors.
  }
  for (const fn of listeners) fn();
}

export function useVaultSeen(accountId: string): Readonly<Record<string, number>> {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => listeners.delete(onStoreChange);
    },
    () => load(accountId),
  );
}

/** Counts live entries in a shared vault written by other members after `seenAt`. */
export function unreadInVault(
  index: CardIndex,
  sharedInto: ReadonlyMap<string, readonly string[]>,
  vaultId: string,
  accountId: string,
  seenAt: number,
): number {
  let unread = 0;
  for (const card of index.live) {
    if (card.type === 'tag' || card.archived || card.template) continue;
    if (card.vaultId !== vaultId && !sharedInto.get(card.id)?.includes(vaultId)) continue;
    if (!card.author || card.author.id === accountId) continue;
    if (card.createdAt > seenAt) unread++;
  }
  return unread;
}
