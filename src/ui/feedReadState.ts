import { useSyncExternalStore } from 'react';
import type { FeedReadChange, FeedReadsResponse } from '../sync/protocol';

const LEGACY_STORAGE_KEY = 'notes.feed.readIds.v1';
const LEGACY_TIMES_STORAGE_KEY = 'notes.feed.readTimes.v1';
const SCOPED_STORAGE_PREFIX = 'notes.feed.readIds.v2:';
const SCOPED_TIMES_PREFIX = 'notes.feed.readTimes.v2:';
/** Read or marked unread here and not yet sent (`cardId -> { at, read }`). */
const PENDING_PREFIX = 'notes.feed.readPending.v1:';
/** The `at` of the server's last answer; missing until this device first syncs its read status. */
const CURSOR_PREFIX = 'notes.feed.readCursor.v1:';
/** How long after the last change it's sent. */
const SEND_AFTER_MS = 1000;
/** Asked for again from a little before the last answer, in case two of the server's clocks disagree. */
const OVERLAP_MS = 60_000;
const SEND_BATCH = 500;
/** How far back a device's first send goes: a feed shows little that's older, and each post sent is a write. */
const FIRST_SEND_MS = 30 * 86_400_000;
/** The server's time for what was read here differs a little by the request's time on its way. */
const SAME_TIME_MS = 2000;
const MAX_READ_IDS = 2000;
const RE_READ_BUMP_MIN_MS = 1000;

interface ReadStateSnapshot {
  ids: ReadonlySet<string>;
  times: ReadonlyMap<string, number>;
}

let activeAccountId: string | null = null;
let cache: ReadStateSnapshot | null = null;
const listeners = new Set<() => void>();
let storageListenerBound = false;

function storageKeysFor(accountId: string | null): { idsKey: string; timesKey: string } {
  if (!accountId) return { idsKey: LEGACY_STORAGE_KEY, timesKey: LEGACY_TIMES_STORAGE_KEY };
  return {
    idsKey: `${SCOPED_STORAGE_PREFIX}${accountId}`,
    timesKey: `${SCOPED_TIMES_PREFIX}${accountId}`,
  };
}

function notifyListeners() {
  for (const fn of listeners) fn();
}

/** Switches the active account scope for feed read history so separate accounts never share read IDs. */
export function setFeedReadStateAccount(accountId: string | null): void {
  const next = accountId || null;
  if (activeAccountId === next) return;
  activeAccountId = next;
  cache = null;
  notifyListeners();
}

/** Clears persisted and cached feed read state for an account on sign-out or account deletion. */
export function clearFeedReadState(accountId?: string | null): void {
  const target = accountId === undefined ? activeAccountId : accountId || null;
  const { idsKey, timesKey } = storageKeysFor(target);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(idsKey);
      localStorage.removeItem(timesKey);
      if (target) {
        localStorage.removeItem(`${PENDING_PREFIX}${target}`);
        localStorage.removeItem(`${CURSOR_PREFIX}${target}`);
      }
      if (!target) {
        localStorage.removeItem(LEGACY_STORAGE_KEY);
        localStorage.removeItem(LEGACY_TIMES_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage removal errors.
  }
  if (target === activeAccountId) {
    cache = null;
    notifyListeners();
  }
}

function ensureStorageListener() {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (e) => {
    const { idsKey, timesKey } = storageKeysFor(activeAccountId);
    if (e.key === idsKey || e.key === timesKey || e.key === null) {
      cache = null;
      notifyListeners();
    }
  });
}

