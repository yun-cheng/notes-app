import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { isFeedSpace, isVaultAdmin, normalizeFeedAuthorMatchKey, normalizeFeedMuteList, parseVaultChatSettings } from '../domain/chatSettings';
import { splitLinks } from '../domain/content';
import {
  feedAvatarInitial,
  formatPttCommentTime,
  mergePttComments,
  parseYouTubeEmbed,
  type YouTubeEmbedInfo,
} from '../domain/feedDisplay';
import { shouldAutoSummarizeComments } from '../domain/feedDigest';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import {
  extractPttAuthorId,
  extractPttCommentMedia,
  formatPttPushLabel,
  normalizePttSeriesKey,
  parsePttArticleUrl,
} from '../domain/pttParser';
import { senderColor } from '../domain/senderColor';
import { parseShortMediaLink, type ParsedShortMediaLink } from '../domain/shortMediaLink';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import {
  fetchPttComments,
  getRequestAccount,
  summarizePttComments,
  type PttCommentsResponse,
  type PttCommentsSummaryResponse,
} from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { useVaultSaver } from './AiAccessField';
import { ContextMenu, Item, Shield, type Point } from './EntryMenu';
import { setLiveFeedCommentCount } from './feedCommentCounts';
import {
  clearCachedCommentSummaryForCard,
  clearCachedPttCommentsForCard,
  commentSummaryCacheKey,
  getCachedCommentSummary,
  getCachedPttComments,
  isCachedPttCommentsFresh,
  isVaultFeedCommentsCacheEligible,
  putCachedCommentSummary,
  putCachedPttComments,
} from './feedCommentsCache';
import { useFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { jumpToFeedCommentsInstant } from './feedSpaceSession';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { resolveInlineImageUrl } from './FeedReaderBody';
import { FeedYouTubeEmbed } from './FeedYouTubeEmbed';
import { ShortMediaLinkCard } from './ShortMediaLinkCard';
import { canProxyFeedImageForVault, useFeedImageSrc } from './useFeedImageSrc';
import { PickMenu, type PickItem } from './FilterPanel';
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
    <span className={`ptt-push-badge ptt-push-badge--${tone}`} title={`Activity: ${text}`}>
      {text}
    </span>
  );
}

function PttCommentThumb({
  src,
  allowHttpProxy = false,
  onOpen,
  onBroken,
}: {
  src: string;
  allowHttpProxy?: boolean;
  onOpen: (src: string) => void;
  onBroken: (src: string) => void;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src, { allowHttpProxy });
  useEffect(() => {
    if (broken) onBroken(src);
  }, [broken, src, onBroken]);
  if (broken || !displaySrc) return null;
  return (
    <button
      type="button"
      className="feed-comment__thumb-link feed-comment__thumb-btn"
      aria-label="View comment photo"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(src);
      }}
    >
      <img
        src={displaySrc}
        alt="Comment image"
        loading="lazy"
        referrerPolicy="no-referrer"
        className="feed-comment__thumb"
        onError={onError}
      />
    </button>
  );
}

