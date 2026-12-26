import { useEffect, useState } from 'react';
import { sanitizeSourceKeyList, type FeedCardAi, type FeedTasteProfile } from '../domain/feedDigest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import { useServices } from '../state/CardsContext';
import { fetchFeedDigestState } from '../sync/http';
import { clearCachedCommentSummaries } from './feedCommentsCache';
import { sameLanguageCode } from './translate';

/**
 * Lightweight per-account in-memory cache of the user's on-open Auto-Summarize preferences
 * (both post summary and comment summary) plus recently loaded/generated `FeedCardAi` summaries.
 * Populated automatically by `FeedNewsroom`, `FeedAlgorithmSection`, `FeedSourcesSection`, and
 * `FeedPostAiSummary`, and cleared on sign-out / account deletion / space lock.
 */

export interface FeedAutoSummarizePrefs {
  autoSummarizePosts: boolean;
  autoSummarizePostSources: string[];
  autoSummarizeComments: boolean;
  autoSummarizeSources: string[];
  lang: string;
}

interface CacheEntry {
  prefs: FeedAutoSummarizePrefs;
  fetchedAt: number;
}

interface CachedCardAiRecord {
  ai: FeedCardAi;
  sourceKey?: string;
}

const PREFS_TTL_MS = 5 * 60_000;
const MAX_CACHED_CARD_AI = 500;
const cacheByAccount = new Map<string, CacheEntry>();
const inflightByAccount = new Map<string, Promise<FeedAutoSummarizePrefs | null>>();
const cardAiByAccount = new Map<string, Map<string, CachedCardAiRecord>>();
const listeners = new Set<() => void>();
const cardAiListeners = new Set<(accountId: string, items: readonly FeedCardAi[]) => void>();
let mutationVersion = 0;

// Purge cached summaries from RAM whenever private spaces lock so locked content never lingers in memory.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    cardAiByAccount.clear();
  });
}

function notifyListeners() {
  for (const fn of listeners) fn();
}

function mergePrefs(
  prev: FeedAutoSummarizePrefs | undefined,
  profile: Partial<
    Pick<
      FeedTasteProfile,
      'autoSummarizePosts' | 'autoSummarizePostSources' | 'autoSummarizeComments' | 'autoSummarizeSources' | 'lang'
    >
  >,
): FeedAutoSummarizePrefs {
  return {
    autoSummarizePosts:
      profile.autoSummarizePosts !== undefined ? Boolean(profile.autoSummarizePosts) : (prev?.autoSummarizePosts ?? false),
    autoSummarizePostSources:
      profile.autoSummarizePostSources !== undefined
        ? sanitizeSourceKeyList(profile.autoSummarizePostSources)
        : (prev?.autoSummarizePostSources ?? []),
    autoSummarizeComments:
      profile.autoSummarizeComments !== undefined
        ? Boolean(profile.autoSummarizeComments)
        : (prev?.autoSummarizeComments ?? false),
    autoSummarizeSources:
      profile.autoSummarizeSources !== undefined
        ? sanitizeSourceKeyList(profile.autoSummarizeSources)
        : (prev?.autoSummarizeSources ?? []),
    lang: profile.lang !== undefined ? (typeof profile.lang === 'string' ? profile.lang : '') : (prev?.lang ?? ''),
  };
}

export function updateFeedAutoSummarizePrefs(
  accountId: string | undefined | null,
  profile: Partial<
    Pick<
      FeedTasteProfile,
      'autoSummarizePosts' | 'autoSummarizePostSources' | 'autoSummarizeComments' | 'autoSummarizeSources' | 'lang'
    >
  >,
): void {
  if (!accountId || accountId === 'local') return;
  mutationVersion++;
  inflightByAccount.delete(accountId);
  const prev = cacheByAccount.get(accountId)?.prefs;
  const next = mergePrefs(prev, profile);
  // Invalidate cached per-card and comment summaries when the user switches AI digest language.
  if (prev && prev.lang !== next.lang) {
    cardAiByAccount.delete(accountId);
    clearCachedCommentSummaries(accountId);
  }
  cacheByAccount.set(accountId, {
    prefs: next,
    fetchedAt: Date.now(),
  });
  notifyListeners();
}

export function getCachedFeedCardAiEntry(
  accountId: string | undefined | null,
  cardId: string,
  expectedLang?: string | null,
  opts?: { sourceKey?: string; minUpdatedAt?: number },
): { ai: FeedCardAi; verified: boolean } | null {
  if (!accountId || accountId === 'local' || !cardId) return null;
  const record = cardAiByAccount.get(accountId)?.get(cardId) ?? null;
  if (!record) return null;
  const { ai, sourceKey } = record;
  if (expectedLang && ai.lang && !sameLanguageCode(ai.lang, expectedLang)) return null;
  if (opts?.sourceKey && sourceKey && sourceKey !== opts.sourceKey) return null;
  if (opts?.minUpdatedAt && !sourceKey && ai.updatedAt < opts.minUpdatedAt) return null;
  return { ai, verified: !!sourceKey };
}

