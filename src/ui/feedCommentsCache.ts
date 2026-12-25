import { BEFORE_LOCK_EVENT } from '../domain/locks';
import type { Vault } from '../domain/types';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { PttCommentsResponse, PttCommentsSummaryResponse } from '../sync/http';

/**
 * Per-account, bounded LRU in-memory cache for Feed post comments (PTT) and AI comment summaries (PTT & Dcard).
 *
 * - Eliminates repeated loading skeletons and redundant `GET /api/feeds/ptt/comments` requests when switching
 *   away from a Feed Space and returning to its remembered open post.
 * - Privacy & multi-account: strictly keyed by `accountId` (never `'local'`), never caches encrypted,
 *   PIN-locked, hidden, or withheld spaces, and wipes completely on sign-out/account delete and `BEFORE_LOCK_EVENT`.
 */

export const PTT_COMMENTS_FRESH_MS = 3 * 60_000;
const MAX_ENTRIES_PER_ACCOUNT = 60;

export interface CachedPttCommentsEntry {
  vaultId: string;
  data: PttCommentsResponse;
  fetchedAt: number;
}

export interface CachedCommentSummaryEntry {
  vaultId: string;
  lang: string;
  summary: PttCommentsSummaryResponse;
  cachedAt: number;
}

const pttCommentsByAccount = new Map<string, Map<string, CachedPttCommentsEntry>>();
const commentSummaryByAccount = new Map<string, Map<string, CachedCommentSummaryEntry>>();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    pttCommentsByAccount.clear();
    commentSummaryByAccount.clear();
  });
}

export function isVaultFeedCommentsCacheEligible(vault: Vault | undefined): boolean {
  return (
    !!vault &&
    !vault.encryption &&
    vault.lock !== 'pin' &&
    !vault.pin &&
    !vault.hidden &&
    !vault.members_need_pin &&
    !vault.withheld
  );
}

export function isVaultFeedCommentSummaryCacheEligible(vault: Vault | undefined): boolean {
  return isVaultFeedCommentsCacheEligible(vault) && vaultAllowsCloudTranslate(vault);
}

/** Composite cache key incorporating both per-Space override and global account language. */
export function commentSummaryCacheKey(spaceSummaryLang: string, accountLang: string): string {
  return `${spaceSummaryLang}|${accountLang}`;
}

function lruGet<T>(root: Map<string, Map<string, T>>, accountId: string, cardId: string): T | null {
  const map = root.get(accountId);
  const hit = map?.get(cardId) ?? null;
  if (!hit || !map) return null;
  map.delete(cardId);
  map.set(cardId, hit);
  return hit;
}

function lruSet<T>(root: Map<string, Map<string, T>>, accountId: string, cardId: string, entry: T): void {
  let map = root.get(accountId);
  if (!map) {
    map = new Map();
    root.set(accountId, map);
  }
  map.delete(cardId);
  map.set(cardId, entry);
  while (map.size > MAX_ENTRIES_PER_ACCOUNT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getCachedPttComments(
  accountId: string | undefined | null,
  cardId: string,
): CachedPttCommentsEntry | null {
  if (!accountId || accountId === 'local' || !cardId) return null;
  return lruGet(pttCommentsByAccount, accountId, cardId);
}

export function isCachedPttCommentsFresh(entry: CachedPttCommentsEntry | null, now = Date.now()): boolean {
  if (!entry || entry.fetchedAt <= 0) return false;
  return now - entry.fetchedAt < PTT_COMMENTS_FRESH_MS;
}

export function putCachedPttComments(
  accountId: string | undefined | null,
  cardId: string,
  vaultId: string,
  data: PttCommentsResponse,
  now = Date.now(),
): void {
  if (!accountId || accountId === 'local' || !cardId || !vaultId) return;
  lruSet(pttCommentsByAccount, accountId, cardId, { vaultId, data, fetchedAt: now });
}

export function clearCachedPttCommentsForCard(accountId: string | undefined | null, cardId: string): void {
  if (!accountId || accountId === 'local' || !cardId) return;
  pttCommentsByAccount.get(accountId)?.delete(cardId);
}

export function getCachedCommentSummary(
  accountId: string | undefined | null,
  cardId: string,
  langKey: string,
): PttCommentsSummaryResponse | null {
  if (!accountId || accountId === 'local' || !cardId) return null;
  const hit = lruGet(commentSummaryByAccount, accountId, cardId);
  if (!hit || hit.lang !== langKey) return null;
  return hit.summary;
}

export function putCachedCommentSummary(
  accountId: string | undefined | null,
  cardId: string,
  vaultId: string,
  langKey: string,
  summary: PttCommentsSummaryResponse,
  now = Date.now(),
): void {
  if (!accountId || accountId === 'local' || !cardId || !vaultId) return;
  lruSet(commentSummaryByAccount, accountId, cardId, { vaultId, lang: langKey, summary, cachedAt: now });
}

export function clearCachedCommentSummaryForCard(accountId: string | undefined | null, cardId: string): void {
  if (!accountId || accountId === 'local' || !cardId) return;
  commentSummaryByAccount.get(accountId)?.delete(cardId);
}

/** Clears all cached AI comment summaries for an account while preserving raw PTT comment lists. */
export function clearCachedCommentSummaries(accountId?: string | null): void {
  if (!accountId) {
    commentSummaryByAccount.clear();
    return;
  }
  commentSummaryByAccount.delete(accountId);
}

/** Immediately evicts cached entries whose vault became ineligible (locked, encrypted, hidden, withheld, AI off, or removed). */
export function pruneIneligibleFeedCommentsCache(
  accountId: string | undefined | null,
  eligibleCommentsVaultIds: ReadonlySet<string>,
  eligibleSummaryVaultIds: ReadonlySet<string>,
): void {
  if (!accountId || accountId === 'local') return;
  const cMap = pttCommentsByAccount.get(accountId);
  if (cMap) {
    for (const [k, v] of cMap) {
      if (!eligibleCommentsVaultIds.has(v.vaultId)) cMap.delete(k);
    }
  }
  const sMap = commentSummaryByAccount.get(accountId);
  if (sMap) {
    for (const [k, v] of sMap) {
      if (!eligibleSummaryVaultIds.has(v.vaultId)) sMap.delete(k);
    }
  }
}

export function clearFeedCommentsCacheForVault(accountId: string | undefined | null, vaultId: string): void {
  if (!accountId || accountId === 'local' || !vaultId) return;
  const cMap = pttCommentsByAccount.get(accountId);
  if (cMap) {
    for (const [k, v] of cMap) {
      if (v.vaultId === vaultId) cMap.delete(k);
    }
  }
  const sMap = commentSummaryByAccount.get(accountId);
  if (sMap) {
    for (const [k, v] of sMap) {
      if (v.vaultId === vaultId) sMap.delete(k);
    }
  }
}

export function clearFeedCommentsCache(accountId?: string | null): void {
  if (!accountId) {
    pttCommentsByAccount.clear();
    commentSummaryByAccount.clear();
    return;
  }
  pttCommentsByAccount.delete(accountId);
  commentSummaryByAccount.delete(accountId);
}
