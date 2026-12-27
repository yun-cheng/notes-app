import { useEffect, useRef, useState } from 'react';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { getRequestAccount, summarizeDcardComments, summarizePttComments, type PttCommentsSummaryResponse } from '../sync/http';
import { CommentSummaryText } from './CommentSummaryText';
import { isDcardArticleCard } from './DcardComments';
import { useFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { commentSummaryCacheKey, getCachedCommentSummary, isVaultFeedCommentSummaryCacheEligible, putCachedCommentSummary } from './feedCommentsCache';
import { Icon } from './Icon';

export interface MadeSummary {
  langKey: string;
  summary: PttCommentsSummaryResponse;
}

/**
 * Summarize comments, in a post's opened summary in the feed. Kept in the same cache as the post's page, so one made in
 * either place shows in the other at once. Mount it only where Cloud AI is allowed.
 */
export function FeedCardCommentSummary({
  card,
  made: madeByCard,
  onOpenComments,
}: {
  card: NoteCard | TodoCard;
  /** Those made while the feed is open, by card: where the cache isn't allowed, closing a summary mustn't cost asking again. */
  made: Map<string, MadeSummary>;
  onOpenComments: () => void;
}) {
  const { accountId, keyring, latest } = useServices();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const prefs = useFeedAutoSummarizePrefs(true);
  const langKey = commentSummaryCacheKey(vault?.chat?.feed?.summaryLang ?? '', prefs?.lang ?? '');
  const cacheable = isVaultFeedCommentSummaryCacheEligible(vault) && !keyring.isEncrypted(card.vaultId);
  const [made, setMade] = useState<MadeSummary | null>(() => madeByCard.get(card.id) ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [none, setNone] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Where the cache is allowed it's the one to go by: the post's page may have made a newer one since, or dropped it.
  const summary = cacheable ? getCachedCommentSummary(accountId, card.id, langKey) : made?.langKey === langKey ? made.summary : null;
  const shown = !!summary;
  // The button that was pressed goes as the summary takes its place, and the keyboard's place with it.
  useEffect(() => {
    if (!shown || !asked.current) return;
    asked.current = false;
    if (!document.activeElement || document.activeElement === document.body) resultRef.current?.focus({ preventScroll: true });
  }, [shown]);

  if (summary) {
    return (
      <div ref={resultRef} tabIndex={-1} className="newsroom-card__comment-summary" role="region" aria-label="AI comment summary">
        <strong className="newsroom-card__comment-summary-title">Comments ({summary.commentCount})</strong>
        <CommentSummaryText summary={summary} />
      </div>
    );
  }

  // Dcard's comments are read in this browser as the post is opened, so there's nothing to summarize before that.
  if (isDcardArticleCard(card) && !card.feed?.dcardComments?.length) {
    return (
      <button type="button" className="btn btn--quiet newsroom-card__tldr-more" onClick={onOpenComments}>
        <Icon name="comment" size={13} />
        <span>Open post to load comments</span>
      </button>
    );
  }

  const summarize = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNone(false);
    try {
      const res = await (isDcardArticleCard(card) ? summarizeDcardComments(card.id) : summarizePttComments(card.id));
      if (getRequestAccount() && getRequestAccount() !== accountId) return;
      // Locked meanwhile: locking has just cleared what was kept.
      if (latest().locked.has(card.vaultId)) return;
      // Nothing to keep: comments may come later, and then it's worth asking again.
      if (res.commentCount === 0) {
        if (mounted.current) setNone(true);
        return;
      }
      const mine = { langKey, summary: res };
      madeByCard.set(card.id, mine);
      asked.current = true;
      // Kept even if the summary was closed meanwhile: it's there when opened again.
      if (cacheable) putCachedCommentSummary(accountId, card.id, card.vaultId, langKey, res);
      if (mounted.current) setMade(mine);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'Could not summarize comments.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="newsroom-card__comment-summary-ask">
      <button type="button" className="btn btn--quiet newsroom-card__tldr-more" aria-disabled={busy} onClick={() => void summarize()}>
        <Icon name="sparkle" size={13} />
        <span>{busy ? 'Summarizing comments…' : 'Summarize comments'}</span>
      </button>
      <span className="newsroom-card__comment-summary-none" role="status">
        {none ? 'No comments yet.' : ''}
      </span>
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
