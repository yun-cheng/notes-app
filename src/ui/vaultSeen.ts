import { useSyncExternalStore } from 'react';
import type { CardIndex } from '../domain/cardIndex';
import type { Vault } from '../domain/types';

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

type Unread = { index: CardIndex; sharedInto: ReadonlyMap<string, readonly string[]>; vaults: readonly Vault[]; locked: ReadonlySet<string>; accountId: string; seen: Readonly<Record<string, number>> };
let lastUnread: { args: Unread; counts: Map<string, number> } | null = null;

/**
 * How many entries other members wrote in each shared space this device can read, after it last saw that space:
 * spaces with none are left out. One pass over the cards for every space, kept until the cards, spaces or what's
 * been seen change, as the sidebar and the browser tab's title both ask on every redraw.
 */
export function unreadBySpace(args: Unread): Map<string, number> {
  const last = lastUnread?.args;
  if (last && (Object.keys(args) as (keyof Unread)[]).every((k) => last[k] === args[k])) return lastUnread!.counts;
  const { index, sharedInto, vaults, locked, accountId, seen } = args;
  const counted = new Set(vaults.filter((v) => (v.members ?? 1) > 1 && !locked.has(v.id) && !v.withheld).map((v) => v.id));
  const counts = new Map<string, number>();
  const count = (vaultId: string, createdAt: number) => {
    if (counted.has(vaultId) && createdAt > (seen[vaultId] ?? 0)) counts.set(vaultId, (counts.get(vaultId) ?? 0) + 1);
  };
  if (counted.size) {
    for (const card of index.live) {
      if (card.type === 'tag' || card.archived || card.template || !card.author || card.author.id === accountId) continue;
      count(card.vaultId, card.createdAt);
      for (const vaultId of sharedInto.get(card.id) ?? []) if (vaultId !== card.vaultId) count(vaultId, card.createdAt);
    }
  }
  lastUnread = { args, counts };
  return counts;
}
