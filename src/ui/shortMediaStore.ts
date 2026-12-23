import { createContext, createElement, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { resolveShortMedia } from '../sync/http';
import type { ShortMediaResolveResponse } from '../sync/protocol';

const CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 200;
// Serialize auto-unlocks one at a time with gentle spacing so myppt.cc/lurl.cc don't rate-limit parallel IP bursts
// and so each queued link immediately inherits any working password discovered by the link before it.
const MAX_AUTO_CONCURRENCY = 1;
const AUTO_QUEUE_SPACING_MS = 280;

interface CacheEntry {
  res: ShortMediaResolveResponse;
  at: number;
}

const resultCache = new Map<string, CacheEntry>();
const inFlightAuto = new Map<string, Promise<ShortMediaResolveResponse>>();
const urlSeq = new Map<string, number>();
const cacheListeners = new Set<() => void>();
let cacheVersion = 0;
let cacheEpoch = 0;
let activeAutoCount = 0;
let lastAutoFinishedAt = 0;
const pendingSpacingTimers = new Set<{ timer: ReturnType<typeof setTimeout>; cancel: () => void }>();
const autoWaitQueue: Array<{ epoch: number; run: () => void; cancel: () => void }> = [];

function runAutoQueued<T>(epoch: number, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      if (epoch !== cacheEpoch) {
        reject(new Error('Account changed'));
        return;
      }
      activeAutoCount++;
      const waitMs =
        lastAutoFinishedAt > 0 ? Math.max(0, AUTO_QUEUE_SPACING_MS - (Date.now() - lastAutoFinishedAt)) : 0;
      const runNow = () => {
        if (epoch !== cacheEpoch) {
          // Do NOT decrement `activeAutoCount` — `resetShortMediaCache()` already reset it for the new epoch.
          reject(new Error('Account changed'));
          return;
        }
        fn()
          .then(resolve, reject)
          .finally(() => {
            if (epoch !== cacheEpoch) return;
            lastAutoFinishedAt = Date.now();
            activeAutoCount = Math.max(0, activeAutoCount - 1);
            while (autoWaitQueue.length > 0) {
              const next = autoWaitQueue.shift()!;
              if (next.epoch !== cacheEpoch) {
                next.cancel();
                continue;
              }
              next.run();
              break;
            }
          });
      };
      if (waitMs > 0) {
        const entry = {
          timer: setTimeout(() => {
            pendingSpacingTimers.delete(entry);
            runNow();
          }, waitMs),
          cancel: () => reject(new Error('Account changed')),
        };
        pendingSpacingTimers.add(entry);
      } else {
        runNow();
      }
    };
    if (activeAutoCount < MAX_AUTO_CONCURRENCY) start();
    else autoWaitQueue.push({ epoch, run: start, cancel: () => reject(new Error('Account changed')) });
  });
}

function emitCacheChange() {
  cacheVersion++;
  for (const fn of cacheListeners) fn();
}

function subscribeCache(fn: () => void): () => void {
  cacheListeners.add(fn);
  return () => cacheListeners.delete(fn);
}

export function getCachedShortMedia(canonicalUrl: string, now = Date.now()): ShortMediaResolveResponse | null {
  const hit = resultCache.get(canonicalUrl);
  if (!hit) return null;
  if (now - hit.at > CACHE_TTL_MS) {
    resultCache.delete(canonicalUrl);
    return null;
  }
  return hit.res;
}

export function setCachedShortMedia(
  canonicalUrl: string,
  res: ShortMediaResolveResponse,
  now = Date.now(),
  opts?: { allowDowngrade?: boolean },
): void {
  // Don't cache transient network failures so retry works immediately on next open.
  if (res.status === 'external_only' && res.reason === 'unreachable') return;
  // Never allow a slower/non-forced locked result to overwrite a fresh unlocked media result.
  const existing = getCachedShortMedia(canonicalUrl, now);
  if (!opts?.allowDowngrade && existing?.status === 'ok' && res.status === 'password_required') return;
  if (resultCache.has(canonicalUrl)) {
    resultCache.delete(canonicalUrl);
  } else if (resultCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest !== undefined) resultCache.delete(oldest);
  }
  resultCache.set(canonicalUrl, { res, at: now });
  emitCacheChange();
}

