import { useEffect, useState } from 'react';
import { sanitizeSourceKeyList, type FeedTasteProfile } from '../domain/feedDigest';
import { useServices } from '../state/CardsContext';
import { fetchFeedDigestState } from '../sync/http';

/**
 * Lightweight per-account in-memory cache of the user's Auto-Summarize Comments preference.
 * Populated automatically whenever `FeedNewsroom` or `FeedAlgorithmSection` loads/saves the
 * taste profile (zero extra requests when browsing a Feed Space), and falls back to a tiny
 * single fetch when deep-linking directly to a post.
 */

export interface FeedAutoSummarizePrefs {
  autoSummarizeComments: boolean;
  autoSummarizeSources: string[];
}

interface CacheEntry {
  prefs: FeedAutoSummarizePrefs;
  fetchedAt: number;
}

const PREFS_TTL_MS = 5 * 60_000;
const cacheByAccount = new Map<string, CacheEntry>();
const inflightByAccount = new Map<string, Promise<FeedAutoSummarizePrefs | null>>();
const listeners = new Set<() => void>();
let mutationVersion = 0;

function notifyListeners() {
  for (const fn of listeners) fn();
}

export function updateFeedAutoSummarizePrefs(
  accountId: string | undefined | null,
  profile: Pick<FeedTasteProfile, 'autoSummarizeComments' | 'autoSummarizeSources'>,
): void {
  if (!accountId || accountId === 'local') return;
  mutationVersion++;
  inflightByAccount.delete(accountId);
  cacheByAccount.set(accountId, {
    prefs: {
      autoSummarizeComments: Boolean(profile.autoSummarizeComments),
      autoSummarizeSources: sanitizeSourceKeyList(profile.autoSummarizeSources),
    },
    fetchedAt: Date.now(),
  });
  notifyListeners();
}

export function clearFeedAutoSummarizePrefsCache(accountId?: string): void {
  mutationVersion++;
  if (accountId) {
    cacheByAccount.delete(accountId);
    inflightByAccount.delete(accountId);
  } else {
    cacheByAccount.clear();
    inflightByAccount.clear();
  }
  notifyListeners();
}

async function ensurePrefsLoaded(accountId: string): Promise<FeedAutoSummarizePrefs | null> {
  if (!accountId || accountId === 'local') return null;
  const cached = cacheByAccount.get(accountId);
  if (cached && Date.now() - cached.fetchedAt <= PREFS_TTL_MS) return cached.prefs;
  const inflight = inflightByAccount.get(accountId);
  if (inflight) return inflight;
  const startVersion = mutationVersion;
  const req = fetchFeedDigestState({ limit: 1 })
    .then((res) => {
      if (mutationVersion !== startVersion) {
        return cacheByAccount.get(accountId)?.prefs ?? null;
      }
      const prefs: FeedAutoSummarizePrefs = {
        autoSummarizeComments: Boolean(res.profile.autoSummarizeComments),
        autoSummarizeSources: sanitizeSourceKeyList(res.profile.autoSummarizeSources),
      };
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
    void ensurePrefsLoaded(accountId);
  }, [enabled, accountId]);

  if (!enabled || !accountId || accountId === 'local') return null;
  return cacheByAccount.get(accountId)?.prefs ?? null;
}
