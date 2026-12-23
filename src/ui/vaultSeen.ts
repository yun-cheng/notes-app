import { useSyncExternalStore } from 'react';
import type { CardIndex } from '../domain/cardIndex';
import { isChatSpace, isFeedCardSensitive, isSavedMessages } from '../domain/chatSettings';
import type { Vault } from '../domain/types';
import type { Drafts } from '../state/drafts';

/**
 * Per-space read state (`at` timestamp + optional manual `unread` flag), kept locally in `localStorage` and synced
 * privately across the user's own devices via `Drafts` (`kind: 'seen'`, never shared with other members).
 */

export interface SeenEntry {
  at: number;
  unread?: true;
}

export type SeenMap = Record<string, SeenEntry>;

const keyFor = (accountId: string) => `notes-app:vault-seen:${accountId}`;
const cache = new Map<string, SeenMap>();
const listeners = new Set<() => void>();
const boundDrafts = new Map<string, Drafts>();

function parseEntry(raw: unknown): SeenEntry | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { at: raw };
  if (raw && typeof raw === 'object') {
    const r = raw as { at?: unknown; unread?: unknown };
    const at = typeof r.at === 'number' && Number.isFinite(r.at) && r.at >= 0 ? r.at : 0;
    return r.unread === true ? { at, unread: true } : { at };
  }
  return null;
}

function load(accountId: string): SeenMap {
  const existing = cache.get(accountId);
  if (existing) return existing;
  const parsed: SeenMap = {};
  try {
    const raw = localStorage.getItem(keyFor(accountId));
    if (raw) {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          const entry = parseEntry(v);
          if (entry) parsed[k] = entry;
        }
      }
    }
  } catch {
    // Storage unavailable: keep seen timestamps in memory for this session.
  }
  cache.set(accountId, parsed);
  return parsed;
}

function persist(accountId: string, next: SeenMap) {
  cache.set(accountId, next);
  try {
    localStorage.setItem(keyFor(accountId), JSON.stringify(next));
  } catch {
    // Ignore storage errors.
  }
  for (const fn of listeners) fn();
}

/** Timestamp (ms) up to which `accountId` has seen `vaultId`, or 0 if never seen. */
export function getVaultSeen(accountId: string, vaultId: string): number {
  return load(accountId)[vaultId]?.at ?? 0;
}

/** Whether `vaultId` was explicitly marked as unread by the user. */
export function isVaultManuallyUnread(accountId: string, vaultId: string): boolean {
  return !!load(accountId)[vaultId]?.unread;
}

/** Records that this account has seen entries in `vaultId` up to `at` (ms) and clears any manual unread flag. */
export function markVaultSeen(accountId: string, vaultId: string, at: number): void {
  const current = load(accountId);
  const prev = current[vaultId];
  const nextAt = Math.max(prev?.at ?? 0, at);
  if (prev && prev.at === nextAt && !prev.unread) return;
  const entry: SeenEntry = { at: nextAt };
  persist(accountId, { ...current, [vaultId]: entry });
  boundDrafts.get(accountId)?.set('seen', vaultId, entry);
}

/** Marks `vaultId` as unread manually (and syncs to the user's other devices). */
export function markVaultUnread(accountId: string, vaultId: string): void {
  const current = load(accountId);
  const prev = current[vaultId];
  if (prev?.unread) return;
  const entry: SeenEntry = { at: prev?.at ?? 0, unread: true };
  persist(accountId, { ...current, [vaultId]: entry });
  boundDrafts.get(accountId)?.set('seen', vaultId, entry);
}

/** Clears an account's cached and stored read state (called on sign-out and in tests). */
export function forgetVaultSeen(accountId: string): void {
  cache.delete(accountId);
  try {
    localStorage.removeItem(keyFor(accountId));
  } catch {
    // Ignore storage errors.
  }
  for (const fn of listeners) fn();
}

/**
 * Pure merge of a remote `seen` watermark from another device (newer timestamp or explicit manual unread toggle wins).
 * Returns the merged entry when local state should change, or `null` when no update is needed.
 */
export function mergeRemoteSeen(local: SeenEntry | undefined, remote: SeenEntry): SeenEntry | null {
  if (local && local.at === remote.at && !!local.unread === !!remote.unread) return null;
  // Never regress a read watermark unless remote explicitly toggled manual unread.
  if (local && remote.at < local.at && !remote.unread) return null;
  const nextAt = Math.max(local?.at ?? 0, remote.at);
  const merged: SeenEntry = remote.unread ? { at: nextAt, unread: true } : { at: nextAt };
  if (local && local.at === merged.at && !!local.unread === !!merged.unread) return null;
  return merged;
}

/** Merges a remote `seen` watermark from another device (newer timestamp or explicit unread toggle wins). */
function applyRemote(accountId: string, vaultId: string, raw: unknown): void {
  const remote = parseEntry(raw);
  if (!remote) return;
  const current = load(accountId);
  const merged = mergeRemoteSeen(current[vaultId], remote);
  if (!merged) return;
  persist(accountId, { ...current, [vaultId]: merged });
}