export function useCachedShortMedia(canonicalUrl: string | null): ShortMediaResolveResponse | null {
  useSyncExternalStore(
    subscribeCache,
    () => cacheVersion,
    () => cacheVersion,
  );
  return canonicalUrl ? getCachedShortMedia(canonicalUrl) : null;
}

export function resetShortMediaCache(): void {
  cacheEpoch++;
  activeAutoCount = 0;
  lastAutoFinishedAt = 0;
  resultCache.clear();
  inFlightAuto.clear();
  urlSeq.clear();
  for (const entry of pendingSpacingTimers) {
    clearTimeout(entry.timer);
    entry.cancel();
  }
  pendingSpacingTimers.clear();
  while (autoWaitQueue.length > 0) {
    const item = autoWaitQueue.shift();
    item?.cancel();
  }
  emitCacheChange();
}

function nextUrlSeq(url: string): number {
  const next = (urlSeq.get(url) ?? 0) + 1;
  if (urlSeq.has(url)) urlSeq.delete(url);
  else if (urlSeq.size >= MAX_CACHE_ENTRIES * 2) {
    const oldest = urlSeq.keys().next().value;
    if (oldest !== undefined) urlSeq.delete(oldest);
  }
  urlSeq.set(url, next);
  return next;
}

/**
 * Resolves a `lurl.cc` / `myppt.cc` link through `/api/feeds/resolve-short-media`, deduplicating concurrent
 * auto-load requests for the same URL and caching successful/expired/locked results in memory.
 * Uses `cacheEpoch` + per-URL monotonic `urlSeq` so stale in-flight responses from a previous account or
 * slower auto-load can never overwrite a newer manual unlock or forced retry.
 */
export async function resolveShortMediaWithCache(opts: {
  url: string;
  password?: string;
  candidatePasswords?: readonly string[];
  getCandidatePasswords?: () => readonly string[];
  force?: boolean;
  /** Serialize explicit-password broadcast unlocks through the paced queue to avoid concurrent host bursts. */
  queued?: boolean;
}): Promise<ShortMediaResolveResponse> {
  const { url, password, candidatePasswords, getCandidatePasswords, force, queued } = opts;
  const epoch = cacheEpoch;
  const pickCandidates = (): string[] | undefined => {
    const raw = getCandidatePasswords ? getCandidatePasswords() : candidatePasswords;
    return raw && raw.length ? [...raw] : undefined;
  };
  if (!password && !force) {
    const cached = getCachedShortMedia(url);
    if (cached) return cached;
    const inflight = inFlightAuto.get(url);
    if (inflight) return inflight;
    const seq = nextUrlSeq(url);
    const p = runAutoQueued(epoch, () => {
      const liveCands = pickCandidates();
      return resolveShortMedia({ url, ...(liveCands ? { candidatePasswords: liveCands } : {}) });
    })
      .then((res) => {
        if (epoch === cacheEpoch && urlSeq.get(url) === seq) setCachedShortMedia(url, res);
        return res;
      })
      .finally(() => {
        if (inFlightAuto.get(url) === p) inFlightAuto.delete(url);
      });
    inFlightAuto.set(url, p);
    return p;
  }
  inFlightAuto.delete(url);
  const seq = nextUrlSeq(url);
  const runRequest = () => {
    const liveCands = pickCandidates();
    return resolveShortMedia({
      url,
      ...(password ? { password } : liveCands ? { candidatePasswords: liveCands } : {}),
    });
  };
  const res = queued ? await runAutoQueued(epoch, runRequest) : await runRequest();
  if (epoch === cacheEpoch) {
    const isLatest = urlSeq.get(url) === seq;
    const existing = getCachedShortMedia(url);
    if (isLatest || (res.status === 'ok' && (!existing || existing.status === 'password_required'))) {
      setCachedShortMedia(url, res, Date.now(), { allowDowngrade: Boolean(force) && isLatest });
    }
  }
  return res;
}

export type ShortMediaMemberStatus = 'idle' | 'loading' | 'ok' | 'password_required' | 'unreachable' | 'external_only';

