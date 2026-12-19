import { useEffect, useMemo, useRef, useState } from 'react';
import { splitLinks } from '../domain/content';
import { formatDcardLikeLabel } from '../domain/dcardParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { DcardComment, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import { summarizeDcardComments, type PttCommentsSummaryResponse } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { Icon } from './Icon';

export function isDcardArticleCard(card: NoteCard | TodoCard): boolean {
  return card.feed?.platform === 'dcard';
}

function safeCommentHref(raw: string): string | null {
  try {
    const u = new URL(raw);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function CommentText({ text }: { text: string }) {
  const parts = useMemo(() => splitLinks(text), [text]);
  if (parts.length === 1 && !parts[0].href) return <span>{text}</span>;
  return (
    <span>
      {parts.map((part, i) => {
        const href = part.href ? safeCommentHref(part.href) : null;
        return href ? (
          <a
            key={i}
            className="ptt-comment__link"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            {part.text}
          </a>
        ) : (
          <span key={i}>{part.text}</span>
        );
      })}
    </span>
  );
}

/**
 * Clean Taiwan Dcard `B1` / `B2` / `原PO` comments panel inside the Reader Sheet and FeedNewsroom,
 * supporting offline snapshots, filter pills (`全部` / `熱門` / `原PO`), floor search (`B5`), and Gemma 4 AI summary.
 */
export function DcardComments({
  card,
  compact = false,
  scrollIntoView = false,
  aiAvailable = true,
  onUsage,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  scrollIntoView?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const cardIdRef = useRef(card.id);
  cardIdRef.current = card.id;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const homeVault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const comments: readonly DcardComment[] = card.feed?.dcardComments ?? [];
  const totalCount = Math.max(card.feed?.dcardCommentCount ?? 0, comments.length);
  const likeLabel = formatDcardLikeLabel(card.feed?.dcardLikeCount);
  const safePostUrl = card.feed?.url && safeCommentHref(card.feed.url);

  const [filterMode, setFilterMode] = useState<'all' | 'popular' | 'host'>('all');
  const [query, setQuery] = useState('');
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  useEffect(() => {
    setFilterMode('all');
    setQuery('');
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
  }, [card.id]);

  useEffect(() => {
    if (!scrollIntoView) return;
    const el = rootRef.current;
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [scrollIntoView, card.id]);

  const popularCount = useMemo(() => comments.filter((c) => (c.likeCount ?? 0) >= 5).length, [comments]);
  const hostCount = useMemo(() => comments.filter((c) => c.isHost).length, [comments]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const floorQuery = q.match(/^#?b?(\d+)$/i)?.[1];
    return comments.filter((c) => {
      if (filterMode === 'popular' && (c.likeCount ?? 0) < 5) return false;
      if (filterMode === 'host' && !c.isHost) return false;
      if (q) {
        if (floorQuery && String(c.floor) === floorQuery) return true;
        return c.author.toLowerCase().includes(q) || c.content.toLowerCase().includes(q);
      }
      return true;
    });
  }, [comments, filterMode, query]);

  const canAiSummarize =
    aiAvailable &&
    comments.length > 0 &&
    !card.deleted &&
    card.seq > 0 &&
    !!homeVault &&
    !homeVault.encryption &&
    vaultAllowsCloudTranslate(homeVault);

  const handleSummarize = async () => {
    if (summarizing || !canAiSummarize) return;
    const targetCardId = card.id;
    setSummarizing(true);
    setSummaryError(null);
    try {
      const res = await summarizeDcardComments(targetCardId);
      if (!mountedRef.current || cardIdRef.current !== targetCardId) return;
      setSummary(res);
      if (res.usage && onUsage) onUsage(res.usage);
    } catch (err) {
      if (mountedRef.current && cardIdRef.current === targetCardId) {
        setSummaryError(err instanceof Error ? err.message : 'Could not summarize comments.');
      }
    } finally {
      if (mountedRef.current && cardIdRef.current === targetCardId) setSummarizing(false);
    }
  };

  if (!comments.length && totalCount === 0) return null;

  return (
    <section
      ref={rootRef}
      className={`ptt-comments dcard-comments${compact ? ' ptt-comments--compact' : ''}`}
      aria-label="Dcard comments"
    >
      <div className="ptt-comments__head">
        <div className="ptt-comments__title-wrap">
          <Icon name="comment" size={14} />
          <strong className="ptt-comments__title">Comments</strong>
          {totalCount > 0 && <span className="ptt-comments__stats">· {totalCount}</span>}
          {likeLabel && (
            <span className="dcard-heat-pill" title={`❤️ ${card.feed?.dcardLikeCount ?? 0} likes`}>
              ♥ {likeLabel}
            </span>
          )}
        </div>
        <div className="ptt-comments__head-actions">
          {canAiSummarize && (
            <button
              type="button"
              className="btn btn--quiet"
              disabled={summarizing}
              onClick={() => void handleSummarize()}
            >
              {summarizing ? '整理中…' : 'AI 整理留言'}
            </button>
          )}
        </div>
      </div>

      {summaryError && <p className="field-error">{summaryError}</p>}

      {summary && (
        <div className="ptt-comments__ai" role="region" aria-label="AI comment summary">
          <p className="ptt-comments__ai-summary">{summary.summary}</p>
          {summary.highlights.length > 0 && (
            <ul className="ptt-comments__ai-list">
              {summary.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}
          {summary.contrarian && (
            <p className="ptt-comments__ai-contrarian">
              <strong>不同聲音：</strong>
              {summary.contrarian}
            </p>
          )}
        </div>
      )}

      {comments.length === 0 ? (
        <p className="prose-note">
          This post has {totalCount} {totalCount === 1 ? 'comment' : 'comments'} on Dcard.{' '}
          {safePostUrl ? (
            <a href={safePostUrl} target="_blank" rel="noopener noreferrer">
              Open on Dcard ↗
            </a>
          ) : (
            'Open the post tab with the browser extension to sync B1/B2 replies.'
          )}
        </p>
      ) : (
        <>
          <div className="ptt-comments__controls">
            <div className="ptt-comments__filters" role="group" aria-label="Filter Dcard comments">
              <button
                type="button"
                className={`chip filter-chip${filterMode === 'all' ? ' is-set' : ''}`}
                aria-pressed={filterMode === 'all'}
                onClick={() => setFilterMode('all')}
              >
                全部 ({comments.length})
              </button>
              {popularCount > 0 && (
                <button
                  type="button"
                  className={`chip filter-chip${filterMode === 'popular' ? ' is-set' : ''}`}
                  aria-pressed={filterMode === 'popular'}
                  onClick={() => setFilterMode('popular')}
                >
                  熱門 ({popularCount})
                </button>
              )}
              {hostCount > 0 && (
                <button
                  type="button"
                  className={`chip filter-chip${filterMode === 'host' ? ' is-set' : ''}`}
                  aria-pressed={filterMode === 'host'}
                  onClick={() => setFilterMode('host')}
                >
                  原PO ({hostCount})
                </button>
              )}
            </div>
            <input
              type="search"
              className="ptt-comments__search"
              placeholder="搜尋留言 / B5"
              aria-label="Search Dcard comments"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {visible.length === 0 ? (
            <p className="prose-note">沒有符合條件的留言。</p>
          ) : (
            <ol className="ptt-comments__list">
              {visible.map((c) => (
                <li key={c.floor} className="ptt-comment dcard-comment">
                  <span className="ptt-comment__floor">B{c.floor}</span>
                  <span className="dcard-comment__body">
                    <span className="dcard-comment__meta">
                      <strong className="ptt-comment__user">{c.author}</strong>
                      {c.isHost && <span className="dcard-host-pill">原PO</span>}
                      {typeof c.likeCount === 'number' && c.likeCount > 0 && (
                        <span className="dcard-comment__likes">♥ {formatDcardLikeLabel(c.likeCount)}</span>
                      )}
                    </span>
                    <span className="ptt-comment__text">
                      <CommentText text={c.content} />
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