function CommentBodyText({
  text,
  postCreatedAt,
  autoLoadShortMedia = false,
  allowHttpProxy = false,
}: {
  text: string;
  postCreatedAt?: number;
  autoLoadShortMedia?: boolean;
  allowHttpProxy?: boolean;
}) {
  const parts = useMemo(() => splitLinks(text), [text]);
  const media = useMemo(() => extractPttCommentMedia(text), [text]);
  const { videos, shortMedia } = useMemo(() => {
    const out: YouTubeEmbedInfo[] = [];
    const seen = new Set<string>();
    const shorts: ParsedShortMediaLink[] = [];
    const seenShorts = new Set<string>();
    for (const part of parts) {
      if (!part.href) continue;
      const yt = parseYouTubeEmbed(part.href);
      if (yt && !seen.has(yt.videoId) && out.length < 2) {
        seen.add(yt.videoId);
        out.push(yt);
        continue;
      }
      const sm = parseShortMediaLink(part.href);
      if (sm && !seenShorts.has(sm.canonicalUrl) && shorts.length < 8) {
        seenShorts.add(sm.canonicalUrl);
        shorts.push(sm);
      }
    }
    return { videos: out, shortMedia: shorts };
  }, [parts]);
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);

  useEffect(() => {
    setBroken(new Set());
    setViewingUrl(null);
  }, [text]);

  const visibleImages = media.images.filter((src) => !broken.has(src));
  const renderedImageSet = new Set(visibleImages);
  const renderedVidIds = new Set(videos.map((v) => v.videoId));
  const renderedShortUrls = new Set(shortMedia.map((s) => s.canonicalUrl));

  const visibleParts = parts.filter((part) => {
    if (!part.href) return true;
    const imgSrc = resolveInlineImageUrl(part.href);
    // Hide the raw image URL when its inline thumbnail is rendered below (if the image fails, the link stays).
    if (imgSrc && renderedImageSet.has(imgSrc)) return false;
    const yt = parseYouTubeEmbed(part.href);
    if (yt && renderedVidIds.has(yt.videoId)) return false;
    const sm = parseShortMediaLink(part.href);
    if (sm && renderedShortUrls.has(sm.canonicalUrl)) return false;
    return true;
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
            <PttCommentThumb
              key={src}
              src={src}
              allowHttpProxy={allowHttpProxy}
              onOpen={setViewingUrl}
              onBroken={(u) =>
                setBroken((cur) => {
                  if (cur.has(u)) return cur;
                  const next = new Set(cur);
                  next.add(u);
                  return next;
                })
              }
            />
          ))}
        </div>
      )}
      {videos.length > 0 && (
        <div className="feed-comment__embeds">
          {videos.map((yt) => (
            <FeedYouTubeEmbed key={yt.videoId} embed={yt} compact />
          ))}
        </div>
      )}
      {shortMedia.length > 0 && (
        <div className="feed-comment__embeds">
          {shortMedia.map((sm) => (
            <ShortMediaLinkCard
              key={sm.canonicalUrl}
              link={sm}
              postCreatedAt={postCreatedAt}
              compact
              allowServerPreview={autoLoadShortMedia}
              autoLoad={autoLoadShortMedia}
            />
          ))}
        </div>
      )}
      {viewingUrl && (
        <FeedPhotoLightbox urls={visibleImages} startUrl={viewingUrl} allowHttpProxy={allowHttpProxy} onClose={() => setViewingUrl(null)} />
      )}
    </>
  );
}

const EXPLICIT_FLOOR_JUMP_RE = /^(?:#(\d{1,5})|(\d{1,5})[fF樓])$/;
const BARE_DIGITS_RE = /^\d{1,5}$/;

const stopBubblePropagation = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
  onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
};

