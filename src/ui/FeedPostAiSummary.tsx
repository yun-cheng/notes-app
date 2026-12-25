import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { plainText } from '../domain/content';
import {
  canonicalFeedLang,
  resolveFeedCardSummaryLang,
  shouldAutoSummarizePost,
  type FeedCardAi,
} from '../domain/feedDigest';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { enrichFeedDigest, getRequestAccount } from '../sync/http';
import {
  ensureFeedAutoSummarizePrefsLoaded,
  getCachedFeedCardAiEntry,
  putCachedFeedCardAiBatch,
  useFeedAutoSummarizePrefs,
} from './feedAutoSummarizePrefs';
import { isVaultFeedCacheEligible, patchFeedDigestCacheEnrichments } from './feedDigestCache';
import { defaultTargetLanguage, sameLanguageCode } from './translate';

function canonicalBrowserLang(): string {
  return defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
}

export interface FeedPostAiSummaryProps {
  card: NoteCard | TodoCard;
  cloudAiAllowed: boolean;
  /** Delay auto-summarize while a Dcard post is checking/syncing its full body via the Chrome extension. */
  waitingForSync?: boolean;
  /** Monotonic trigger scoped to `cardId`, fired by the post action bar's manual "Summarize post" button. */
  manualTrigger?: { cardId: string; seq: number } | null;
  onStatusChange?: (status: { hasSummary: boolean; summarizing: boolean }) => void;
}

/**
 * AI post summary box rendered inside the opened feed post page (`EntrySheet`).
 * Reuses language-matched `FeedCardAi` summaries instantly with 0 fetches, auto-summarizes on open when
 * enabled for this board (reusing shared `feed_url_ai` cache at 0 quota), and supports manual
 * summarization + `force: true` refresh.
 */