interface GroupMember {
  id: string;
  url: string;
  status: ShortMediaMemberStatus;
  applyPassword: (pwd: string) => void;
}

export interface ShortMediaGroupApi {
  /** Number of unique links in the same entry currently waiting for a password. */
  lockedCount: number;
  /** Registers or updates a card instance's live status in this entry's shared group. */
  reportMember: (id: string, url: string, status: ShortMediaMemberStatus, applyPassword: (pwd: string) => void) => void;
  unregisterMember: (id: string) => void;
  /**
   * Propagates a password to all other locked links in this entry.
   * Only persists into `getSharedPasswords()` when `verified` is true (i.e. after `status === 'ok'`),
   * preventing failed typos from poisoning retries or newly mounted sibling cards.
   */
  broadcastPassword: (password: string, sourceUrl?: string, opts?: { verified?: boolean }) => void;
  /** Returns verified passwords already discovered for this entry so newly mounted/finished locked siblings can try them. */
  getSharedPasswords: () => readonly string[];
}

const ShortMediaGroupContext = createContext<ShortMediaGroupApi | null>(null);

export function useShortMediaGroup(): ShortMediaGroupApi | null {
  return useContext(ShortMediaGroupContext);
}

function ShortMediaGroupInner({ children }: { children: ReactNode }) {
  const membersRef = useRef<Map<string, GroupMember>>(new Map());
  const verifiedPasswordsRef = useRef<string[]>([]);
  const [lockedCount, setLockedCount] = useState(0);

  const recomputeLocked = useCallback(() => {
    const lockedUrls = new Set<string>();
    for (const m of membersRef.current.values()) {
      if (m.status === 'password_required') lockedUrls.add(m.url);
    }
    const n = lockedUrls.size;
    setLockedCount((prev) => (prev === n ? prev : n));
  }, []);

  const reportMember = useCallback(
    (id: string, url: string, status: ShortMediaMemberStatus, applyPassword: (pwd: string) => void) => {
      membersRef.current.set(id, { id, url, status, applyPassword });
      recomputeLocked();
    },
    [recomputeLocked],
  );

  const unregisterMember = useCallback(
    (id: string) => {
      if (membersRef.current.delete(id)) recomputeLocked();
    },
    [recomputeLocked],
  );

  const broadcastPassword = useCallback(
    (password: string, sourceUrl?: string, opts?: { verified?: boolean }) => {
      const clean = password.trim();
      if (!clean) return;
      if (opts?.verified) {
        verifiedPasswordsRef.current = [
          clean,
          ...verifiedPasswordsRef.current.filter((p) => p !== clean).slice(0, 4),
        ];
      }
      const firedUrls = new Set<string>();
      for (const member of membersRef.current.values()) {
        if (sourceUrl && member.url === sourceUrl) continue;
        if (firedUrls.has(member.url)) continue;
        if (
          member.status === 'password_required' ||
          member.status === 'idle' ||
          member.status === 'unreachable'
        ) {
          firedUrls.add(member.url);
          member.applyPassword(clean);
        }
      }
    },
    [],
  );

  const getSharedPasswords = useCallback(() => verifiedPasswordsRef.current, []);

  const api = useMemo<ShortMediaGroupApi>(
    () => ({
      lockedCount,
      reportMember,
      unregisterMember,
      broadcastPassword,
      getSharedPasswords,
    }),
    [lockedCount, reportMember, unregisterMember, broadcastPassword, getSharedPasswords],
  );

  return createElement(ShortMediaGroupContext.Provider, { value: api }, children);
}

/**
 * Coordinates all `lurl.cc` / `myppt.cc` links belonging to the same opened entry (`card.id`):
 * - Keyed on `entryId` so switching entries synchronously starts with a fresh group state before child effects run.
 * - Filling or unlocking with a password on one link automatically tries that same password on every
 *   other locked link in the same entry.
 * - Exposes `lockedCount` (unique locked URLs) so cards can clearly indicate "Unlock all (N)".
 */
export function ShortMediaGroupProvider({ entryId, children }: { entryId: string; children: ReactNode }) {
  return createElement(ShortMediaGroupInner, { key: entryId, children });
}