/** Connects `vaultSeen` to `Drafts` for cross-device sync and `storage` events for cross-tab sync. */
export function bindVaultSeenDrafts(accountId: string, drafts: Drafts): () => void {
  boundDrafts.set(accountId, drafts);
  // Hydrate any synced seen entries already fetched on this device.
  for (const [vaultId, val] of Object.entries(drafts.list('seen'))) {
    applyRemote(accountId, vaultId, val);
  }
  const unsubDrafts = drafts.subscribe((kind, key) => {
    if (kind !== 'seen') return;
    applyRemote(accountId, key, drafts.get('seen', key));
  });
  const onStorage = (e: StorageEvent) => {
    if (e.key !== keyFor(accountId)) return;
    cache.delete(accountId);
    for (const fn of listeners) fn();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    if (boundDrafts.get(accountId) === drafts) boundDrafts.delete(accountId);
    unsubDrafts();
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function useVaultSeen(accountId: string): Readonly<SeenMap> {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => listeners.delete(onStoreChange);
    },
    () => load(accountId),
  );
}

type Unread = { index: CardIndex; sharedInto: ReadonlyMap<string, readonly string[]>; vaults: readonly Vault[]; locked: ReadonlySet<string>; accountId: string; seen: Readonly<SeenMap> };
let lastUnread: { args: Unread; counts: Map<string, number> } | null = null;

/**
 * How many entries other members wrote in each shared or Telegram chat space this device can read, after it last saw
 * that space, plus any space manually marked as unread (showing at least 1). Spaces with none are left out.
 */
export function unreadBySpace(args: Unread): Map<string, number> {
  const last = lastUnread?.args;
  if (last && (Object.keys(args) as (keyof Unread)[]).every((k) => last[k] === args[k])) return lastUnread!.counts;
  const { index, sharedInto, vaults, locked, accountId, seen } = args;
  const sharedIds = new Set<string>();
  const telegramIds = new Set<string>();
  const feedEligibleIds = new Set<string>();
  const eligibleIds = new Set<string>();
  const lockedEligibleIds = new Set<string>();
  const ownAliasByVault = new Map<string, string>();
  const vaultFeedById = new Map(vaults.map((v) => [v.id, v.chat?.feed]));
  for (const v of vaults) {
    if (v.withheld || (v.archived_at ?? 0) > 0 || (v.hidden && locked.has(v.id))) continue;
    // Always keep the space eligible for explicit manual "Mark as unread", even in Calm Mode.
    eligibleIds.add(v.id);
    // Reeder Calm Mode: suppress automatic unread counts on high-volume feed spaces.
    if (v.chat?.feed?.calmMode) continue;
    if (v.my_alias_id) ownAliasByVault.set(v.id, v.my_alias_id);
    if (locked.has(v.id)) {
      if ((v.members ?? 1) > 1 || (isChatSpace(v) && !isSavedMessages(v) && (seen[v.id]?.at ?? 0) > 0)) {
        lockedEligibleIds.add(v.id);
      }
      continue;
    }
    if ((v.members ?? 1) > 1) sharedIds.add(v.id);
    // Telegram chats count unread messages arriving after the space was last visited (so a fresh archive import stays calm).
    else if (isChatSpace(v) && !isSavedMessages(v) && (seen[v.id]?.at ?? 0) > 0) telegramIds.add(v.id);
    // Personal Feed-Linked Spaces also count new feed posts after first visit unless Calm Mode is turned on.
    else if ((seen[v.id]?.at ?? 0) > 0) feedEligibleIds.add(v.id);
  }
  const counts = new Map<string, number>();
  const count = (vaultId: string, createdAt: number, authorId: string, isFeed: boolean) => {
    const tracked = sharedIds.has(vaultId) || telegramIds.has(vaultId) || (isFeed && feedEligibleIds.has(vaultId));
    if (!tracked) return;
    if (!isFeed && authorId === ownAliasByVault.get(vaultId)) return;
    if (createdAt > (seen[vaultId]?.at ?? 0)) counts.set(vaultId, (counts.get(vaultId) ?? 0) + 1);
  };
  if (sharedIds.size || telegramIds.size || feedEligibleIds.size) {
    for (const card of index.live) {
      if (card.type === 'tag' || card.archived || card.template) continue;
      const isFeed = !!card.feed;
      if (!isFeed && (!card.author || card.author.id === accountId)) continue;
      if (isFeed && isFeedCardSensitive(card.feed, vaultFeedById.get(card.vaultId))) continue;
      const authorId = card.author?.id ?? '';
      count(card.vaultId, card.createdAt, authorId, isFeed);
      for (const vaultId of sharedInto.get(card.id) ?? []) {
        if (vaultId === card.vaultId) continue;
        if (isFeed && isFeedCardSensitive(card.feed, vaultFeedById.get(vaultId))) continue;
        count(vaultId, card.createdAt, authorId, isFeed);
      }
    }
  }
  // Keep unread counts working for locked spaces using only non-content timestamps/authors.
  for (const vaultId of lockedEligibleIds) {
    const seenAt = seen[vaultId]?.at ?? 0;
    const ownAlias = ownAliasByVault.get(vaultId);
    for (const item of index.lockedActivity.get(vaultId) ?? []) {
      if (item.authorId && (item.authorId === accountId || item.authorId === ownAlias)) continue;
      if (item.at > seenAt) counts.set(vaultId, (counts.get(vaultId) ?? 0) + 1);
    }
  }
  // Any non-withheld space explicitly marked as unread shows at least 1 even while locked.
  for (const vaultId of eligibleIds) {
    if (seen[vaultId]?.unread && !counts.has(vaultId)) counts.set(vaultId, 1);
  }
  lastUnread = { args, counts };
  return counts;
}