/** Related thread navigator (`Re:` / `Fw:` series) shown subtly inside the Reader Sheet when sibling posts exist. */
export function PttSeriesNav({
  card,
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
    <div className="feed-series" {...stopBubblePropagation}>
      <button
        type="button"
        className={`feed-series__toggle${expanded ? ' is-open' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="feed-series__label">
          <Icon name="link" size={13} />
          <span>
            Related posts ({currentIdx + 1}/{siblings.length})
          </span>
        </span>
        <span className="feed-series__chevron">{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <ol className="feed-series__list">
          {siblings.map((sib, idx) => {
            const isCurrent = sib.id === card.id;
            return (
              <li key={sib.id} className={`feed-series__item${isCurrent ? ' is-current' : ''}`}>
                <button
                  type="button"
                  className="feed-series__btn"
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => {
                    if (!isCurrent) void navigate(cardPath(sib), { state: sheetState(location, sib) });
                  }}
                >
                  <span className="feed-series__num">{idx + 1}.</span>
                  <span className="feed-series__title">{sib.title || '(Untitled)'}</span>
                  {sib.feed?.author && (
                    <span className="feed-series__author">{extractPttAuthorId(sib.feed.author)}</span>
                  )}
                  {isCurrent && <span className="feed-comment__op">Current</span>}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

type CommentFilter = 'all' | 'up' | 'down' | 'op';

const INITIAL_VISIBLE_COMMENTS = 80;
const FILTER_SHOW_MIN = 6;

const FILTER_LABELS: Record<CommentFilter, string> = {
  all: 'All',
  up: 'Upvoted',
  down: 'Downvoted',
  op: 'OP only',
};

const pttResponseTotalComments = (res: PttCommentsResponse): number =>
  Math.max(res.comments.length, res.pushCount + res.booCount + res.arrowCount);

export function PttComments({
  card,
  aiAvailable = true,
  onUsage,
  defaultCollapsed = false,
  scrollIntoView = false,
  autoLoadShortMedia = false,
  refreshSeq = 0,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
  defaultCollapsed?: boolean;
  scrollIntoView?: boolean;
  autoLoadShortMedia?: boolean;
  refreshSeq?: number;
}) {
  const { accountId, keyring } = useServices();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const viewOnly = useViewOnly();
  const saveVault = useVaultSaver();
  const spaceSummaryLang = vault?.chat?.feed?.summaryLang ?? '';
  const cloudAiAllowed =
    !viewOnly &&
    aiAvailable &&
    !!vault &&
    !vault.encryption &&
    vault.lock !== 'pin' &&
    !vault.pin &&
    !vault.hidden &&
    !vault.members_need_pin &&
    !vault.withheld &&
    vaultAllowsCloudTranslate(vault);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const autoSummarizePrefs = useFeedAutoSummarizePrefs(cloudAiAllowed && !collapsed);
  const summaryLangKey = commentSummaryCacheKey(spaceSummaryLang, autoSummarizePrefs?.lang ?? '');
  const cacheEligible = isVaultFeedCommentsCacheEligible(vault) && !keyring.isEncrypted(card.vaultId);
  const summaryCacheEligible = cacheEligible && cloudAiAllowed;
  const initialCachedComments = useMemo(
    () => (cacheEligible ? getCachedPttComments(accountId, card.id) : null),
    // Initializer snapshot only; transitions on card.id / accountId hydrate synchronously in effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialCachedSummary = useMemo(
    () => (summaryCacheEligible ? getCachedCommentSummary(accountId, card.id, summaryLangKey) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [peekedBlocked, setPeekedBlocked] = useState<Set<string>>(() => new Set());
  const [commentMenu, setCommentMenu] = useState<{ key: string; author: string; blocked: boolean; at: Point } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const sectionRef = useRef<HTMLElement | null>(null);
  const [data, setData] = useState<PttCommentsResponse | null>(() => initialCachedComments?.data ?? null);
  const [loading, setLoading] = useState(() => !defaultCollapsed && !initialCachedComments);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CommentFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedUser, setHighlightedUser] = useState<string | null>(null);
  const [focusUser, setFocusUser] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(() => initialCachedSummary);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const summarySeqRef = useRef(0);
  const summarizingRef = useRef(false);
  const autoSummarizedForRef = useRef<string | null>(initialCachedSummary ? card.id : null);
  const cacheEligibleRef = useRef(cacheEligible);
  cacheEligibleRef.current = cacheEligible;
  const summaryCacheEligibleRef = useRef(summaryCacheEligible);
  summaryCacheEligibleRef.current = summaryCacheEligible;
  const summaryLangKeyRef = useRef(summaryLangKey);
  summaryLangKeyRef.current = summaryLangKey;

  useEffect(() => {
    mountedRef.current = true;
    const timer = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, []);

  const load = useCallback(
    async (refresh = false, opts: { silent?: boolean } = {}) => {
      const seq = ++reqSeqRef.current;
      const targetAccountId = accountId;
      const targetCardId = card.id;
      const targetVaultId = card.vaultId;
      if (refresh) {
        clearCachedPttCommentsForCard(targetAccountId, targetCardId);
        clearCachedCommentSummaryForCard(targetAccountId, targetCardId);
        setRefreshing(true);
        summarySeqRef.current++;
        summarizingRef.current = false;
        setSummarizing(false);
        setSummary(null);
        setSummaryError(null);
      } else if (!opts.silent) {
        setLoading(true);
        setRefreshing(false);
      }
      setError(null);
      try {
        const res = await fetchPttComments(targetCardId, refresh);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() && getRequestAccount() !== targetAccountId) return;
        setData(res);
        setNowTick(Date.now());
        setLiveFeedCommentCount(targetCardId, pttResponseTotalComments(res));
        if (cacheEligibleRef.current) {
          putCachedPttComments(targetAccountId, targetCardId, targetVaultId, res);
        }
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (!opts.silent) {
          setError(err instanceof Error ? err.message : 'Could not load comments.');
        }
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [accountId, card.id, card.vaultId],
  );

  useEffect(() => {
    reqSeqRef.current++;
    summarySeqRef.current++;
    summarizingRef.current = false;
    const cached = cacheEligibleRef.current ? getCachedPttComments(accountId, card.id) : null;
    const cachedSum = summaryCacheEligibleRef.current
      ? getCachedCommentSummary(accountId, card.id, summaryLangKeyRef.current)
      : null;
    setCollapsed(defaultCollapsed);
    setData(cached?.data ?? null);
    setLoading(!defaultCollapsed && !cached);
    setRefreshing(false);
    setError(null);
    setSummary(cachedSum);
    setSummarizing(false);
    setSummaryError(null);
    autoSummarizedForRef.current = cachedSum ? card.id : null;
    setFilter('all');
    setSearchOpen(false);
    setSearchQuery('');
    setHighlightedUser(null);
    setFocusUser(null);
    setShowAll(false);
    setPeekedBlocked(new Set());
    setCommentMenu(null);
    if (!defaultCollapsed) {
      if (!cached) {
        void load(false);
      } else if (!isCachedPttCommentsFresh(cached)) {
        // Stale cache paints immediately without a loading skeleton, then refreshes quietly in the background.
        void load(false, { silent: true });
      }
    }
  }, [accountId, card.id, defaultCollapsed, load]);

  const lastRefreshSeqRef = useRef(refreshSeq);
  useEffect(() => {
    if (refreshSeq <= 0 || refreshSeq === lastRefreshSeqRef.current) return;
    lastRefreshSeqRef.current = refreshSeq;
    clearCachedPttCommentsForCard(accountId, card.id);
    clearCachedCommentSummaryForCard(accountId, card.id);
    summarySeqRef.current++;
    summarizingRef.current = false;
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
    autoSummarizedForRef.current = null;
    setCollapsed(false);
    // Uses the freshly populated server cache from `refetchFeedCard` instead of double-fetching www.ptt.cc.
    void load(false);
  }, [accountId, card.id, refreshSeq, load]);

  const prevSummaryLangKeyRef = useRef(summaryLangKey);
  useEffect(() => {
    if (prevSummaryLangKeyRef.current === summaryLangKey) return;
    prevSummaryLangKeyRef.current = summaryLangKey;
    clearCachedCommentSummaryForCard(accountId, card.id);
    summarySeqRef.current++;
    summarizingRef.current = false;
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
    autoSummarizedForRef.current = null;
  }, [accountId, card.id, summaryLangKey]);

  useEffect(() => {
    if (cloudAiAllowed) return;
    summarySeqRef.current++;
    summarizingRef.current = false;
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
  }, [cloudAiAllowed]);

  const scrolledForRef = useRef<string | null>(null);
  const userScrolledRef = useRef(false);
  useEffect(() => {
    userScrolledRef.current = false;
    if (!scrollIntoView) return;
    const scroller = sectionRef.current?.closest<HTMLElement>('.feed-post-page');
    if (!scroller) return;
    const markUserScroll = () => {
      userScrolledRef.current = true;
    };
    scroller.addEventListener('wheel', markUserScroll, { passive: true, once: true });
    scroller.addEventListener('touchstart', markUserScroll, { passive: true, once: true });
    return () => {
      scroller.removeEventListener('wheel', markUserScroll);
      scroller.removeEventListener('touchstart', markUserScroll);
    };
  }, [card.id, scrollIntoView]);

  useLayoutEffect(() => {
    if (!scrollIntoView || collapsed || loading || scrolledForRef.current === card.id || userScrolledRef.current) return;
    scrolledForRef.current = card.id;
    jumpToFeedCommentsInstant(sectionRef.current);
  }, [scrollIntoView, collapsed, loading, card.id]);

  const authorId = useMemo(
    () => (data?.authorId || extractPttAuthorId(card.feed?.author ?? '')).toLowerCase(),
    [data?.authorId, card.feed?.author],
  );

  const mergedComments = useMemo(
    () =>
      mergePttComments(data?.comments ?? [], {
        postCreatedAt: data?.publishedAt || card.createdAt,
        now: data?.fetchedAt || undefined,
      }),
    [data?.comments, data?.publishedAt, data?.fetchedAt, card.createdAt],
  );

  const opCount = useMemo(
    () => (authorId ? mergedComments.filter((c) => c.userId.toLowerCase() === authorId).length : 0),
    [mergedComments, authorId],
  );

  const mutedAuthorKeys = useMemo(() => {
    const set = new Set<string>();
    for (const a of vault?.chat?.feed?.mutedAuthors ?? []) {
      const k = normalizeFeedAuthorMatchKey(a);
      if (k) set.add(k);
    }
    return set;
  }, [vault?.chat?.feed?.mutedAuthors]);

  const canMuteCommenter = !viewOnly && !!vault && isFeedSpace(vault) && isVaultAdmin(vault.role);
  const prunePeekedForAuthor = (authorKey: string) => {
    if (!authorKey) return;
    setPeekedBlocked((cur) => {
      if (!cur.size) return cur;
      let changed = false;
      const next = new Set(cur);
      for (const c of mergedComments) {
        if (normalizeFeedAuthorMatchKey(c.userId) === authorKey) {
          if (next.delete(c.key)) changed = true;
        }
      }
      return changed ? next : cur;
    });
  };
  const blockCommenter = (userId: string) => {
    const clean = userId.trim();
    const cleanKey = normalizeFeedAuthorMatchKey(clean);
    if (!vault || !clean || !cleanKey || !canMuteCommenter) return;
    const prev = vault.chat?.feed ?? {};
    const nextAuthors = normalizeFeedMuteList([...(prev.mutedAuthors ?? []), clean], { stripLeadingAt: true });
    const nextChat = parseVaultChatSettings({ ...(vault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    if (focusUser && normalizeFeedAuthorMatchKey(focusUser) === cleanKey) setFocusUser(null);
    if (highlightedUser && normalizeFeedAuthorMatchKey(highlightedUser) === cleanKey) setHighlightedUser(null);
    prunePeekedForAuthor(cleanKey);
    void saveVault(vault.id, { chat: nextChat }, `Blocked ${clean}`);
  };
  const unblockCommenter = (userId: string) => {
    const cleanKey = normalizeFeedAuthorMatchKey(userId);
    if (!vault || !cleanKey || !canMuteCommenter) return;
    const prev = vault.chat?.feed ?? {};
    const nextAuthors = (prev.mutedAuthors ?? []).filter((a) => normalizeFeedAuthorMatchKey(a) !== cleanKey);
    const nextChat = parseVaultChatSettings({ ...(vault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    prunePeekedForAuthor(cleanKey);
    void saveVault(vault.id, { chat: nextChat }, `Unblocked ${userId.trim()}`);
  };
  const togglePeekBlocked = (key: string) => {
    setPeekedBlocked((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const openCommentMenu = (e: React.MouseEvent<HTMLButtonElement>, key: string, author: string, blocked: boolean) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setCommentMenu({ key, author, blocked, at: { x: r.right, y: r.bottom + 4 } });
  };

  const filtered = useMemo(() => {
    let list = mergedComments;
    if (filter === 'up') list = list.filter((c) => c.tag === '推');
    else if (filter === 'down') list = list.filter((c) => c.tag === '噓');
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
        list = list.filter((c) => c.floor <= targetFloor && targetFloor <= c.endFloor);
      } else if (BARE_DIGITS_RE.test(q)) {
        const targetFloor = Number(q);
        list = list.filter(
          (c) =>
            (c.floor <= targetFloor && targetFloor <= c.endFloor) ||
            (!mutedAuthorKeys.has(normalizeFeedAuthorMatchKey(c.userId)) &&
              (c.content.includes(q) || c.userId.includes(q))),
        );
      } else {
        const low = q.toLowerCase();
        list = list.filter(
          (c) =>
            !mutedAuthorKeys.has(normalizeFeedAuthorMatchKey(c.userId)) &&
            (c.content.toLowerCase().includes(low) || c.userId.toLowerCase().includes(low)),
        );
      }
    }
    return list;
  }, [mergedComments, mutedAuthorKeys, filter, authorId, focusUser, searchQuery]);

  const visible = showAll ? filtered : filtered.slice(0, INITIAL_VISIBLE_COMMENTS);
  const hiddenCount = Math.max(0, filtered.length - visible.length);
  const highlightedLow = highlightedUser?.toLowerCase() ?? '';
  const toggleHighlightUser = (user: string) => {
    setHighlightedUser((cur) => (cur?.toLowerCase() === user.toLowerCase() ? null : user));
  };
  const allowHttpProxy = canProxyFeedImageForVault(vault, keyring.isEncrypted(card.vaultId));
  const canSummarize = cloudAiAllowed && !summarizing && !loading && !refreshing && data !== null && data.comments.length > 0;

  const handleSummarize = useCallback(
    async (force = false) => {
      if (viewOnly || !cloudAiAllowed || summarizingRef.current || loading || refreshing || !data || data.comments.length === 0) {
        return;
      }
      summarizingRef.current = true;
      autoSummarizedForRef.current = card.id;
      const targetAccountId = accountId;
      const targetLangKey = summaryLangKeyRef.current;
      const seq = ++summarySeqRef.current;
      setSummarizing(true);
      setSummaryError(null);
      try {
        const res = await summarizePttComments(card.id, force ? { force: true } : undefined);
        if (!mountedRef.current || seq !== summarySeqRef.current) return;
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() && getRequestAccount() !== targetAccountId) return;
        setSummary(res);
        if (summaryCacheEligibleRef.current && summaryLangKeyRef.current === targetLangKey) {
          putCachedCommentSummary(targetAccountId, card.id, card.vaultId, targetLangKey, res);
        }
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
    },
    [accountId, viewOnly, cloudAiAllowed, loading, refreshing, data, card.id, card.vaultId, onUsage],
  );

  useEffect(() => {
    if (
      collapsed ||
      loading ||
      refreshing ||
      summarizing ||
      summary ||
      !data ||
      autoSummarizedForRef.current === card.id
    ) {
      return;
    }
    if (!shouldAutoSummarizeComments(autoSummarizePrefs, card.feed, data.comments.length)) return;
    // Defer via a cancellable macrotask so React `<StrictMode>` simulated unmount cancels mount #1 before firing a duplicate request.
    const timer = window.setTimeout(() => {
      if (!mountedRef.current || autoSummarizedForRef.current === card.id) return;
      void handleSummarize(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [collapsed, loading, refreshing, summarizing, summary, data, card.id, card.feed, autoSummarizePrefs, handleSummarize]);

  const filterItems = (): PickItem[] => {
    const total = data ? pttResponseTotalComments(data) : 0;
    const out: PickItem[] = [
      { key: 'all', label: 'All comments', hint: String(total), checked: filter === 'all', onPick: () => setFilter('all') },
      { key: 'up', label: 'Upvoted (↑)', hint: String(data?.pushCount ?? 0), checked: filter === 'up', onPick: () => setFilter('up') },
      { key: 'down', label: 'Downvoted (↓)', hint: String(data?.booCount ?? 0), checked: filter === 'down', onPick: () => setFilter('down') },
    ];
    if (authorId) {
      out.push({ key: 'op', label: 'Author (OP)', hint: String(opCount), checked: filter === 'op', onPick: () => setFilter('op') });
    }
    return out;
  };

  if (collapsed) {
    const count = card.feed?.pttCommentCount;
    return (
      <section className="section comments feed-comments" aria-label="Comments" {...stopBubblePropagation}>
        <div className="feed-comments__head">
          <h2>Comments{typeof count === 'number' && count > 0 ? ` (${count})` : ''}</h2>
          <button
            type="button"
            aria-expanded={false}
            className="btn btn--quiet"
            onClick={() => {
              setCollapsed(false);
              const cached = cacheEligibleRef.current ? getCachedPttComments(accountId, card.id) : null;
              const cachedSum = summaryCacheEligibleRef.current
                ? getCachedCommentSummary(accountId, card.id, summaryLangKeyRef.current)
                : null;
              if (cached) {
                setData(cached.data);
                setLoading(false);
                if (cachedSum) {
                  setSummary(cachedSum);
                  autoSummarizedForRef.current = card.id;
                }
                if (!isCachedPttCommentsFresh(cached)) void load(false, { silent: true });
              } else {
                void load(false);
              }
            }}
          >
            Show comments
          </button>
        </div>
      </section>
    );
  }

  const showControls = (data?.comments.length ?? 0) >= FILTER_SHOW_MIN || filter !== 'all' || searchOpen;
  const displayCount = data ? pttResponseTotalComments(data) : (card.feed?.pttCommentCount ?? 0);

  return (
    <section
      ref={sectionRef}
      className="section comments feed-comments"
      aria-label="Comments"
      {...stopBubblePropagation}
    >
      <div className="feed-comments__head">
        <h2>Comments{displayCount > 0 ? ` (${displayCount})` : ''}</h2>
        <div className="feed-comments__actions">
          {showControls && (
            <>
              <PickMenu
                name="Filter"
                label="Filter comments"
                title="Filter comments"
                value={filter !== 'all' ? FILTER_LABELS[filter] : undefined}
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
                    if (v) setSearchQuery('');
                    return !v;
                  });
                }}
              >
                <Icon name="search" size={14} />
              </button>
            </>
          )}
          {cloudAiAllowed && (
            <button
              type="button"
              className="btn btn--quiet"
              disabled={!canSummarize}
              onClick={() => void handleSummarize()}
            >
              <Icon name="sparkle" size={14} />
              <span>{summarizing ? 'Summarizing…' : 'Summarize'}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn--quiet"
            disabled={loading || refreshing}
            onClick={() => void load(true)}
          >
            <Icon name="sync" size={14} />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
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
          aria-label="Search comments"
          placeholder="Search comments or author…"
          autoFocus
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (searchQuery) setSearchQuery('');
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
            <span className="feed-comments__summary-meta">
              <span className="prose-note">
                {summary.commentCount} comments
                {summary.cached ? ' · Cached' : ''}
                {` · AI ${summary.usage.used}/${summary.usage.limit}`}
              </span>
              {cloudAiAllowed && (
                <button
                  type="button"
                  className="btn btn--quiet feed-comments__summary-refresh"
                  aria-label="Refresh comment summary"
                  disabled={!canSummarize}
                  title="Regenerate fresh comment summary"
                  onClick={() => void handleSummarize(true)}
                >
                  <Icon name="sync" size={13} />
                  <span>Refresh</span>
                </button>
              )}
            </span>
          </div>
          <p className="feed-comments__summary-text">{summary.summary}</p>
          {summary.highlights.length > 0 && (
            <ul className="feed-comments__summary-list">
              {summary.highlights.map((item, idx) => (
                <li key={idx}>{item}</li>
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

      {loading || (!data && refreshing) ? (
        <div className="feed-comments__skeleton" role="status" aria-label="Loading comments">
          <p className="prose-note">Loading comments…</p>
          {[0, 1, 2].map((i) => (
            <div key={i} className="feed-comment feed-comment--skeleton" aria-hidden="true">
              <span className="feed-comment__avatar feed-comment__skeleton-dot" />
              <div className="feed-comment__main">
                <span className="feed-comment__skeleton-bar feed-comment__skeleton-bar--short" />
                <span className="feed-comment__skeleton-bar" />
              </div>
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="feed-comments__error-row">
          <span className="field-error" role="alert">
            {error}
          </span>
          <button type="button" className="btn btn--quiet" onClick={() => void load(true)}>
            Retry
          </button>
        </div>
      ) : !data || data.comments.length === 0 ? (
        <p className="prose-note">No comments yet.</p>
      ) : filtered.length === 0 ? (
        <p className="prose-note">No matching comments.</p>
      ) : (
        <>
          <div className="feed-comments__list">
            {visible.map((c) => {
              const commentKey = c.key;
              const isBlocked = mutedAuthorKeys.has(normalizeFeedAuthorMatchKey(c.userId));
              const isPeeked = isBlocked && peekedBlocked.has(commentKey);
              if (isBlocked && !isPeeked) {
                return (
                  <article key={commentKey} className="feed-comment feed-comment--blocked">
                    <span className="feed-comment__avatar feed-comment__avatar--blocked" aria-hidden="true">
                      <Icon name="hide" size={13} />
                    </span>
                    <div className="feed-comment__main feed-comment__blocked-row">
                      <span className="feed-comment__blocked-text">This comment is blocked</span>
                      <button
                        type="button"
                        className="feed-comment__blocked-toggle"
                        onClick={() => togglePeekBlocked(commentKey)}
                      >
                        Show
                      </button>
                      {canMuteCommenter && (
                        <button
                          type="button"
                          className="icon-btn feed-comment__more"
                          aria-label={`Comment actions for ${c.userId}`}
                          aria-haspopup="menu"
                          title="More"
                          onClick={(e) => openCommentMenu(e, commentKey, c.userId, true)}
                        >
                          <Icon name="more" size={14} />
                        </button>
                      )}
                    </div>
                  </article>
                );
              }
              const isOp = !!authorId && c.userId.toLowerCase() === authorId;
              const isHighlighted = !isBlocked && !!highlightedLow && c.userId.toLowerCase() === highlightedLow;
              const timeInfo = formatPttCommentTime(c.time, {
                postCreatedAt: data.publishedAt || card.createdAt,
                now: nowTick,
              });
              const initial = feedAvatarInitial(c.userId);
              return (
                <article
                  key={commentKey}
                  className={`feed-comment${isHighlighted ? ' feed-comment--highlighted' : ''}`}
                  data-highlighted={isHighlighted ? 'true' : undefined}
                >
                  <span
                    className={`feed-comment__avatar sender--${senderColor(c.userId.toLowerCase())}`}
                    aria-hidden="true"
                  >
                    {initial}
                  </span>
                  <div className="feed-comment__main">
                    <header className="feed-comment__head">
                      <span className="feed-comment__who">
                        {isBlocked ? (
                          <span className="feed-comment__author feed-comment__author--static">{c.userId}</span>
                        ) : (
                          <button
                            type="button"
                            aria-pressed={isHighlighted}
                            className={`feed-comment__author${isHighlighted ? ' is-highlighted' : ''}`}
                            title={
                              isHighlighted
                                ? `Clear highlight for ${c.userId}`
                                : `Highlight all comments by ${c.userId}`
                            }
                            onClick={() => toggleHighlightUser(c.userId)}
                          >
                            {c.userId}
                          </button>
                        )}
                        {timeInfo.label && (
                          <time className="feed-comment__time" title={timeInfo.full}>
                            {timeInfo.label}
                          </time>
                        )}
                        {isOp && <span className="feed-comment__op">OP</span>}
                        {c.tag === '推' && (
                          <span className="feed-comment__vote feed-comment__vote--up" aria-label="Upvoted" title="Upvoted">
                            ↑
                          </span>
                        )}
                        {c.tag === '噓' && (
                          <span className="feed-comment__vote feed-comment__vote--down" aria-label="Downvoted" title="Downvoted">
                            ↓
                          </span>
                        )}
                      </span>
                      <span className="feed-comment__right">
                        {isPeeked && (
                          <button
                            type="button"
                            className="feed-comment__blocked-toggle"
                            onClick={() => togglePeekBlocked(commentKey)}
                          >
                            Hide
                          </button>
                        )}
                        {(!isBlocked || canMuteCommenter) && (
                          <button
                            type="button"
                            className="icon-btn feed-comment__more"
                            aria-label={`Comment actions for ${c.userId}`}
                            aria-haspopup="menu"
                            title="More"
                            onClick={(e) => openCommentMenu(e, commentKey, c.userId, isBlocked)}
                          >
                            <Icon name="more" size={14} />
                          </button>
                        )}
                      </span>
                    </header>
                    <CommentBodyText
                      text={c.content}
                      postCreatedAt={card.createdAt}
                      autoLoadShortMedia={autoLoadShortMedia}
                      allowHttpProxy={allowHttpProxy}
                    />
                  </div>
                </article>
              );
            })}
          </div>

          {hiddenCount > 0 && (
            <button type="button" className="btn btn--quiet feed-comments__more" onClick={() => setShowAll(true)}>
              Show all {filtered.length} comments ({hiddenCount} more)
            </button>
          )}
        </>
      )}

      {commentMenu &&
        createPortal(
          <Shield>
            <ContextMenu at={commentMenu.at} label="Comment actions" onClose={() => setCommentMenu(null)}>
              <div className="style-menu__group">
                {!commentMenu.blocked && (
                  <>
                    <Item
                      icon="eye"
                      onClick={() => {
                        const target = commentMenu.author;
                        setCommentMenu(null);
                        toggleHighlightUser(target);
                      }}
                    >
                      {highlightedLow === commentMenu.author.toLowerCase()
                        ? `Clear highlight (${commentMenu.author})`
                        : `Highlight comments by ${commentMenu.author}`}
                    </Item>
                    <Item
                      icon="search"
                      onClick={() => {
                        const target = commentMenu.author;
                        setCommentMenu(null);
                        setFocusUser((cur) => (cur?.toLowerCase() === target.toLowerCase() ? null : target));
                      }}
                    >
                      {focusUser?.toLowerCase() === commentMenu.author.toLowerCase()
                        ? 'Show all authors'
                        : `Only comments by ${commentMenu.author}`}
                    </Item>
                  </>
                )}
                {canMuteCommenter &&
                  (commentMenu.blocked ? (
                    <Item
                      icon="eye"
                      onClick={() => {
                        const target = commentMenu.author;
                        setCommentMenu(null);
                        unblockCommenter(target);
                      }}
                    >
                      Unblock {commentMenu.author}
                    </Item>
                  ) : (
                    <Item
                      icon="hide"
                      danger
                      onClick={() => {
                        const target = commentMenu.author;
                        setCommentMenu(null);
                        blockCommenter(target);
                      }}
                    >
                      Block {commentMenu.author}
                    </Item>
                  ))}
              </div>
            </ContextMenu>
          </Shield>,
          document.body,
        )}
    </section>
  );
}