function loadFromStorage(): ReadStateSnapshot {
  ensureStorageListener();
  if (cache) return cache;
  const ids = new Set<string>();
  const times = new Map<string, number>();
  try {
    if (typeof localStorage !== 'undefined') {
      const { idsKey, timesKey } = storageKeysFor(activeAccountId);
      let rawTimes = localStorage.getItem(timesKey);
      let raw = localStorage.getItem(idsKey);
      // One-time migration from legacy unscoped keys into the first signed-in account, then delete legacy keys
      // so subsequent accounts on the same browser never inherit them.
      if (activeAccountId && raw === null && rawTimes === null) {
        const legacyIds = localStorage.getItem(LEGACY_STORAGE_KEY);
        const legacyTimes = localStorage.getItem(LEGACY_TIMES_STORAGE_KEY);
        if (legacyIds !== null || legacyTimes !== null) {
          raw = legacyIds;
          rawTimes = legacyTimes;
          if (legacyIds !== null) localStorage.setItem(idsKey, legacyIds);
          if (legacyTimes !== null) localStorage.setItem(timesKey, legacyTimes);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
          localStorage.removeItem(LEGACY_TIMES_STORAGE_KEY);
        }
      }
      const parsedTimes: Record<string, number> = {};
      if (rawTimes) {
        const obj = JSON.parse(rawTimes);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj)) {
            if (typeof k === 'string' && k.length > 0 && typeof v === 'number' && Number.isFinite(v) && v > 0) {
              parsedTimes[k] = v;
            }
          }
        }
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const clean = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(-MAX_READ_IDS);
          // Preserve insertion order for legacy entries that lack an explicit timestamp.
          clean.forEach((id, idx) => {
            ids.add(id);
            times.set(id, parsedTimes[id] ?? idx + 1);
          });
        }
      } else {
        const entries = Object.entries(parsedTimes)
          .sort((a, b) => a[1] - b[1])
          .slice(-MAX_READ_IDS);
        for (const [id, ts] of entries) {
          ids.add(id);
          times.set(id, ts);
        }
      }
    }
  } catch {
    // Ignore storage quota / parse errors.
  }
  cache = { ids, times };
  return cache;
}

function persist(nextIds: Set<string>, nextTimes: Map<string, number>) {
  // Trim oldest entries by read order when exceeding MAX_READ_IDS.
  if (nextIds.size > MAX_READ_IDS) {
    const ordered = [...nextIds].sort((a, b) => (nextTimes.get(a) ?? 0) - (nextTimes.get(b) ?? 0));
    const dropCount = ordered.length - MAX_READ_IDS;
    for (let i = 0; i < dropCount; i++) {
      nextIds.delete(ordered[i]);
      nextTimes.delete(ordered[i]);
    }
  }
  cache = { ids: nextIds, times: nextTimes };
  try {
    if (typeof localStorage !== 'undefined') {
      const { idsKey, timesKey } = storageKeysFor(activeAccountId);
      const idList = [...nextIds].slice(-MAX_READ_IDS);
      localStorage.setItem(idsKey, JSON.stringify(idList));
      const timesObj: Record<string, number> = {};
      for (const id of idList) {
        const ts = nextTimes.get(id);
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) timesObj[id] = ts;
      }
      localStorage.setItem(timesKey, JSON.stringify(timesObj));
    }
  } catch {
    // Ignore storage quota errors.
  }
  notifyListeners();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Marks a feed card as read by the current user and records its read timestamp (persisted locally,
 * bounded to 2,000 recent IDs). Re-opening an already-read post updates its read timestamp so
 * "Read time" sort reflects most-recently-read order without thrashing within the same second.
 */
export function markFeedCardRead(cardId: string, readAt?: number): void {
  if (!cardId) return;
  const current = loadFromStorage();
  const prevTs = current.times.get(cardId);
  const now = Date.now();
  let ts: number;
  if (typeof readAt === 'number' && Number.isFinite(readAt)) {
    ts = Math.max(1, Math.floor(readAt));
  } else {
    let maxRecent = 0;
    for (const v of current.times.values()) {
      if (v > maxRecent && v <= now + 10_000) maxRecent = v;
    }
    ts = Math.max(now, maxRecent + 1);
  }
  let latestId: string | null = null;
  let latestTs = 0;
  for (const [id, v] of current.times.entries()) {
    if (v >= latestTs) {
      latestTs = v;
      latestId = id;
    }
  }
  // Only debounce duplicate re-renders of the ALREADY most-recently-read card (e.g. StrictMode double-effect),
  // never suppressing legitimate rapid A -> B -> A re-read ordering within 1 second.
  if (current.ids.has(cardId) && latestId === cardId && prevTs !== undefined && Math.abs(ts - prevTs) < RE_READ_BUMP_MIN_MS) {
    return;
  }
  const nextIds = new Set(current.ids);
  // Delete and re-add so Set iteration order also reflects most-recent read order.
  nextIds.delete(cardId);
  nextIds.add(cardId);
  const nextTimes = new Map(current.times);
  nextTimes.set(cardId, ts);
  persist(nextIds, nextTimes);
  queueSend(cardId, ts, true);
}

