import { createContext, createElement, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { resolveShortMedia } from '../sync/http';
import type { ShortMediaResolveResponse } from '../sync/protocol';

const CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 200;

interface CacheEntry {
  res: ShortMediaResolveResponse;
  at: number;
}

const resultCache = new Map<string, CacheEntry>();
const inFlightAuto = new Map<string, Promise<ShortMediaResolveResponse>>();
const cacheListeners = new Set<() => void>();
let cacheVersion = 0;
let cacheEpoch = 0;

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

export function setCachedShortMedia(canonicalUrl: string, res: ShortMediaResolveResponse, now = Date.now()): void {
  // Don't cache transient network failures so retry works immediately on next open.
  if (res.status === 'external_only' && res.reason === 'unreachable') return;
  if (resultCache.size >= MAX_CACHE_ENTRIES && !resultCache.has(canonicalUrl)) {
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
  resultCache.clear();
  inFlightAuto.clear();
  emitCacheChange();
}

/**
 * Resolves a `lurl.cc` / `myppt.cc` link through `/api/feeds/resolve-short-media`, deduplicating concurrent
 * auto-load requests for the same URL and caching successful/expired/locked results in memory.
 * Uses `cacheEpoch` so in-flight responses from a previous account never repopulate the cache after sign-out/switch.
 */
export async function resolveShortMediaWithCache(opts: {
  url: string;
  password?: string;
  candidatePasswords?: readonly string[];
  force?: boolean;
}): Promise<ShortMediaResolveResponse> {
  const { url, password, candidatePasswords, force } = opts;
  const epoch = cacheEpoch;
  const mutableCands = candidatePasswords ? [...candidatePasswords] : undefined;
  if (!password && !force) {
    const cached = getCachedShortMedia(url);
    if (cached) return cached;
    const inflight = inFlightAuto.get(url);
    if (inflight) return inflight;
    const p = resolveShortMedia({ url, ...(mutableCands ? { candidatePasswords: mutableCands } : {}) })
      .then((res) => {
        if (epoch === cacheEpoch) setCachedShortMedia(url, res);
        return res;
      })
      .finally(() => {
        if (inFlightAuto.get(url) === p) inFlightAuto.delete(url);
      });
    inFlightAuto.set(url, p);
    return p;
  }
  const res = await resolveShortMedia({
    url,
    ...(password ? { password } : mutableCands ? { candidatePasswords: mutableCands } : {}),
  });
  if (epoch === cacheEpoch) setCachedShortMedia(url, res);
  return res;
}

export type ShortMediaMemberStatus = 'idle' | 'loading' | 'ok' | 'password_required' | 'external_only';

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
        if (member.status === 'password_required' || member.status === 'idle') {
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
