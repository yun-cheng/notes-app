import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { splitLinks } from '../domain/content';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { extractPttAuthorId, formatPttPushLabel, parsePttArticleUrl } from '../domain/pttParser';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import {
  fetchPttComments,
  summarizePttComments,
  type PttCommentsResponse,
  type PttCommentsSummaryResponse,
} from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';

export function isPttArticleCard(card: NoteCard | TodoCard): boolean {
  return !!card.feed?.url && parsePttArticleUrl(card.feed.url) !== null;
}

export function pttPushTone(label?: string, score?: number): 'boom' | 'hot' | 'warm' | 'boo' | 'neutral' {
  const clean = (label ?? '').trim();
  if (clean === '爆' || (typeof score === 'number' && score >= 100)) return 'boom';
  if (/^x/i.test(clean) || (typeof score === 'number' && score <= -10)) return 'boo';
  if (typeof score === 'number' && score >= 30) return 'hot';
  const num = Number(clean);
  if (Number.isFinite(num) && num >= 30) return 'hot';
  if ((Number.isFinite(num) && num > 0) || (typeof score === 'number' && score > 0)) return 'warm';
  return 'neutral';
}

export function PttPushBadge({ label, score }: { label?: string; score?: number }) {
  const text = (label ?? '').trim() || (typeof score === 'number' && score !== 0 ? formatPttPushLabel(score) : '');
  if (!text) return null;
  const tone = pttPushTone(text, score);
  return (
    <span className={`ptt-push-badge ptt-push-badge--${tone}`} title={`PTT 推文熱度: ${text}`}>
      {text}
    </span>
  );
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

function CommentBodyText({ text }: { text: string }) {
  const parts = useMemo(() => splitLinks(text), [text]);
  if (parts.length === 1 && !parts[0].href) return <>{text}</>;
  return (
    <>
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
    </>
  );
}

type CommentFilter = 'all' | '推' | '噓' | 'op';

const INITIAL_VISIBLE_COMMENTS = 80;

const stopBubblePropagation = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
  onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
  onContextMenu: (e: React.MouseEvent) => e.stopPropagation(),
};