/** Marks a feed card as unread so it stands out again in the feed list. */
export function markFeedCardUnread(cardId: string): void {
  if (!cardId) return;
  const current = loadFromStorage();
  if (!current.ids.has(cardId)) return;
  const nextIds = new Set(current.ids);
  nextIds.delete(cardId);
  const nextTimes = new Map(current.times);
  const readAt = nextTimes.get(cardId) ?? 0;
  nextTimes.delete(cardId);
  persist(nextIds, nextTimes);
  // After the reading it takes back, even if that was stamped a moment ahead.
  queueSend(cardId, Math.max(Date.now(), readAt + 1), false);
}

/** The server's side of it (`src/sync/http.ts`), here to be stood in for in tests. */
export interface FeedReadApi {
  fetch(since: number): Promise<FeedReadsResponse>;
  send(reads: FeedReadChange[]): Promise<void>;
}

type Pending = Record<string, { at: number; read: boolean }>;

/** Posts read, and marked unread again, on another device. */
export interface RemoteReads {
  read: string[];
  unread: string[];
}

let binding: { accountId: string; api: FeedReadApi } | null = null;
let sendTimer: ReturnType<typeof setTimeout> | null = null;
let syncing: Promise<void> | null = null;
let syncAgain = false;
const remoteListeners = new Set<(change: RemoteReads) => void>();

function readPending(accountId: string): Pending {
  try {
    const raw = JSON.parse(localStorage.getItem(`${PENDING_PREFIX}${accountId}`) ?? '{}') as Record<string, Partial<Pending[string]> | null> | null;
    // One entry the server refuses would keep the rest from ever being sent.
    return Object.fromEntries(Object.entries(raw ?? {}).filter(([id, p]) => id && Number.isFinite(p?.at) && typeof p?.read === 'boolean')) as Pending;
  } catch {
    return {};
  }
}

function writePending(accountId: string, pending: Pending) {
  try {
    if (Object.keys(pending).length) localStorage.setItem(`${PENDING_PREFIX}${accountId}`, JSON.stringify(pending));
    else localStorage.removeItem(`${PENDING_PREFIX}${accountId}`);
  } catch {
    // Storage full or refused: the post stays read here, and only here.
  }
}

function readCursor(accountId: string): number | null {
  try {
    const raw = localStorage.getItem(`${CURSOR_PREFIX}${accountId}`);
    const at = raw === null ? NaN : Number(raw);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

function queueSend(cardId: string, at: number, read: boolean) {
  if (!activeAccountId || activeAccountId === 'local') return;
  const pending = readPending(activeAccountId);
  pending[cardId] = { at, read };
  writePending(activeAccountId, pending);
  if (binding?.accountId !== activeAccountId) return;
  if (sendTimer) clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    sendTimer = null;
    void syncFeedReads().catch(() => undefined);
  }, SEND_AFTER_MS);
}

/**
 * Keeps which posts are read the same across the account's devices while its notes are open: sent a moment after each
 * change, and fetched by `syncFeedReads`. Returns what stops it.
 */
export function bindFeedReadSync(accountId: string, api: FeedReadApi): () => void {
  const mine = { accountId, api };
  binding = mine;
  return () => {
    if (binding !== mine) return;
    binding = null;
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = null;
  };
}

/** Sends what's waiting, then takes in what other devices read. Asked while it runs, it runs once more after. */
export function syncFeedReads(): Promise<void> {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  syncing = (async () => {
    let failed: unknown;
    do {
      syncAgain = false;
      failed = undefined;
      // One that fails doesn't take with it what was asked meanwhile, maybe for another account.
      await syncOnce().catch((err: unknown) => (failed = err ?? new Error('Could not sync read posts')));
    } while (syncAgain);
    if (failed) throw failed;
  })().finally(() => (syncing = null));
  return syncing;
}

