import { useEffect, useMemo, useRef, useState } from 'react';
import { isFeedSpace, isVaultAdmin, normalizeFeedAuthorMatchKey, normalizeFeedMuteList, parseVaultChatSettings } from '../domain/chatSettings';
import { splitLinks } from '../domain/content';
import { formatDcardLikeLabel } from '../domain/dcardParser';
import { isGenericAnonymousAuthor } from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { DcardComment, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import { summarizeDcardComments, type PttCommentsSummaryResponse } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { useVaultSaver } from './AiAccessField';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { resolveInlineImageUrl } from './FeedReaderBody';
import { PickMenu, type PickItem } from './FilterPanel';
import { Icon } from './Icon';
import { useViewOnly } from './viewOnly';

export function isDcardArticleCard(card: NoteCard | TodoCard): boolean {
  return card.feed?.platform === 'dcard';
}

const stopBubblePropagation = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
  onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
  onContextMenu: (e: React.MouseEvent) => e.stopPropagation(),
};

function formatDcardCommentTime(ts?: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${min}`;
}

function CommentText({ text }: { text: string }) {
  const parts = useMemo(() => splitLinks(text), [text]);
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);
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
            <button
              key={src}
              type="button"
              className="feed-comment__thumb-link feed-comment__thumb-btn"
              aria-label="View comment photo"
              onClick={(e) => {
                e.stopPropagation();
                setViewingUrl(src);
              }}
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
            </button>
          ))}
        </div>
      )}
      {viewingUrl && (
        <FeedPhotoLightbox urls={visibleImages} startUrl={viewingUrl} onClose={() => setViewingUrl(null)} />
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

const INITIAL_VISIBLE_COMMENTS = 40;
const FILTER_SHOW_MIN = 6;

/**
 * Clean native-styled external comments panel for Dcard posts inside the Reader Sheet,
 * matching `PttComments.tsx` and `Comments.tsx` with `B{floor}` badges, clickable author filtering,
 * search, mute-author controls, inline photo lightbox, and Gemma 4 AI summary.
 */
export function DcardComments({
  card,
  defaultCollapsed = false,
  scrollIntoView = false,
  aiAvailable = true,
  onUsage,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  defaultCollapsed?: boolean;
  scrollIntoView?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const cardIdRef = useRef(card.id);
  const summarySeqRef = useRef(0);
  const summarizingRef = useRef(false);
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

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [filterMode, setFilterMode] = useState<DcardFilterMode>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [focusUser, setFocusUser] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [showMutedComments, setShowMutedComments] = useState(false);

  useEffect(() => {
    summarySeqRef.current++;
    summarizingRef.current = false;
    setCollapsed(defaultCollapsed);
    setFilterMode('all');
    setSearchOpen(false);
    setQuery('');
    setFocusUser(null);
    setShowAll(false);
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
    setShowMutedComments(false);
  }, [card.id, defaultCollapsed]);

  useEffect(() => {
    if (!scrollIntoView || collapsed) return;
    const raf = requestAnimationFrame(() => {
      rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(raf);
  }, [scrollIntoView, collapsed, card.id]);

  const saveVault = useVaultSaver();

  const mutedAuthorKeys = useMemo(() => {
    const set = new Set<string>();
    for (const a of homeVault?.chat?.feed?.mutedAuthors ?? []) {
      const k = normalizeFeedAuthorMatchKey(a);
      if (k) set.add(k);
    }
    return set;
  }, [homeVault?.chat?.feed?.mutedAuthors]);

  const canMuteCommenter = !viewOnly && !!homeVault && isFeedSpace(homeVault) && isVaultAdmin(homeVault.role);
  const muteCommenter = (authorName: string) => {
    const clean = authorName.trim();
    if (!homeVault || !clean || isGenericAnonymousAuthor(clean) || !canMuteCommenter) return;
    const prev = homeVault.chat?.feed ?? {};
    const nextAuthors = normalizeFeedMuteList([...(prev.mutedAuthors ?? []), clean], { stripLeadingAt: true });
    const nextChat = parseVaultChatSettings({ ...(homeVault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    if (focusUser?.toLowerCase() === clean.toLowerCase()) setFocusUser(null);
    void saveVault(homeVault.id, { chat: nextChat }, `Hid comments & posts from ${clean}`);
  };

  const popularCount = useMemo(() => comments.filter((c) => (c.likeCount ?? 0) >= 5).length, [comments]);
  const hostCount = useMemo(() => comments.filter((c) => c.isHost).length, [comments]);

  const { filtered, mutedHiddenCount } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const floorQuery = q.match(/^#?b?(\d+)$/i)?.[1];
    let hidden = 0;
    const list = comments.filter((c) => {
      if (
        mutedAuthorKeys.size > 0 &&
        !showMutedComments &&
        !isGenericAnonymousAuthor(c.author) &&
        mutedAuthorKeys.has(normalizeFeedAuthorMatchKey(c.author))
      ) {
        hidden++;
        return false;
      }
      if (filterMode === 'popular' && (c.likeCount ?? 0) < 5) return false;
      if (filterMode === 'host' && !c.isHost) return false;
      if (focusUser && c.author.trim().toLowerCase() !== focusUser.toLowerCase()) return false;
      if (q) {
        if (floorQuery && String(c.floor) === floorQuery) return true;
        return c.author.toLowerCase().includes(q) || c.content.toLowerCase().includes(q);
      }
      return true;
    });
    return { filtered: list, mutedHiddenCount: hidden };
  }, [comments, mutedAuthorKeys, showMutedComments, filterMode, focusUser, query]);

  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE_COMMENTS);
  const hiddenCount = Math.max(0, filtered.length - visible.length);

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
    if (summarizingRef.current || !canAiSummarize) return;
    summarizingRef.current = true;
    const targetCardId = card.id;
    const seq = ++summarySeqRef.current;
    setSummarizing(true);
    setSummaryError(null);
    try {
      const res = await summarizeDcardComments(targetCardId);
      if (!mountedRef.current || cardIdRef.current !== targetCardId || seq !== summarySeqRef.current) return;
      setSummary(res);
      if (res.usage && onUsage) onUsage(res.usage);
    } catch (err) {
      if (mountedRef.current && cardIdRef.current === targetCardId && seq === summarySeqRef.current) {
        setSummaryError(err instanceof Error ? err.message : 'Could not summarize comments.');
      }
    } finally {
      if (seq === summarySeqRef.current) {
        summarizingRef.current = false;
        if (mountedRef.current && cardIdRef.current === targetCardId) setSummarizing(false);
      }
    }
  };

  if (!comments.length && totalCount === 0 && !safePostUrl) return null;

  if (collapsed) {
    return (
      <section className="section comments feed-comments" aria-label="Comments" {...stopBubblePropagation}>
        <div className="feed-comments__head">
          <h2>Comments{totalCount > 0 ? ` (${totalCount})` : ''}</h2>
          <button
            type="button"
            aria-expanded={false}
            className="btn btn--quiet"
            onClick={() => setCollapsed(false)}
          >
            Show comments
          </button>
        </div>
      </section>
    );
  }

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
    <section ref={rootRef} className="section comments feed-comments" aria-label="Comments" {...stopBubblePropagation}>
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

      {focusUser && (
        <div className="feed-comments__active-filter">
          <button type="button" className="chip filter-chip is-set" onClick={() => setFocusUser(null)}>
            Author: {focusUser} ×
          </button>
        </div>
      )}

      {searchOpen && (
        <input
          type="search"
          className="text-input feed-comments__search"
          placeholder="Search comments, author, or B5…"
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
            <span className="prose-note">
              {summary.commentCount} comments
              {summary.usage ? ` · AI ${summary.usage.used}/${summary.usage.limit}` : ''}
            </span>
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
          {totalCount > 0 ? `This post has ${totalCount} ${totalCount === 1 ? 'comment' : 'comments'}. ` : 'No synced comments yet. '}
          {safePostUrl ? (
            <>
              <a href={safePostUrl} target="_blank" rel="noopener noreferrer">
                Open original ↗
              </a>{' '}
              with the browser extension to capture replies.
            </>
          ) : (
            'Open the post tab with the browser extension to sync replies.'
          )}
        </p>
      ) : filtered.length === 0 && mutedHiddenCount === 0 ? (
        <p className="prose-note">No matching comments.</p>
      ) : (
        <>
          <div className="feed-comments__list">
            {visible.map((c) => {
              const isAnon = isGenericAnonymousAuthor(c.author);
              const isFocusedUser = !isAnon && !!focusUser && c.author.trim().toLowerCase() === focusUser.toLowerCase();
              const displayTime = formatDcardCommentTime(c.createdAt);
              return (
                <article key={c.floor} className="comment feed-comment">
                  <header className="feed-comment__head">
                    <span className="feed-comment__who">
                      <span className="feed-comment__floor">B{c.floor}</span>
                      {isAnon ? (
                        <span className="feed-comment__author feed-comment__author--static">{c.author}</span>
                      ) : (
                        <button
                          type="button"
                          aria-pressed={isFocusedUser}
                          className="feed-comment__author"
                          title={`Show only comments by ${c.author}`}
                          onClick={() =>
                            setFocusUser((cur) => (cur?.toLowerCase() === c.author.trim().toLowerCase() ? null : c.author.trim()))
                          }
                        >
                          {c.author}
                        </button>
                      )}
                      {c.isHost && <span className="feed-comment__op">OP</span>}
                    </span>
                    <span className="feed-comment__right">
                      {typeof c.likeCount === 'number' && c.likeCount > 0 && (
                        <span className="muted feed-comment__likes">♥ {formatDcardLikeLabel(c.likeCount)}</span>
                      )}
                      {displayTime && <span className="muted feed-comment__time">{displayTime}</span>}
                      {canMuteCommenter && !isAnon && !mutedAuthorKeys.has(normalizeFeedAuthorMatchKey(c.author)) && (
                        <button
                          type="button"
                          className="feed-comment__hide"
                          aria-label={`Hide ${c.author}`}
                          title={`Hide comments & posts from ${c.author}`}
                          onClick={() => muteCommenter(c.author)}
                        >
                          <Icon name="hide" size={12} />
                        </button>
                      )}
                    </span>
                  </header>
                  <CommentText text={c.content} />
                </article>
              );
            })}
          </div>
          {hiddenCount > 0 && (
            <button type="button" className="btn btn--quiet feed-comments__more" onClick={() => setShowAll(true)}>
              Show all {filtered.length} comments ({hiddenCount} more)
            </button>
          )}
          {mutedHiddenCount > 0 && (
            <p className="prose-note feed-comments__muted-note">
              {mutedHiddenCount} {mutedHiddenCount === 1 ? 'comment' : 'comments'} hidden from muted authors ·{' '}
              <button type="button" className="feed-comments__muted-btn" onClick={() => setShowMutedComments(true)}>
                Show
              </button>
            </p>
          )}
        </>
      )}
    </section>
  );
}
