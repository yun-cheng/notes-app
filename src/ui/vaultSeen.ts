import { useSyncExternalStore } from 'react';
import type { CardIndex } from '../domain/cardIndex';
import { feedMuteReason, isChatSpace, isFeedCardSensitive, isSavedMessages } from '../domain/chatSettings';
import { plainText } from '../domain/content';
import type { NoteCard, TodoCard, Vault } from '../domain/types';
import type { Drafts } from '../state/drafts';

/**
 * Per-space read state (`at` timestamp + optional manual `unread` flag), kept locally in `localStorage` and synced
 * privately across the user's own devices via `Drafts` (`kind: 'seen'`, never shared with other members).
 */

export interface SeenEntry {
  /** When the newest entry seen was written. */
  at: number;
  /**
   * When the newest feed post seen reached the space (`importedAt`). Apart from `at`, as posts don't arrive in the
   * order they were published: one from this morning fetched after a visit at noon is new, though older than what was
   * seen then. An app that doesn't send it (the native apps, for now) has the server fill it in.
   */
  feedAt?: number;
  unread?: true;
}

export type SeenMap = Record<string, SeenEntry>;

const keyFor = (accountId: string) => `notes-app:vault-seen:${accountId}`;
const cache = new Map<string, SeenMap>();
const listeners = new Set<() => void>();
const boundDrafts = new Map<string, Drafts>();

const seenEntry = (at: number, feedAt: number, unread: boolean): SeenEntry => ({
  at,
  ...(feedAt > 0 ? { feedAt } : {}),
  ...(unread ? { unread: true as const } : {}),
});