export function FeedPostAiSummary({
  card,
  cloudAiAllowed,
  waitingForSync = false,
  manualTrigger = null,
  onStatusChange,
}: FeedPostAiSummaryProps) {
  const { accountId, latest } = useServices();
  const spaceSummaryLang = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.chat?.feed?.summaryLang);
  const autoSummarizePrefs = useFeedAutoSummarizePrefs(cloudAiAllowed);

  const plainBody = useMemo(() => plainText(card.content), [card.content]);
  const bodyLength = plainBody.trim().length;
  const sourceKey = `${card.title}\n${plainBody.length}\n${plainBody.slice(0, 1200)}`;
  const dcardDetailSyncedAt = card.feed?.dcardDetailSyncedAt ?? 0;

  // Resolve target language using per-Space override first (works immediately without waiting for prefs when set
  // explicitly or to `'auto'`), falling back to account `profile.lang` once prefs load, then platform/script auto.
  const canonicalSpaceLang = canonicalFeedLang(spaceSummaryLang);
  const resolvedLang =
    canonicalSpaceLang || autoSummarizePrefs
      ? resolveFeedCardSummaryLang({
          spaceSummaryLang,
          profileLang: autoSummarizePrefs?.lang,
          browserLang: canonicalBrowserLang(),
          platform: card.feed?.platform,
          title: card.title,
          text: plainBody,
          url: card.feed?.url,
        })
      : undefined;

  const initialEntry = getCachedFeedCardAiEntry(accountId, card.id, resolvedLang, {
    sourceKey,
    minUpdatedAt: dcardDetailSyncedAt,
  });
  const [ai, setAi] = useState<FeedCardAi | null>(() => initialEntry?.ai ?? null);
  const [cached, setCached] = useState<boolean>(() => initialEntry !== null);
  const [summarizing, setSummarizing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const cardIdRef = useRef(card.id);
  const accountIdRef = useRef(accountId);
  const resolvedLangRef = useRef<string | undefined>(resolvedLang);
  const sourceKeyRef = useRef(sourceKey);
  const cardLangInputRef = useRef({
    platform: card.feed?.platform,
    title: card.title,
    plainBody,
    url: card.feed?.url,
  });
  const aiSourceKeyRef = useRef<string | null>(initialEntry?.verified ? sourceKey : null);
  const prevLangRef = useRef<string | undefined>(resolvedLang);
  const reqSeqRef = useRef(0);
  const summarizingRef = useRef(false);
  const autoSummarizedForRef = useRef<string | null>(null);
  const lastHandledManualSeqRef = useRef(0);

  cardIdRef.current = card.id;
  accountIdRef.current = accountId;
  resolvedLangRef.current = resolvedLang;
  sourceKeyRef.current = sourceKey;
  cardLangInputRef.current = {
    platform: card.feed?.platform,
    title: card.title,
    plainBody,
    url: card.feed?.url,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    reqSeqRef.current++;
    summarizingRef.current = false;
    autoSummarizedForRef.current = null;
    const pre = getCachedFeedCardAiEntry(accountId, card.id, resolvedLangRef.current, {
      sourceKey: sourceKeyRef.current,
      minUpdatedAt: dcardDetailSyncedAt,
    });
    aiSourceKeyRef.current = pre?.verified ? sourceKeyRef.current : null;
    setAi(pre?.ai ?? null);
    setCached(pre !== null);
    setSummarizing(false);
    setError(null);
    // Reset only on card or account switch; language & body upgrades are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, accountId]);

  // Cancel stale in-flight requests and drop mismatched summaries when AI language changes.
  useEffect(() => {
    const prevLang = prevLangRef.current;
    if (!resolvedLang) {
      // If an explicit language was cleared while account prefs are still loading, cancel any in-flight
      // request for the old language and preserve `prevLangRef` so a subsequent resolved lang is still detected.
      if (prevLang && summarizingRef.current) {
        reqSeqRef.current++;
        summarizingRef.current = false;
        autoSummarizedForRef.current = null;
        setSummarizing(false);
      }
      return;
    }
    prevLangRef.current = resolvedLang;
    const langChanged = !!prevLang && !sameLanguageCode(prevLang, resolvedLang);
    if (langChanged && summarizingRef.current) {
      reqSeqRef.current++;
      summarizingRef.current = false;
      autoSummarizedForRef.current = null;
      setSummarizing(false);
    }
    if (ai && ai.lang && !sameLanguageCode(ai.lang, resolvedLang)) {
      const match = getCachedFeedCardAiEntry(accountId, card.id, resolvedLang, {
        sourceKey: sourceKeyRef.current,
        minUpdatedAt: dcardDetailSyncedAt,
      });
      aiSourceKeyRef.current = match?.verified ? sourceKeyRef.current : null;
      setAi(match?.ai ?? null);
      setCached(match !== null);
      setError(null);
      if (!match) autoSummarizedForRef.current = null;
    }
  }, [resolvedLang, ai, accountId, card.id, dcardDetailSyncedAt]);

  // Invalidate stale snippet summary if the post content upgrades (e.g. Dcard full-body sync or edit).
  useEffect(() => {
    if (!ai) return;
    // Only apply timestamp-based staleness to unverified batch-cached summaries; a summary already
    // verified for the current `sourceKey` must not be invalidated when `dcardDetailSyncedAt` ticks.
    const staleBySync = aiSourceKeyRef.current === null && dcardDetailSyncedAt > 0 && ai.updatedAt < dcardDetailSyncedAt;
    const staleByContent = aiSourceKeyRef.current !== null && aiSourceKeyRef.current !== sourceKey;
    if (staleBySync || staleByContent) {
      const fresh = getCachedFeedCardAiEntry(accountId, card.id, resolvedLangRef.current, {
        sourceKey,
        minUpdatedAt: dcardDetailSyncedAt,
      });
      aiSourceKeyRef.current = fresh?.verified ? sourceKey : null;
      setAi(fresh?.ai ?? null);
      setCached(fresh !== null);
      if (!fresh) autoSummarizedForRef.current = null;
    }
  }, [ai, sourceKey, dcardDetailSyncedAt, accountId, card.id]);

  useEffect(() => {
    onStatusChange?.({ hasSummary: !!ai?.summary, summarizing });
  }, [card.id, ai?.summary, summarizing, onStatusChange]);

  const runSummarize = useCallback(
    async (force = false) => {
      if (!cloudAiAllowed || summarizingRef.current) return;
      const targetCardId = card.id;
      const targetAccountId = accountId;
      const reqSourceKey = sourceKeyRef.current;
      summarizingRef.current = true;
      autoSummarizedForRef.current = targetCardId;
      const seq = ++reqSeqRef.current;
      setSummarizing(true);
      setError(null);
      try {
        let effectiveLang = resolvedLangRef.current;
        if (!effectiveLang) {
          const loaded = await ensureFeedAutoSummarizePrefsLoaded(targetAccountId);
          if (
            !mountedRef.current ||
            cardIdRef.current !== targetCardId ||
            accountIdRef.current !== targetAccountId ||
            seq !== reqSeqRef.current
          ) {
            return;
          }
          const langInput = cardLangInputRef.current;
          effectiveLang =
            resolvedLangRef.current ??
            resolveFeedCardSummaryLang({
              spaceSummaryLang: latest().vaults.find((x) => x.id === card.vaultId)?.chat?.feed?.summaryLang,
              profileLang: loaded?.lang,
              browserLang: canonicalBrowserLang(),
              platform: langInput.platform,
              title: langInput.title,
              text: langInput.plainBody,
              url: langInput.url,
            });
        }
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) {
          return;
        }
        const res = await enrichFeedDigest(
          {
            cardIds: [targetCardId],
            vaultId: card.vaultId,
            lang: effectiveLang,
            maxItems: 1,
            ...(force ? { force: true } : {}),
          },
          targetAccountId,
        );
        if (
          !mountedRef.current ||
          cardIdRef.current !== targetCardId ||
          accountIdRef.current !== targetAccountId ||
          seq !== reqSeqRef.current
        ) {
          return;
        }
        const expectedLang = resolvedLangRef.current ?? effectiveLang;
        const match = res.enriched.find((e) => e.cardId === targetCardId) ?? null;
        if (match?.summary) {
          if (match.lang && expectedLang && !sameLanguageCode(match.lang, expectedLang)) {
            autoSummarizedForRef.current = null;
            return;
          }
          if (reqSourceKey !== sourceKeyRef.current) {
            autoSummarizedForRef.current = null;
            return;
          }
          aiSourceKeyRef.current = reqSourceKey;
          setAi(match);
          const wasCached = (res.cacheHits ?? 0) > 0 && (res.freshCount ?? 0) === 0;
          setCached(wasCached);
          const homeVault = latest().vaults.find((v) => v.id === card.vaultId);
          const isPrivate =
            !homeVault ||
            !!homeVault.encryption ||
            homeVault.lock === 'pin' ||
            !!homeVault.pin ||
            !!homeVault.hidden ||
            !!homeVault.members_need_pin ||
            !!homeVault.withheld;
          if (!isPrivate) {
            putCachedFeedCardAiBatch(targetAccountId, [match], {
              notify: true,
              sourceKeys: new Map([[targetCardId, reqSourceKey]]),
            });
            // Also patch `feedDigestCache` directly so posts summarized while `FeedNewsroom` is unmounted
            // (deep link, Cmd+K, reload) appear immediately upon returning to the Space.
            if (isVaultFeedCacheEligible(homeVault)) {
              const persistableVaultIds = new Set(
                latest()
                  .vaults.filter((v) => isVaultFeedCacheEligible(v))
                  .map((v) => v.id),
              );
              patchFeedDigestCacheEnrichments(targetAccountId, [match], { persistableVaultIds });
            }
          }
        } else {
          setError('Could not generate a summary for this post.');
        }
      } catch (err) {
        if (
          mountedRef.current &&
          cardIdRef.current === targetCardId &&
          accountIdRef.current === targetAccountId &&
          seq === reqSeqRef.current
        ) {
          setError(err instanceof Error ? err.message : 'Could not summarize this post.');
        }
      } finally {
        if (seq === reqSeqRef.current) {
          summarizingRef.current = false;
          if (mountedRef.current && cardIdRef.current === targetCardId && accountIdRef.current === targetAccountId) {
            setSummarizing(false);
          }
        }
      }
    },
    [cloudAiAllowed, card.id, card.vaultId, accountId, latest],
  );

  // Manual trigger from the post action bar's "Summarize post" button (scoped to `card.id`).
  useEffect(() => {
    if (!manualTrigger || manualTrigger.cardId !== card.id) return;
    if (manualTrigger.seq <= lastHandledManualSeqRef.current) return;
    lastHandledManualSeqRef.current = manualTrigger.seq;
    void runSummarize(false);
  }, [manualTrigger, card.id, runSummarize]);

  // Automatic on-open post summary when enabled for this board/source.
  useEffect(() => {
    if (
      !cloudAiAllowed ||
      waitingForSync ||
      summarizing ||
      ai?.summary ||
      autoSummarizedForRef.current === card.id
    ) {
      return;
    }
    if (!shouldAutoSummarizePost(autoSummarizePrefs, card.feed, bodyLength)) return;
    // Defer via a cancellable macrotask so React `<StrictMode>` simulated unmount cancels mount #1 before firing a duplicate request.
    const timer = window.setTimeout(() => {
      if (!mountedRef.current || cardIdRef.current !== card.id || autoSummarizedForRef.current === card.id) return;
      void runSummarize(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [cloudAiAllowed, waitingForSync, summarizing, ai?.summary, card.id, card.feed, bodyLength, autoSummarizePrefs, runSummarize]);

  if (!cloudAiAllowed) return null;
  if (!ai?.summary && !summarizing && !error) return null;

  if (summarizing && !ai?.summary) {
    return (
      <div className="feed-post__summary feed-post__summary--loading" role="status">
        <span>Summarizing post…</span>
      </div>
    );
  }

  if (error && !ai?.summary) {
    return (
      <div className="feed-post__summary feed-post__summary--error" role="alert">
        <div className="feed-comments__error-row">
          <span className="feed-cfg__error">{error}</span>
          <button type="button" className="btn btn--quiet" onClick={() => void runSummarize(false)}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!ai?.summary) return null;

  return (
    <div className="feed-post__summary" role="region" aria-label="AI post summary">
      <div className="feed-comments__summary-head">
        <strong>AI post summary</strong>
        <span className="feed-comments__summary-meta">
          {cached && (
            <span className="feed-cfg__pill" title="Loaded from cache (0 AI quota used)">
              Cached
            </span>
          )}
          <button
            type="button"
            className="btn btn--quiet feed-comments__summary-refresh"
            aria-label="Refresh post summary"
            title="Regenerate fresh post summary"
            disabled={summarizing}
            onClick={() => void runSummarize(true)}
          >
            {summarizing ? 'Refreshing…' : 'Refresh'}
          </button>
        </span>
      </div>
      <p className="feed-comments__summary-text">{ai.summary}</p>
      {ai.detailSummary?.trim() && (
        <p className="feed-post__summary-detail">{ai.detailSummary.trim()}</p>
      )}
      {ai.labels.length > 0 && (
        <div className="feed-post__summary-labels" aria-label="AI topic labels">
          {ai.labels.slice(0, 4).map((lbl) => (
            <span key={lbl} className="feed-cfg__pill">
              #{lbl}
            </span>
          ))}
        </div>
      )}
      {error && (
        <div className="feed-comments__error-row" role="alert">
          <span className="feed-cfg__error">{error}</span>
        </div>
      )}
    </div>
  );
}