export function getCachedFeedCardAi(
  accountId: string | undefined | null,
  cardId: string,
  expectedLang?: string | null,
  opts?: { sourceKey?: string; minUpdatedAt?: number },
): FeedCardAi | null {
  return getCachedFeedCardAiEntry(accountId, cardId, expectedLang, opts)?.ai ?? null;
}

export function putCachedFeedCardAiBatch(
  accountId: string | undefined | null,
  items: readonly FeedCardAi[],
  opts?: { notify?: boolean; sourceKeys?: ReadonlyMap<string, string>; skipVaultIds?: ReadonlySet<string> },
): void {
  if (!accountId || accountId === 'local' || items.length === 0) return;
  let map = cardAiByAccount.get(accountId);
  if (!map) {
    map = new Map<string, CachedCardAiRecord>();
    cardAiByAccount.set(accountId, map);
  }
  const accepted: FeedCardAi[] = [];
  for (const item of items) {
    if (!item?.cardId || !item.summary) continue;
    if (opts?.skipVaultIds?.has(item.vaultId)) continue;
    const prev = map.get(item.cardId);
    const sourceKey = opts?.sourceKeys?.get(item.cardId) ?? (prev?.ai.updatedAt === item.updatedAt ? prev.sourceKey : undefined);
    map.delete(item.cardId);
    map.set(item.cardId, { ai: item, ...(sourceKey ? { sourceKey } : {}) });
    accepted.push(item);
  }
  while (map.size > MAX_CACHED_CARD_AI) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
  if (opts?.notify && accepted.length > 0) {
    for (const fn of cardAiListeners) fn(accountId, accepted);
  }
}

export function clearCachedFeedCardAiForVault(
  accountId: string | undefined | null,
  vaultId: string,
): void {
  if (!accountId || !vaultId) return;
  const map = cardAiByAccount.get(accountId);
  if (!map) return;
  for (const [cardId, record] of map) {
    if (record.ai.vaultId === vaultId) map.delete(cardId);
  }
}

/** Drops the summaries of spaces that aren't among `eligibleVaultIds`. */
export function pruneCachedFeedCardAi(accountId: string, eligibleVaultIds: ReadonlySet<string>): void {
  const map = cardAiByAccount.get(accountId);
  if (!map) return;
  for (const [cardId, record] of map) {
    if (!eligibleVaultIds.has(record.ai.vaultId)) map.delete(cardId);
  }
}

export function subscribeFeedCardAiUpdates(
  listener: (accountId: string, items: readonly FeedCardAi[]) => void,
): () => void {
  cardAiListeners.add(listener);
  return () => {
    cardAiListeners.delete(listener);
  };
}

export function clearFeedAutoSummarizePrefsCache(accountId?: string): void {
  mutationVersion++;
  if (accountId) {
    cacheByAccount.delete(accountId);
    inflightByAccount.delete(accountId);
    cardAiByAccount.delete(accountId);
  } else {
    cacheByAccount.clear();
    inflightByAccount.clear();
    cardAiByAccount.clear();
  }
  notifyListeners();
}

export async function ensureFeedAutoSummarizePrefsLoaded(accountId: string): Promise<FeedAutoSummarizePrefs | null> {
  if (!accountId || accountId === 'local') return null;
  const cached = cacheByAccount.get(accountId);
  if (cached && Date.now() - cached.fetchedAt <= PREFS_TTL_MS) return cached.prefs;
  const inflight = inflightByAccount.get(accountId);
  if (inflight) return inflight;
  const startVersion = mutationVersion;
  const req = fetchFeedDigestState({ limit: 1, profileOnly: true }, accountId)
    .then((res) => {
      if (mutationVersion !== startVersion) {
        return cacheByAccount.get(accountId)?.prefs ?? null;
      }
      const prev = cacheByAccount.get(accountId)?.prefs;
      const prefs = mergePrefs(undefined, res.profile);
      if (prev && prev.lang !== prefs.lang) {
        cardAiByAccount.delete(accountId);
      }
      cacheByAccount.set(accountId, { prefs, fetchedAt: Date.now() });
      notifyListeners();
      return prefs;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightByAccount.get(accountId) === req) inflightByAccount.delete(accountId);
    });
  inflightByAccount.set(accountId, req);
  return req;
}

export function useFeedAutoSummarizePrefs(enabled: boolean): FeedAutoSummarizePrefs | null {
  const { accountId } = useServices();
  const [, setTick] = useState(0);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !accountId || accountId === 'local') return;
    const cached = cacheByAccount.get(accountId);
    if (cached && Date.now() - cached.fetchedAt <= PREFS_TTL_MS) return;
    void ensureFeedAutoSummarizePrefsLoaded(accountId);
  }, [enabled, accountId]);

  if (!enabled || !accountId || accountId === 'local') return null;
  return cacheByAccount.get(accountId)?.prefs ?? null;
}
