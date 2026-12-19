import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { splitLinks } from '../domain/content';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import {
  cleanPttCommentTime,
  extractPttAuthorId,
  extractPttCommentMedia,
  formatPttPushLabel,
  normalizePttSeriesKey,
  parsePttArticleUrl,
} from '../domain/pttParser';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import {
  fetchPttComments,
  summarizePttComments,
  type PttCommentsResponse,
  type PttCommentsSummaryResponse,
} from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { useViewOnly } from './viewOnly';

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

function CommentBodyText({ text, showImages }: { text: string; showImages: boolean }) {
  const parts = useMemo(() => splitLinks(text), [text]);
  const media = useMemo(() => extractPttCommentMedia(text), [text]);
  const [broken, setBroken] = useState<Set<string>>(() => new Set());

  const visibleImages = showImages ? media.images.filter((src) => !broken.has(src)) : [];

  return (
    <>
      <span>
        {parts.length === 1 && !parts[0].href
          ? text
          : parts.map((part, i) => {
              const href = part.href ? safeHttpHref(part.href) : null;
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
      {(visibleImages.length > 0 || media.youtube.length > 0) && (
        <span className="ptt-comment__media">
          {visibleImages.map((src) => (
            <a
              key={src}
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              className="ptt-comment__thumb-link"
              onClick={(e) => e.stopPropagation()}
            >
              <img
                src={src}
                alt="PTT 推文圖片"
                loading="lazy"
                referrerPolicy="no-referrer"
                className="ptt-comment__thumb"
                onError={() =>
                  setBroken((cur) => {
                    if (cur.has(src)) return cur;
                    const next = new Set(cur);
                    next.add(src);
                    return next;
                  })
                }
              />
            </a>
          ))}
          {media.youtube.map((yt) => (
            <a
              key={yt.id}
              href={yt.url}
              target="_blank"
              rel="noopener noreferrer"
              className="ptt-comment__yt"
              onClick={(e) => e.stopPropagation()}
            >
              ▶ YouTube
            </a>
          ))}
        </span>
      )}
    </>
  );
}

const PTT_INLINE_IMAGES_KEY = 'notes.ptt.inlineImages';

function readInlineImagesPref(): boolean {
  try {
    return window.localStorage.getItem(PTT_INLINE_IMAGES_KEY) !== '0';
  } catch {
    return true;
  }
}

const EXPLICIT_FLOOR_JUMP_RE = /^(?:#(\d{1,5})|(\d{1,5})[fF樓])$/;
const BARE_DIGITS_RE = /^\d{1,5}$/;

/** 同標題串 (`Re:` / `Fw:` series) navigator for PTT posts sharing the same board & normalized base title. */
export function PttSeriesNav({
  card,
  compact = false,
  defaultExpanded = false,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  defaultExpanded?: boolean;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const series = useMemo(
    () => (card.feed?.platform === 'ptt' ? normalizePttSeriesKey(card.feed.pttBoard, card.title) : null),
    [card.feed?.platform, card.feed?.pttBoard, card.title],
  );
  const index = useCardsSelect((v) => v.index);
  const siblings = useMemo(() => {
    if (!series) return [] as (NoteCard | TodoCard)[];
    const out: (NoteCard | TodoCard)[] = [];
    for (const c of index.byId.values()) {
      if (c.type === 'tag' || c.deleted || c.vaultId !== card.vaultId) continue;
      if (c.feed?.platform !== 'ptt') continue;
      const other = normalizePttSeriesKey(c.feed.pttBoard, c.title);
      if (other && other.key === series.key) out.push(c);
    }
    out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return out;
  }, [index, card.vaultId, series]);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [card.id, defaultExpanded]);

  if (!series || siblings.length < 2) return null;
  const currentIdx = Math.max(0, siblings.findIndex((s) => s.id === card.id));

  return (
    <div className={`ptt-series${compact ? ' ptt-series--compact' : ''}`} {...stopBubblePropagation}>
      <button
        type="button"
        className={`ptt-series__toggle${expanded ? ' is-open' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="ptt-series__label">
          <Icon name="link" size={13} />
          <span>同標題串 ({currentIdx + 1}/{siblings.length})</span>
        </span>
        <span className="ptt-series__chevron">{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <ol className="ptt-series__list">
          {siblings.map((sib, idx) => {
            const isCurrent = sib.id === card.id;
            return (
              <li key={sib.id} className={`ptt-series__item${isCurrent ? ' is-current' : ''}`}>
                <button
                  type="button"
                  className="ptt-series__btn"
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => {
                    if (!isCurrent) void navigate(cardPath(sib), { state: sheetState(location, sib) });
                  }}
                >
                  <span className="ptt-series__num">{idx + 1}.</span>
                  <PttPushBadge label={sib.feed?.pttPushLabel} score={sib.feed?.pttPushScore} />
                  <span className="ptt-series__title">{sib.title || '(Untitled)'}</span>
                  {sib.feed?.author && (
                    <span className="ptt-series__author">{extractPttAuthorId(sib.feed.author)}</span>
                  )}
                  {isCurrent && <span className="ptt-comment__op">目前</span>}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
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
  scrollIntoView = false,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
  defaultCollapsed?: boolean;
  scrollIntoView?: boolean;
}) {
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const viewOnly = useViewOnly();
  const sectionRef = useRef<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [data, setData] = useState<PttCommentsResponse | null>(null);
  const [loading, setLoading] = useState(!defaultCollapsed);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CommentFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [focusUser, setFocusUser] = useState<string | null>(null);
  const [showImages, setShowImages] = useState<boolean>(() => readInlineImagesPref());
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
    reqSeqRef.current++;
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
    setSearchQuery('');
    setFocusUser(null);
    setShowAll(false);
    if (!defaultCollapsed) void load(false);
  }, [card.id, defaultCollapsed, load]);

  const scrolledLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!scrollIntoView || collapsed) return;
    if (!loading && scrolledLoadedForRef.current === card.id) return;
    if (!loading) scrolledLoadedForRef.current = card.id;
    const raf = requestAnimationFrame(() => {
      sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(raf);
  }, [scrollIntoView, collapsed, loading, card.id]);

  const toggleInlineImages = () => {
    setShowImages((cur) => {
      const next = !cur;
      try {
        window.localStorage.setItem(PTT_INLINE_IMAGES_KEY, next ? '1' : '0');
      } catch {
        // Ignore private browsing storage errors.
      }
      return next;
    });
  };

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
    let list = indexedComments;
    if (filter === '推') list = list.filter((c) => c.tag === '推');
    else if (filter === '噓') list = list.filter((c) => c.tag === '噓');
    else if (filter === 'op') list = authorId ? list.filter((c) => c.userId.toLowerCase() === authorId) : [];

    if (focusUser) {
      const targetUser = focusUser.toLowerCase();
      list = list.filter((c) => c.userId.toLowerCase() === targetUser);
    }

    const q = searchQuery.trim();
    if (q) {
      const explicitFloor = q.match(EXPLICIT_FLOOR_JUMP_RE);
      if (explicitFloor) {
        const targetFloor = Number(explicitFloor[1] ?? explicitFloor[2]);
        list = list.filter((c) => c.floor === targetFloor);
      } else if (BARE_DIGITS_RE.test(q)) {
        const targetFloor = Number(q);
        list = list.filter((c) => c.floor === targetFloor || c.content.includes(q) || c.userId.includes(q));
      } else {
        const low = q.toLowerCase();
        list = list.filter(
          (c) => c.content.toLowerCase().includes(low) || c.userId.toLowerCase().includes(low),
        );
      }
    }
    return list;
  }, [indexedComments, filter, authorId, focusUser, searchQuery]);

  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE_COMMENTS);
  const hiddenCount = Math.max(0, filtered.length - visible.length);
  const cloudAiAllowed = !viewOnly && aiAvailable && !vault?.encryption && (!vault || vaultAllowsCloudTranslate(vault));
  const canSummarize = cloudAiAllowed && !summarizing && !loading && !refreshing && data !== null && data.comments.length > 0;

  const handleSummarize = async () => {
    if (viewOnly || !cloudAiAllowed || summarizingRef.current || !canSummarize) return;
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
            aria-expanded={false}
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
      ref={sectionRef}
      className={`ptt-comments${compact ? ' ptt-comments--compact' : ''}`}
      aria-label="PTT comments"
      {...stopBubblePropagation}
    >
      <div className="ptt-comments__head">
        <div className="ptt-comments__title-wrap">
          <Icon name="comment" size={14} />
          <strong className="ptt-comments__title">Comments</strong>
          {data?.source === 'bbs' && (
            <span className="ptt-source-badge" title="即時來自 PyPtt BBS 連線，無 www.ptt.cc 延遲">
              BBS 即時
            </span>
          )}
          {data && (
            <span className="ptt-comments__stats">
              <span>{data.comments.length}</span>
              {data.pushLabel && <PttPushBadge label={data.pushLabel} score={data.netScore} />}
            </span>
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

      {loading || (!data && refreshing) ? (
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
            <button
              type="button"
              aria-pressed={showImages}
              className={`ptt-filter-chip${showImages ? ' is-active' : ''}`}
              title="自動載入推文內的 Imgur / meee / HTTPS 圖片預覽"
              onClick={toggleInlineImages}
            >
              圖片 {showImages ? '開' : '關'}
            </button>
            {focusUser && (
              <button
                type="button"
                className="ptt-filter-chip is-active"
                onClick={() => setFocusUser(null)}
              >
                只看 {focusUser} ×
              </button>
            )}
            <input
              type="search"
              className="ptt-comments__search"
              aria-label="Search PTT comments or jump to floor"
              placeholder="搜尋推文 / ID / #50"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && searchQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery('');
                }
              }}
            />
          </div>

          {filtered.length === 0 ? (
            <p className="prose-note ptt-comments__empty">此篩選條件下沒有推文。</p>
          ) : (
            <ol className="ptt-comments__list">
              {visible.map((c) => {
                const isOp = !!authorId && c.userId.toLowerCase() === authorId;
                const tagClass = c.tag === '推' ? 'push' : c.tag === '噓' ? 'boo' : 'arrow';
                const isFocusedUser = !!focusUser && c.userId.toLowerCase() === focusUser.toLowerCase();
                const displayTime = cleanPttCommentTime(c.time);
                return (
                  <li key={`${c.floor}-${c.userId}-${c.time}`} className={`ptt-comment${isOp ? ' is-op' : ''}`}>
                    <span className="ptt-comment__floor">{c.floor}F</span>
                    <span className={`ptt-comment__tag ptt-comment__tag--${tagClass}`}>{c.tag}</span>
                    <button
                      type="button"
                      aria-pressed={isFocusedUser}
                      className={`ptt-comment__user ptt-comment__user-btn${isFocusedUser ? ' is-active' : ''}`}
                      title={`只看 ${c.userId} 的推文`}
                      onClick={() => setFocusUser((cur) => (cur?.toLowerCase() === c.userId.toLowerCase() ? null : c.userId))}
                    >
                      {c.userId}
                      {isOp && <span className="ptt-comment__op">原PO</span>}
                    </button>
                    <span className="ptt-comment__text">
                      <CommentBodyText text={c.content} showImages={showImages} />
                    </span>
                    {displayTime && <span className="ptt-comment__time">{displayTime}</span>}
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