export function PttComments({
  card,
  compact = false,
  aiAvailable = true,
  onUsage,
  defaultCollapsed = false,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
  defaultCollapsed?: boolean;
}) {
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [data, setData] = useState<PttCommentsResponse | null>(null);
  const [loading, setLoading] = useState(!defaultCollapsed);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CommentFilter>('all');
  const [showAll, setShowAll] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const summarySeqRef = useRef(0);
  const summarizingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (refresh = false) => {
      const seq = ++reqSeqRef.current;
      if (refresh) {
        setRefreshing(true);
        // Invalidate any previous AI summary when refreshing to fetch newer comments.
        summarySeqRef.current++;
        summarizingRef.current = false;
        setSummarizing(false);
        setSummary(null);
        setSummaryError(null);
      } else {
        setLoading(true);
        setRefreshing(false);
      }
      setError(null);
      try {
        const res = await fetchPttComments(card.id, refresh);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setData(res);
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : 'Could not load PTT comments.');
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [card.id],
  );

  useEffect(() => {
    summarySeqRef.current++;
    summarizingRef.current = false;
    setCollapsed(defaultCollapsed);
    setData(null);
    setLoading(!defaultCollapsed);
    setRefreshing(false);
    setError(null);
    setSummary(null);
    setSummarizing(false);
    setSummaryError(null);
    setFilter('all');
    setShowAll(false);
    if (!defaultCollapsed) void load(false);
  }, [card.id, defaultCollapsed, load]);

  const authorId = useMemo(
    () => (data?.authorId || extractPttAuthorId(card.feed?.author ?? '')).toLowerCase(),
    [data?.authorId, card.feed?.author],
  );

  const indexedComments = useMemo(
    () => (data?.comments ?? []).map((c, idx) => ({ ...c, floor: idx + 1 })),
    [data?.comments],
  );

  const opCount = useMemo(
    () => (authorId ? indexedComments.filter((c) => c.userId.toLowerCase() === authorId).length : 0),
    [indexedComments, authorId],
  );

  const filtered = useMemo(() => {
    if (filter === '推') return indexedComments.filter((c) => c.tag === '推');
    if (filter === '噓') return indexedComments.filter((c) => c.tag === '噓');
    if (filter === 'op') return authorId ? indexedComments.filter((c) => c.userId.toLowerCase() === authorId) : [];
    return indexedComments;
  }, [indexedComments, filter, authorId]);

  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE_COMMENTS);
  const hiddenCount = Math.max(0, filtered.length - visible.length);
  const cloudAiAllowed = aiAvailable && !vault?.encryption && (!vault || vaultAllowsCloudTranslate(vault));
  const canSummarize = !summarizing && !loading && !refreshing && data !== null && data.comments.length > 0;

  const handleSummarize = async () => {
    if (summarizingRef.current || !canSummarize) return;
    summarizingRef.current = true;
    const seq = ++summarySeqRef.current;
    setSummarizing(true);
    setSummaryError(null);
    try {
      const res = await summarizePttComments(card.id);
      if (!mountedRef.current || seq !== summarySeqRef.current) return;
      setSummary(res);
      onUsage?.(res.usage);
    } catch (err) {
      if (!mountedRef.current || seq !== summarySeqRef.current) return;
      setSummaryError(err instanceof Error ? err.message : 'Could not summarize comments.');
    } finally {
      if (seq === summarySeqRef.current) {
        summarizingRef.current = false;
        if (mountedRef.current) setSummarizing(false);
      }
    }
  };

  if (collapsed) {
    const count = card.feed?.pttCommentCount;
    return (
      <section className={`ptt-comments${compact ? ' ptt-comments--compact' : ''}`} aria-label="PTT comments" {...stopBubblePropagation}>
        <div className="ptt-comments__head">
          <strong className="ptt-comments__title">PTT 推文</strong>
          <button
            type="button"
            className="btn btn--quiet ptt-comments__btn"
            onClick={() => {
              setCollapsed(false);
              void load(false);
            }}
          >
            {typeof count === 'number' && count > 0 ? `展開推文 (${count})` : '展開推文'}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      className={`ptt-comments${compact ? ' ptt-comments--compact' : ''}`}
      aria-label="PTT comments"
      {...stopBubblePropagation}
    >
      <div className="ptt-comments__head">
        <div className="ptt-comments__title-wrap">
          <strong className="ptt-comments__title">PTT 推文</strong>
          {data && (
            <>
              <PttPushBadge label={data.pushLabel} score={data.netScore} />
              <span className="ptt-comments__stats">
                <span className="ptt-stat ptt-stat--push">推 {data.pushCount}</span>
                <span className="ptt-stat ptt-stat--boo">噓 {data.booCount}</span>
                <span className="ptt-stat ptt-stat--arrow">→ {data.arrowCount}</span>
                <span className="ptt-stat">({data.comments.length} 樓)</span>
              </span>
            </>
          )}
        </div>
        <div className="ptt-comments__actions">
          {cloudAiAllowed && (
            <button
              type="button"
              className="btn btn--quiet ptt-comments__btn"
              disabled={!canSummarize}
              onClick={() => void handleSummarize()}
            >
              {summarizing ? '整理中…' : 'AI 整理推文'}
            </button>
          )}
          <button
            type="button"
            className="btn btn--quiet ptt-comments__btn"
            disabled={loading || refreshing}
            onClick={() => void load(true)}
          >
            {refreshing ? '更新中…' : 'Refresh'}
          </button>
        </div>
      </div>

      {summaryError && (
        <p className="field-error ptt-comments__err" role="alert">
          {summaryError}
        </p>
      )}

      {summary && (
        <div className="ptt-comments__summary" role="region" aria-label="AI comment summary">
          <div className="ptt-comments__summary-head">
            <strong>AI 推文摘要</strong>
            <span className="prose-note">
              {summary.commentCount} 則推文 · AI {summary.usage.used}/{summary.usage.limit}
            </span>
          </div>
          <p className="ptt-comments__summary-text">{summary.summary}</p>
          {summary.highlights.length > 0 && (
            <ul className="ptt-comments__summary-list">
              {summary.highlights.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          )}
          {summary.contrarian && (
            <p className="ptt-comments__summary-contra">
              <strong>反面意見：</strong>
              {summary.contrarian}
            </p>
          )}
        </div>
      )}

      {loading ? (
        <p className="prose-note ptt-comments__empty">載入推文中…</p>
      ) : error ? (
        <div className="ptt-comments__error-row">
          <span className="field-error" role="alert">
            {error}
          </span>
          <button type="button" className="btn btn--quiet ptt-comments__btn" onClick={() => void load(true)}>
            Retry
          </button>
        </div>
      ) : !data || data.comments.length === 0 ? (
        <p className="prose-note ptt-comments__empty">目前尚無推文。</p>
      ) : (
        <>
          <div className="ptt-comments__filters" role="group" aria-label="Filter PTT comments">
            <button
              type="button"
              aria-pressed={filter === 'all'}
              className={`ptt-filter-chip${filter === 'all' ? ' is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部 ({data.comments.length})
            </button>
            <button
              type="button"
              aria-pressed={filter === '推'}
              className={`ptt-filter-chip${filter === '推' ? ' is-active' : ''}`}
              onClick={() => setFilter('推')}
            >
              推 ({data.pushCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === '噓'}
              className={`ptt-filter-chip${filter === '噓' ? ' is-active' : ''}`}
              onClick={() => setFilter('噓')}
            >
              噓 ({data.booCount})
            </button>
            {authorId && (
              <button
                type="button"
                aria-pressed={filter === 'op'}
                className={`ptt-filter-chip${filter === 'op' ? ' is-active' : ''}`}
                onClick={() => setFilter('op')}
              >
                原PO ({opCount})
              </button>
            )}
          </div>

          {filtered.length === 0 ? (
            <p className="prose-note ptt-comments__empty">此篩選條件下沒有推文。</p>
          ) : (
            <ol className="ptt-comments__list">
              {visible.map((c) => {
                const isOp = !!authorId && c.userId.toLowerCase() === authorId;
                const tagClass = c.tag === '推' ? 'push' : c.tag === '噓' ? 'boo' : 'arrow';
                return (
                  <li key={`${c.floor}-${c.userId}-${c.time}`} className={`ptt-comment${isOp ? ' is-op' : ''}`}>
                    <span className="ptt-comment__floor">{c.floor}F</span>
                    <span className={`ptt-comment__tag ptt-comment__tag--${tagClass}`}>{c.tag}</span>
                    <span className="ptt-comment__user">
                      {c.userId}
                      {isOp && <span className="ptt-comment__op">原PO</span>}
                    </span>
                    <span className="ptt-comment__text">
                      <CommentBodyText text={c.content} />
                    </span>
                    {c.time && <span className="ptt-comment__time">{c.time}</span>}
                  </li>
                );
              })}
            </ol>
          )}

          {hiddenCount > 0 && (
            <button
              type="button"
              className="btn btn--quiet ptt-comments__more"
              onClick={() => setShowAll(true)}
            >
              顯示全部 {filtered.length} 則推文（尚有 {hiddenCount} 則）
            </button>
          )}
        </>
      )}
    </section>
  );
}
