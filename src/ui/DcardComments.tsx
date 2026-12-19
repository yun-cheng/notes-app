import { useEffect, useMemo, useRef, useState } from 'react';
import { splitLinks } from '../domain/content';
import { formatDcardLikeLabel } from '../domain/dcardParser';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { DcardComment, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import { summarizeDcardComments, type PttCommentsSummaryResponse } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { resolveInlineImageUrl } from './FeedReaderBody';
import { PickMenu, type PickItem } from './FilterPanel';
import { Icon } from './Icon';
import { useViewOnly } from './viewOnly';

export function isDcardArticleCard(card: NoteCard | TodoCard): boolean {
  return card.feed?.platform === 'dcard';
}

function CommentText({ text }: { text: string }) {
  const parts = useMemo(() => splitLinks(text), [text]);
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const images = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      if (!part.href) continue;
      const img = resolveInlineImageUrl(part.href);
      if (img && !seen.has(img)) {
        seen.add(img);
        out.push(img);
        if (out.length >= 3) break;
      }
    }
    return out;
  }, [parts]);

  const visibleImages = images.filter((src) => !broken.has(src));
  const renderedImageSet = new Set(visibleImages);
  const visibleParts = parts.filter((part) => {
    if (!part.href) return true;
    const img = resolveInlineImageUrl(part.href);
    return !(img && renderedImageSet.has(img));
  });
  const hasVisibleText = visibleParts.some((p) => p.text.trim().length > 0);

  return (
    <>
      {hasVisibleText && (
        <p className="feed-comment__body">
          {visibleParts.map((part, i) => {
            const href = part.href ? safeHttpHref(part.href) : null;
            return href ? (
              <a
                key={i}
                className="feed-comment__link"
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
        </p>
      )}
      {visibleImages.length > 0 && (
        <div className="feed-comment__media">
          {visibleImages.map((src) => (
            <a
              key={src}
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              className="feed-comment__thumb-link"
              onClick={(e) => e.stopPropagation()}
            >
              <img
                src={src}
                alt="Comment image"
                loading="lazy"
                referrerPolicy="no-referrer"
                className="feed-comment__thumb"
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
        </div>
      )}
    </>
  );
}

type DcardFilterMode = 'all' | 'popular' | 'host';

const FILTER_LABELS: Record<DcardFilterMode, string> = {
  all: 'All',
  popular: 'Popular',
  host: 'OP only',
};

const FILTER_SHOW_MIN = 6;

/**
 * Clean native-styled external comments panel for Dcard posts inside the Reader Sheet,
 * matching our app's `Comments.tsx` card design with optional dropdown filtering and AI summary.
 */
export function DcardComments({
  card,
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

  const viewOnly = useViewOnly();
  const homeVault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const comments: readonly DcardComment[] = card.feed?.dcardComments ?? [];
  const totalCount = Math.max(card.feed?.dcardCommentCount ?? 0, comments.length);
  const safePostUrl = card.feed?.url ? safeHttpHref(card.feed.url) : null;

  const [filterMode, setFilterMode] = useState<DcardFilterMode>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  useEffect(() => {
    setFilterMode('all');
    setSearchOpen(false);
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
    !viewOnly &&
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

  const filterItems = (): PickItem[] => {
    const out: PickItem[] = [
      { key: 'all', label: 'All comments', hint: String(comments.length), checked: filterMode === 'all', onPick: () => setFilterMode('all') },
    ];
    if (popularCount > 0) {
      out.push({ key: 'popular', label: 'Popular', hint: String(popularCount), checked: filterMode === 'popular', onPick: () => setFilterMode('popular') });
    }
    if (hostCount > 0) {
      out.push({ key: 'host', label: 'Author (OP)', hint: String(hostCount), checked: filterMode === 'host', onPick: () => setFilterMode('host') });
    }
    return out;
  };

  const showControls = comments.length >= FILTER_SHOW_MIN || filterMode !== 'all' || searchOpen;

  return (
    <section ref={rootRef} className="section comments feed-comments" aria-label="Comments">
      <div className="feed-comments__head">
        <h2>Comments{totalCount > 0 ? ` (${totalCount})` : ''}</h2>
        <div className="feed-comments__actions">
          {showControls && (
            <>
              <PickMenu
                name="Filter"
                label="Filter comments"
                title="Filter comments"
                value={filterMode !== 'all' ? FILTER_LABELS[filterMode] : undefined}
                items={filterItems}
              />
              <button
                type="button"
                className={`icon-btn${searchOpen ? ' is-active' : ''}`}
                aria-label="Search comments"
                aria-expanded={searchOpen}
                title="Search comments"
                onClick={() => {
                  setSearchOpen((v) => {
                    if (v) setQuery('');
                    return !v;
                  });
                }}
              >
                <Icon name="search" size={14} />
              </button>
            </>
          )}
          {canAiSummarize && (
            <button
              type="button"
              className="btn btn--quiet"
              disabled={summarizing}
              onClick={() => void handleSummarize()}
            >
              {summarizing ? 'Summarizing…' : 'Summarize'}
            </button>
          )}
        </div>
      </div>

      {searchOpen && (
        <input
          type="search"
          className="text-input feed-comments__search"
          placeholder="Search comments…"
          aria-label="Search comments"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (query) setQuery('');
              else setSearchOpen(false);
            }
          }}
        />
      )}

      {summaryError && (
        <p className="field-error" role="alert">
          {summaryError}
        </p>
      )}

      {summary && (
        <div className="feed-comments__summary" role="region" aria-label="AI comment summary">
          <div className="feed-comments__summary-head">
            <strong>Comment summary</strong>
            <span className="prose-note">{summary.commentCount} comments</span>
          </div>
          <p className="feed-comments__summary-text">{summary.summary}</p>
          {summary.highlights.length > 0 && (
            <ul className="feed-comments__summary-list">
              {summary.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}
          {summary.contrarian && (
            <p className="feed-comments__summary-contra">
              <strong>Different angle:</strong> {summary.contrarian}
            </p>
          )}
        </div>
      )}

      {comments.length === 0 ? (
        <p className="prose-note">
          This post has {totalCount} {totalCount === 1 ? 'comment' : 'comments'}.{' '}
          {safePostUrl ? (
            <a href={safePostUrl} target="_blank" rel="noopener noreferrer">
              Open original ↗
            </a>
          ) : (
            'Open the post tab with the browser extension to sync replies.'
          )}
        </p>
      ) : visible.length === 0 ? (
        <p className="prose-note">No matching comments.</p>
      ) : (
        <div className="feed-comments__list">
          {visible.map((c) => (
            <article key={c.floor} className="comment feed-comment">
              <header className="feed-comment__head">
                <span className="feed-comment__who">
                  <strong>{c.author}</strong>
                  {c.isHost && <span className="feed-comment__op">OP</span>}
                </span>
                {typeof c.likeCount === 'number' && c.likeCount > 0 && (
                  <span className="muted feed-comment__likes">♥ {formatDcardLikeLabel(c.likeCount)}</span>
                )}
              </header>
              <CommentText text={c.content} />
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