async function syncOnce(): Promise<void> {
  const bound = binding;
  if (!bound || bound.accountId === 'local') return;
  const { accountId, api } = bound;
  // The account can change, or its notes close, while a request is on its way.
  const current = () => binding === bound && activeAccountId === accountId;
  if (!current()) return;

  const cursor = readCursor(accountId);
  if (cursor === null) {
    // First sync on this device: what was read here before read status was synced goes up too.
    const { times } = loadFromStorage();
    const pending = readPending(accountId);
    for (const [cardId, at] of times) if (at > Date.now() - FIRST_SEND_MS) pending[cardId] ??= { at, read: true };
    writePending(accountId, pending);
  }

  const waiting = Object.entries(readPending(accountId));
  for (let i = 0; i < waiting.length; i += SEND_BATCH) {
    const batch = waiting.slice(i, i + SEND_BATCH);
    await api.send(batch.map(([cardId, { at, read }]) => ({ cardId, at: Math.max(1, Math.floor(at)), read })));
    if (!current()) return;
    const left = readPending(accountId);
    // Changed again while it was sending: that one is still to send.
    for (const [cardId, { at, read }] of batch) if (left[cardId]?.at === at && left[cardId].read === read) delete left[cardId];
    writePending(accountId, left);
  }

  const answer = await api.fetch(cursor ? Math.max(0, cursor - OVERLAP_MS) : 0);
  if (!current()) return;
  const change = applyRemote(accountId, answer.reads);
  if (change.read.length || change.unread.length) for (const fn of remoteListeners) fn(change);
  try {
    localStorage.setItem(`${CURSOR_PREFIX}${accountId}`, String(Math.max(cursor ?? 0, answer.at)));
  } catch {
    // Asked for from the start again next time.
  }
}

/**
 * Takes in what the server has, which has already settled on the latest action on each post, unless one done here since
 * is still to be sent. Times here aren't weighed against its own: with a clock that's off, this device would turn down
 * what was done on another after it. Says which posts became read or unread.
 */
function applyRemote(accountId: string, reads: readonly FeedReadChange[]): RemoteReads {
  const { times } = loadFromStorage();
  const pending = readPending(accountId);
  const nextTimes = new Map(times);
  const change: RemoteReads = { read: [], unread: [] };
  let moved = false;
  for (const { cardId, at, read } of reads) {
    if (pending[cardId]) continue;
    const here = nextTimes.get(cardId);
    if (read ? here !== undefined && Math.abs(here - at) < SAME_TIME_MS : here === undefined) continue;
    if (read) nextTimes.set(cardId, at);
    else nextTimes.delete(cardId);
    moved = true;
    if (!read) change.unread.push(cardId);
    else if (here === undefined) change.read.push(cardId);
  }
  if (!moved) return change;
  // `persist` keeps the last in order, so what was read on another device goes in at its time, not at the end.
  const ordered = [...nextTimes].sort((a, b) => a[1] - b[1]);
  persist(new Set(ordered.map(([id]) => id)), new Map(ordered));
  return change;
}

/** Called when posts were read, or marked unread, on another device. */
export function subscribeRemoteFeedReads(listener: (change: RemoteReads) => void): () => void {
  remoteListeners.add(listener);
  return () => void remoteListeners.delete(listener);
}

export function isFeedCardRead(cardId: string): boolean {
  return loadFromStorage().ids.has(cardId);
}

export function getFeedCardReadAt(cardId: string): number | undefined {
  return loadFromStorage().times.get(cardId);
}

/** Returns an immutable snapshot of currently read feed card IDs (for deferred hiding on page refresh). */
export function getReadFeedIdsSnapshot(): ReadonlySet<string> {
  return new Set(loadFromStorage().ids);
}

/** Returns an immutable snapshot of cardId -> readAt timestamps (ms). */
export function getReadFeedTimesSnapshot(): ReadonlyMap<string, number> {
  return new Map(loadFromStorage().times);
}

/** Reactive set of feed card IDs the user has already read. */
export function useReadFeedIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => loadFromStorage().ids, () => loadFromStorage().ids);
}

/** Reactive map of cardId -> readAt timestamp (ms) for ordering read posts by read time. */
export function useReadFeedTimes(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribe, () => loadFromStorage().times, () => loadFromStorage().times);
}

/** Reactive boolean for a single card's read state. */
export function useIsFeedCardRead(cardId: string, enabled: boolean): boolean {
  const ids = useSyncExternalStore(subscribe, () => loadFromStorage().ids, () => loadFromStorage().ids);
  return enabled && ids.has(cardId);
}

/** Test-only helper to clear the in-memory snapshot cache and account scope between unit tests. */
export function resetReadFeedCacheForTest(): void {
  activeAccountId = null;
  cache = null;
  binding = null;
  if (sendTimer) clearTimeout(sendTimer);
  sendTimer = null;
}