function parseEntry(raw: unknown): SeenEntry | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { at: raw };
  if (raw && typeof raw === 'object') {
    const r = raw as { at?: unknown; feedAt?: unknown; unread?: unknown };
    const at = typeof r.at === 'number' && Number.isFinite(r.at) && r.at >= 0 ? r.at : 0;
    const feedAt = typeof r.feedAt === 'number' && Number.isFinite(r.feedAt) && r.feedAt > 0 ? r.feedAt : 0;
    return seenEntry(at, feedAt, r.unread === true);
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

/** How far `accountId` has read `vaultId`: its entries (`at`) and its feed posts (`feedAt`). */
export function getSeenEntry(accountId: string, vaultId: string): SeenEntry | undefined {
  return load(accountId)[vaultId];
}

/** Whether `vaultId` was explicitly marked as unread by the user. */
export function isVaultManuallyUnread(accountId: string, vaultId: string): boolean {
  return !!load(accountId)[vaultId]?.unread;
}

/**
 * Records that this account has seen entries in `vaultId` up to `at` (ms), and feed posts that had arrived by `feedAt`,
 * and clears any manual unread flag.
 */
export function markVaultSeen(accountId: string, vaultId: string, at: number, feedAt = 0): void {
  const current = load(accountId);
  const prev = current[vaultId];
  const nextAt = Math.max(prev?.at ?? 0, at);
  const nextFeedAt = Math.max(prev?.feedAt ?? 0, feedAt);
  if (prev && prev.at === nextAt && (prev.feedAt ?? 0) === nextFeedAt && !prev.unread) return;
  const entry = seenEntry(nextAt, nextFeedAt, false);
  persist(accountId, { ...current, [vaultId]: entry });
  boundDrafts.get(accountId)?.set('seen', vaultId, entry);
}

/** When a space already open was clicked again (its id, and the time by this device's clock). */
let lastRevisit = { vaultId: '', at: 0 };

/** A click on the space that's open, which is a visit too. */
export function noteRevisit(vaultId: string): void {
  lastRevisit = { vaultId, at: Date.now() };
}

export const revisitedAt = (vaultId: string): number => (lastRevisit.vaultId === vaultId ? lastRevisit.at : 0);

/** Marks `vaultId` as unread manually (and syncs to the user's other devices). */
export function markVaultUnread(accountId: string, vaultId: string): void {
  const current = load(accountId);
  const prev = current[vaultId];
  if (prev?.unread) return;
  const entry = seenEntry(prev?.at ?? 0, prev?.feedAt ?? 0, true);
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
  const localFeedAt = local?.feedAt ?? 0;
  const feedAt = Math.max(localFeedAt, remote.feedAt ?? 0);
  // Never regress a read watermark unless remote explicitly toggled manual unread.
  if (local && remote.at < local.at && feedAt === localFeedAt && !remote.unread) return null;
  const merged = seenEntry(Math.max(local?.at ?? 0, remote.at), feedAt, !!remote.unread);
  if (local && local.at === merged.at && localFeedAt === feedAt && !!local.unread === !!merged.unread) return null;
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

/** Whether an entry came after what `seen` covers: a feed post by when it reached the space, the rest by when they were written. */
export function isNewSince(card: NoteCard | TodoCard, seen: SeenEntry | undefined): boolean {
  const importedAt = card.feed?.importedAt;
  return importedAt ? importedAt > (seen?.feedAt ?? 0) : card.createdAt > (seen?.at ?? 0);
}

type Newest = { at: number; feedAt: number };
let lastNewest: { index: CardIndex; sharedInto: ReadonlyMap<string, readonly string[]>; vaultId: string; encrypted: boolean; newest: Newest } | null = null;

/** What seeing everything `vaultId` holds now marks as seen. While locked, an encrypted space knows only when its entries changed. */
export function newestIn(index: CardIndex, sharedInto: ReadonlyMap<string, readonly string[]>, vaultId: string, encrypted = false): Newest {
  const last = lastNewest;
  if (last && last.index === index && last.sharedInto === sharedInto && last.vaultId === vaultId && last.encrypted === encrypted) return last.newest;
  let at = 0;
  let feedAt = 0;
  for (const card of index.live) {
    if (card.type === 'tag' || (card.vaultId !== vaultId && !sharedInto.get(card.id)?.includes(vaultId))) continue;
    at = Math.max(at, card.createdAt, encrypted ? card.updatedAt : 0);
    feedAt = Math.max(feedAt, card.feed?.importedAt ?? 0);
  }
  lastNewest = { index, sharedInto, vaultId, encrypted, newest: { at, feedAt } };
  return lastNewest.newest;
}

type Unread = {
  index: CardIndex;
  sharedInto: ReadonlyMap<string, readonly string[]>;
  vaults: readonly Vault[];
  locked: ReadonlySet<string>;
  accountId: string;
  seen: Readonly<SeenMap>;
  /** Feed posts already read, which aren't new however they were opened (All feeds, a search, another device). */
  readFeedIds?: ReadonlySet<string>;
};
let lastUnread: { args: Unread; counts: Map<string, number> } | null = null;

/**
 * How many entries other members wrote in each shared or Telegram chat space this device can read, after it last saw
 * that space, and how many feed posts reached each Feed Space since it was last opened, plus any space manually marked
 * as unread (showing at least 1). Spaces with none are left out.
 */
export function unreadBySpace(args: Unread): Map<string, number> {
  const last = lastUnread?.args;
  if (last && (Object.keys(args) as (keyof Unread)[]).every((k) => last[k] === args[k])) return lastUnread!.counts;
  const { index, sharedInto, vaults, locked, accountId, seen, readFeedIds } = args;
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
  const count = (vaultId: string, card: NoteCard | TodoCard) => {
    const isFeed = !!card.feed;
    const tracked = sharedIds.has(vaultId) || telegramIds.has(vaultId) || (isFeed && feedEligibleIds.has(vaultId));
    if (!tracked) return;
    if (!isFeed && (card.author?.id ?? '') === ownAliasByVault.get(vaultId)) return;
    if (!isNewSince(card, seen[vaultId])) return;
    if (isFeed) {
      const settings = vaultFeedById.get(vaultId);
      // A muted post isn't shown in the feed, so a count holding it could never be reached.
      const muted = !!(settings?.mutedAuthors?.length || settings?.mutedKeywords?.length) && feedMuteReason(card.feed, `${card.title} ${plainText(card.content)}`, settings);
      if (muted) return;
    }
    counts.set(vaultId, (counts.get(vaultId) ?? 0) + 1);
  };
  if (sharedIds.size || telegramIds.size || feedEligibleIds.size) {
    for (const card of index.live) {
      if (card.type === 'tag' || card.archived || card.template) continue;
      const isFeed = !!card.feed;
      if (!isFeed && (!card.author || card.author.id === accountId)) continue;
      if (isFeed && (readFeedIds?.has(card.id) || isFeedCardSensitive(card.feed, vaultFeedById.get(card.vaultId)))) continue;
      count(card.vaultId, card);
      for (const vaultId of sharedInto.get(card.id) ?? []) {
        if (vaultId === card.vaultId) continue;
        if (isFeed && isFeedCardSensitive(card.feed, vaultFeedById.get(vaultId))) continue;
        count(vaultId, card);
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
