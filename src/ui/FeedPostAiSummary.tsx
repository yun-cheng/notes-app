import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { plainText } from '../domain/content';
import { shouldAutoSummarizePost, type FeedCardAi } from '../domain/feedDigest';
import type { NoteCard, TodoCard } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { enrichFeedDigest } from '../sync/http';
import {
  getCachedFeedCardAi,
  putCachedFeedCardAiBatch,
  useFeedAutoSummarizePrefs,
} from './feedAutoSummarizePrefs';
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
  const { accountId } = useServices();
  const autoSummarizePrefs = useFeedAutoSummarizePrefs(cloudAiAllowed);
  // Only resolve an explicit language once prefs are loaded; before that, let the server use `profile.lang`.
  const resolvedLang = autoSummarizePrefs ? autoSummarizePrefs.lang || canonicalBrowserLang() : undefined;

  const [ai, setAi] = useState<FeedCardAi | null>(() => getCachedFeedCardAi(accountId, card.id, resolvedLang));
  const [cached, setCached] = useState<boolean>(() => getCachedFeedCardAi(accountId, card.id, resolvedLang) !== null);
  const [summarizing, setSummarizing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const cardIdRef = useRef(card.id);
  const accountIdRef = useRef(accountId);
  const reqSeqRef = useRef(0);
  const summarizingRef = useRef(false);
  const autoSummarizedForRef = useRef<string | null>(null);
  const lastHandledManualSeqRef = useRef(0);

  cardIdRef.current = card.id;
  accountIdRef.current = accountId;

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
    const pre = getCachedFeedCardAi(accountId, card.id, resolvedLang);
    setAi(pre);
    setCached(pre !== null);
    setSummarizing(false);
    setError(null);
    // Reset only on card or account switch; language changes are handled in the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, accountId]);

  // Drop stale-language summaries when the user changes AI language in settings.
  useEffect(() => {
    if (!resolvedLang || !ai) return;
    if (ai.lang && !sameLanguageCode(ai.lang, resolvedLang)) {
      const match = getCachedFeedCardAi(accountId, card.id, resolvedLang);
      setAi(match);
      setCached(match !== null);
      if (!match) autoSummarizedForRef.current = null;
    }
  }, [resolvedLang, ai, accountId, card.id]);

  useEffect(() => {
    onStatusChange?.({ hasSummary: !!ai?.summary, summarizing });
  }, [card.id, ai?.summary, summarizing, onStatusChange]);

  const bodyLength = useMemo(() => plainText(card.content).trim().length, [card.content]);

  const runSummarize = useCallback(
    async (force = false) => {
      if (!cloudAiAllowed || summarizingRef.current) return;
      const targetCardId = card.id;
      const targetAccountId = accountId;
      summarizingRef.current = true;
      autoSummarizedForRef.current = targetCardId;
      const seq = ++reqSeqRef.current;
      setSummarizing(true);
      setError(null);
      try {
        const res = await enrichFeedDigest({
          cardIds: [targetCardId],
          vaultId: card.vaultId,
          ...(resolvedLang ? { lang: resolvedLang } : {}),
          maxItems: 1,
          ...(force ? { force: true } : {}),
        });
        if (
          !mountedRef.current ||
          cardIdRef.current !== targetCardId ||
          accountIdRef.current !== targetAccountId ||
          seq !== reqSeqRef.current
        ) {
          return;
        }
        const match = res.enriched.find((e) => e.cardId === targetCardId) ?? null;
        if (match?.summary) {
          setAi(match);
          const wasCached = (res.cacheHits ?? 0) > 0 && (res.freshCount ?? 0) === 0;
          setCached(wasCached);
          putCachedFeedCardAiBatch(targetAccountId, [match], { notify: true });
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
    [cloudAiAllowed, card.id, card.vaultId, accountId, resolvedLang],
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
