import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isFeedSpace, isVaultAdmin, normalizeFeedAuthorMatchKey, normalizeFeedMuteList, parseVaultChatSettings } from '../domain/chatSettings';
import { splitLinks } from '../domain/content';
import { formatDcardLikeLabel, parseDcardPostUrl } from '../domain/dcardParser';
import {
  feedImageDedupeKey,
  formatRelativeFeedTime,
  isDcardStickerUrl,
  isGenericAnonymousAuthor,
  parseYouTubeEmbed,
  type YouTubeEmbedInfo,
} from '../domain/feedDisplay';
import { shouldAutoSummarizeComments } from '../domain/feedDigest';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { parseShortMediaLink, type ParsedShortMediaLink } from '../domain/shortMediaLink';
import type { DcardComment, DcardSubComment, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { getRequestAccount, summarizeDcardComments, type PttCommentsSummaryResponse } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { useVaultSaver } from './AiAccessField';
import { fetchDcardSubcommentsViaExtension } from './dcardExtensionBridge';
import { ContextMenu, Item, Shield, type Point } from './EntryMenu';
import { FeedAvatar } from './FeedAvatar';
import {
  clearCachedCommentSummaryForCard,
  commentSummaryCacheKey,
  getCachedCommentSummary,
  isVaultFeedCommentsCacheEligible,
  putCachedCommentSummary,
} from './feedCommentsCache';
import { useFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { jumpToFeedCommentsInstant } from './feedSpaceSession';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { resolveInlineImageUrl } from './FeedReaderBody';
import { FeedYouTubeEmbed } from './FeedYouTubeEmbed';
import { ShortMediaLinkCard } from './ShortMediaLinkCard';
import { PickMenu, type PickItem } from './FilterPanel';
import { Icon } from './Icon';
import { canProxyFeedImageForVault, useFeedImageSrc } from './useFeedImageSrc';
import { useViewOnly } from './viewOnly';

export function isDcardArticleCard(card: NoteCard | TodoCard): boolean {
  return card.feed?.platform === 'dcard';
}

const stopBubblePropagation = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
  onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
};

/**
 * Returns a verified unique commenter identity key (`'op'` or `'persona:<handle>'`) ONLY when Dcard
 * guarantees two comments belong to the same person. School names (e.g. `國立臺灣大學`), departments,
 * job titles, and anonymous labels return `null` so unrelated commenters from the same school are never grouped.
 */
function uniqueCommentAuthorKey(c: Pick<DcardComment | DcardSubComment, 'author' | 'isHost' | 'authorKey'>): string | null {
  if (c.authorKey && (c.authorKey === 'op' || c.authorKey.startsWith('persona:'))) {
    return c.authorKey;
  }
  if (c.isHost) return 'op';
  const trimmed = (c.author ?? '').trim();
  if (trimmed.startsWith('@') && /^@[a-z0-9_.-]{1,50}$/i.test(trimmed)) {
    return `persona:${trimmed.slice(1).toLowerCase()}`;
  }
  return null;
}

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

function DcardCommentThumb({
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
  const isSticker = isDcardStickerUrl(src);
  return (
    <button
      type="button"
      className={`feed-comment__thumb-link feed-comment__thumb-btn${isSticker ? ' feed-comment__thumb-btn--sticker' : ''}`}
      aria-label={isSticker ? 'View sticker' : 'View comment photo'}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(src);
      }}
    >
      <img
        src={displaySrc}
        alt={isSticker ? 'Dcard sticker' : 'Comment image'}
        loading="lazy"
        referrerPolicy="no-referrer"
        className={`feed-comment__thumb${isSticker ? ' feed-comment__thumb--sticker' : ''}`}
        onError={onError}
      />
    </button>
  );
}

/**
 * Trims stray leading/trailing blank lines left behind when bare inline image/YouTube URLs are stripped
 * out of a multiline comment, while preserving every intentional line break inside the remaining prose.
 */
function trimStrippedEdgeNewlines(parts: { text: string; href?: string }[]): { text: string; href?: string }[] {
  const out = parts.map((p) => ({ ...p }));
  while (out.length > 0 && !out[0].href) {
    const trimmed = out[0].text.replace(/^\n+/, '');
    if (!trimmed) {
      out.shift();
      continue;
    }
    out[0].text = trimmed;
    break;
  }
  while (out.length > 0 && !out[out.length - 1].href) {
    const trimmed = out[out.length - 1].text.replace(/\n+$/, '');
    if (!trimmed) {
      out.pop();
      continue;
    }
    out[out.length - 1].text = trimmed;
    break;
  }
  return out;
}

function CommentText({
  text,
  createdAt,
  autoLoadShortMedia = false,
  allowHttpProxy = false,
}: {
  text: string;
  createdAt?: number;
  autoLoadShortMedia?: boolean;
  allowHttpProxy?: boolean;
}) {
  const parts = useMemo(() => splitLinks(text), [text]);
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);

  useEffect(() => {
    setBroken(new Set());
    setViewingUrl(null);
  }, [text]);

  const { images, videos, shortMedia } = useMemo(() => {
    const imgs: string[] = [];
    const seenImgKeys = new Set<string>();
    const vids: YouTubeEmbedInfo[] = [];
    const seenVidIds = new Set<string>();
    const shorts: ParsedShortMediaLink[] = [];
    const seenShorts = new Set<string>();
    for (const part of parts) {
      if (!part.href) continue;
      const img = resolveInlineImageUrl(part.href);
      if (img) {
        const key = feedImageDedupeKey(img) || img;
        if (!seenImgKeys.has(key) && imgs.length < 3) {
          seenImgKeys.add(key);
          imgs.push(img);
        }
        continue;
      }
      const yt = parseYouTubeEmbed(part.href);
      if (yt && !seenVidIds.has(yt.videoId) && vids.length < 2) {
        seenVidIds.add(yt.videoId);
        vids.push(yt);
        continue;
      }
      const sm = parseShortMediaLink(part.href);
      if (sm && !seenShorts.has(sm.canonicalUrl) && shorts.length < 8) {
        seenShorts.add(sm.canonicalUrl);
        shorts.push(sm);
      }
    }
    return { images: imgs, videos: vids, shortMedia: shorts };
  }, [parts]);

  const visibleImages = images.filter((src) => !broken.has(src));
  const renderedImgKeys = new Set(visibleImages.map((src) => feedImageDedupeKey(src) || src));
  const renderedVidIds = new Set(videos.map((v) => v.videoId));
  const renderedShortUrls = new Set(shortMedia.map((s) => s.canonicalUrl));

  const visibleParts = trimStrippedEdgeNewlines(
    parts.filter((part) => {
      if (!part.href) return true;
      const img = resolveInlineImageUrl(part.href);
      if (img && renderedImgKeys.has(feedImageDedupeKey(img) || img)) return false;
      const yt = parseYouTubeEmbed(part.href);
      if (yt && renderedVidIds.has(yt.videoId)) return false;
      const sm = parseShortMediaLink(part.href);
      if (sm && renderedShortUrls.has(sm.canonicalUrl)) return false;
      return true;
    }),
  );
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
            <DcardCommentThumb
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
              postCreatedAt={createdAt}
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

type DcardFilterMode = 'all' | 'popular' | 'host';
type DcardSortMode = 'dcard' | 'oldest' | 'newest' | 'likes';

const FILTER_LABELS: Record<DcardFilterMode, string> = {
  all: 'All',
  popular: 'Popular',
  host: 'OP only',
};

const SORT_LABELS: Record<DcardSortMode, string> = {
  dcard: 'Dcard default',
  oldest: 'Oldest (B1…)',
  newest: 'Newest',
  likes: 'Most liked',
};

const INITIAL_VISIBLE_COMMENTS = 40;
const INITIAL_VISIBLE_REPLIES = 2;
const FILTER_SHOW_MIN = 6;

interface FocusIdentity {
  key: string;
  label: string;
}

interface CommentSectionItem {
  comment: DcardComment;
  section?: 'pinned' | 'popular' | 'all';
}

/**
 * Native-styled external comments panel for Dcard posts inside the Reader Sheet:
 * - Dcard default order (OP-pinned → Popular → All B1…BN, deduplicated) with sort & filter pickers
 * - Threads-style nested subcomments (`B1-1`, `B1-2` with vertical connector line + expand/collapse)
 * - Dcard blue/pink gender avatars
 * - Verified unique-author identity guard (never conflates two different commenters sharing a school name)
 * - Preserved line breaks, inline photo lightbox, YouTube embeds, and Gemma 4 AI summary
 */
export function DcardComments({
  card,
  defaultCollapsed = false,
  scrollIntoView = false,
  aiAvailable = true,
  onUsage,
  syncing = false,
  waitingForSync = false,
  refreshSeq = 0,
  syncPhase = null,
  syncNotice = null,
  needsVerification = false,
  canRefresh = false,
  extConnected = false,
  autoLoadShortMedia = false,
  onRefresh,
}: {
  card: NoteCard | TodoCard;
  compact?: boolean;
  defaultCollapsed?: boolean;
  scrollIntoView?: boolean;
  aiAvailable?: boolean;
  onUsage?: (usage: FeedAiUsage) => void;
  syncing?: boolean;
  waitingForSync?: boolean;
  refreshSeq?: number;
  syncPhase?: 'post' | 'comments' | null;
  syncNotice?: string | null;
  needsVerification?: boolean;
  canRefresh?: boolean;
  extConnected?: boolean;
  autoLoadShortMedia?: boolean;
  onRefresh?: () => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const cardIdRef = useRef(card.id);
  const summarySeqRef = useRef(0);
  const summarizingRef = useRef(false);
  const autoSummarizedForRef = useRef<string | null>(null);
  cardIdRef.current = card.id;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const viewOnly = useViewOnly();
  const { accountId, keyring } = useServices();
  const homeVault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const spaceSummaryLang = homeVault?.chat?.feed?.summaryLang ?? '';
  const allowHttpProxy = canProxyFeedImageForVault(homeVault, keyring.isEncrypted(card.vaultId));
  const comments: readonly DcardComment[] = card.feed?.dcardComments ?? [];
  const totalCount = Math.max(card.feed?.dcardCommentCount ?? 0, comments.length);
  const safePostUrl = card.feed?.url ? safeHttpHref(card.feed.url) : null;
  const verifyDcardUrl = parseDcardPostUrl(card.feed?.url)?.canonicalUrl ?? 'https://www.dcard.tw/f';
  const canAiSummarize =
    !viewOnly &&
    aiAvailable &&
    comments.length > 0 &&
    !card.deleted &&
    card.seq > 0 &&
    !!homeVault &&
    !homeVault.encryption &&
    homeVault.lock !== 'pin' &&
    !homeVault.pin &&
    !homeVault.hidden &&
    !homeVault.members_need_pin &&
    !homeVault.withheld &&
    vaultAllowsCloudTranslate(homeVault);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const autoSummarizePrefs = useFeedAutoSummarizePrefs(canAiSummarize && !collapsed);
  const summaryLangKey = commentSummaryCacheKey(spaceSummaryLang, autoSummarizePrefs?.lang ?? '');
  const summaryCacheEligible =
    isVaultFeedCommentsCacheEligible(homeVault) &&
    !keyring.isEncrypted(card.vaultId) &&
    canAiSummarize;
  const initialCachedSummary = useMemo(
    () => (summaryCacheEligible ? getCachedCommentSummary(accountId, card.id, summaryLangKey) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const summaryCacheEligibleRef = useRef(summaryCacheEligible);
  summaryCacheEligibleRef.current = summaryCacheEligible;
  const summaryLangKeyRef = useRef(summaryLangKey);
  summaryLangKeyRef.current = summaryLangKey;
  const [filterMode, setFilterMode] = useState<DcardFilterMode>('all');
  const [sortMode, setSortMode] = useState<DcardSortMode>('dcard');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIdentity, setHighlightedIdentity] = useState<FocusIdentity | null>(null);
  const [focusIdentity, setFocusIdentity] = useState<FocusIdentity | null>(null);
  const [expandedReplies, setExpandedReplies] = useState<Set<number>>(() => new Set());
  const [loadedSubsByFloor, setLoadedSubsByFloor] = useState<Record<number, DcardSubComment[]>>({});
  const [loadingReplyFloors, setLoadingReplyFloors] = useState<Set<number>>(() => new Set());
  const [attemptedReplyFloors, setAttemptedReplyFloors] = useState<Set<number>>(() => new Set());
  const [replyErrorByFloor, setReplyErrorByFloor] = useState<Record<number, string>>({});
  const [showAll, setShowAll] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<PttCommentsSummaryResponse | null>(() => initialCachedSummary);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [peekedBlocked, setPeekedBlocked] = useState<Set<string>>(() => new Set());
  const [commentMenu, setCommentMenu] = useState<{
    author: string;
    authorKey: string;
    blocked: boolean;
    canBlock: boolean;
    at: Point;
  } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    summarySeqRef.current++;
    summarizingRef.current = false;
    setCollapsed(defaultCollapsed);
    setFilterMode('all');
    setSortMode('dcard');
    setSearchOpen(false);
    setQuery('');
    setHighlightedIdentity(null);
    setFocusIdentity(null);
    setExpandedReplies(new Set());
    setLoadedSubsByFloor({});
    setLoadingReplyFloors(new Set());
    setAttemptedReplyFloors(new Set());
    setReplyErrorByFloor({});
    const cachedSum = summaryCacheEligibleRef.current
      ? getCachedCommentSummary(accountId, card.id, summaryLangKeyRef.current)
      : null;
    setShowAll(false);
    setSummary(cachedSum);
    setSummaryError(null);
    setSummarizing(false);
    autoSummarizedForRef.current = cachedSum ? card.id : null;
    setPeekedBlocked(new Set());
    setCommentMenu(null);
  }, [accountId, card.id, defaultCollapsed]);

  const lastRefreshSeqRef = useRef(refreshSeq);
  useEffect(() => {
    if (refreshSeq === lastRefreshSeqRef.current) return;
    lastRefreshSeqRef.current = refreshSeq;
    // Clear stale AI summary & reply-fetch caches when the user manually triggers Refresh/Refetch.
    clearCachedCommentSummaryForCard(accountId, card.id);
    summarySeqRef.current++;
    summarizingRef.current = false;
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
    autoSummarizedForRef.current = null;
    setAttemptedReplyFloors(new Set());
    setReplyErrorByFloor({});
  }, [accountId, card.id, refreshSeq]);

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
    if (canAiSummarize) return;
    summarySeqRef.current++;
    summarizingRef.current = false;
    setSummary(null);
    setSummaryError(null);
    setSummarizing(false);
  }, [canAiSummarize]);

  const scrolledForRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!scrollIntoView || collapsed || scrolledForRef.current === card.id) return;
    scrolledForRef.current = card.id;
    jumpToFeedCommentsInstant(rootRef.current);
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

  const isCommentAuthorBlocked = (author: string, identityKey: string | null): boolean => {
    if (!identityKey || identityKey === 'op' || isGenericAnonymousAuthor(author)) return false;
    const matchKey = normalizeFeedAuthorMatchKey(author);
    if (matchKey && mutedAuthorKeys.has(matchKey)) return true;
    if (identityKey.startsWith('persona:')) {
      const handleKey = normalizeFeedAuthorMatchKey(identityKey.slice('persona:'.length));
      if (handleKey && mutedAuthorKeys.has(handleKey)) return true;
    }
    return false;
  };

  const prunePeekedForAuthor = (authorMatchKey: string, identityKey?: string) => {
    const handleMatchKey =
      identityKey && identityKey.startsWith('persona:')
        ? normalizeFeedAuthorMatchKey(identityKey.slice('persona:'.length))
        : '';
    if (!authorMatchKey && !handleMatchKey) return;
    setPeekedBlocked((cur) => {
      if (!cur.size) return cur;
      let changed = false;
      const next = new Set(cur);
      for (const c of comments) {
        const cIdKey = uniqueCommentAuthorKey(c);
        const matchesAuthor = authorMatchKey && normalizeFeedAuthorMatchKey(c.author) === authorMatchKey;
        const matchesIdentity = identityKey && cIdKey === identityKey;
        if (matchesAuthor || matchesIdentity) {
          if (next.delete(String(c.floor))) changed = true;
        }
        for (const sub of c.subComments ?? []) {
          const subIdKey = uniqueCommentAuthorKey(sub);
          const subMatchesAuthor = authorMatchKey && normalizeFeedAuthorMatchKey(sub.author) === authorMatchKey;
          const subMatchesIdentity = identityKey && subIdKey === identityKey;
          if (subMatchesAuthor || subMatchesIdentity) {
            if (next.delete(`${c.floor}-${sub.subFloor}`)) changed = true;
          }
        }
      }
      return changed ? next : cur;
    });
  };
  const canMuteCommenter = !viewOnly && !!homeVault && isFeedSpace(homeVault) && isVaultAdmin(homeVault.role);
  const blockCommenter = (authorName: string, identityKey: string) => {
    const clean = authorName.trim();
    const cleanKey = normalizeFeedAuthorMatchKey(clean);
    if (!homeVault || !clean || !cleanKey || identityKey === 'op' || isGenericAnonymousAuthor(clean) || !canMuteCommenter) return;
    const prev = homeVault.chat?.feed ?? {};
    const nextAuthors = normalizeFeedMuteList([...(prev.mutedAuthors ?? []), clean], { stripLeadingAt: true });
    const nextChat = parseVaultChatSettings({ ...(homeVault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    if (focusIdentity?.key === identityKey) setFocusIdentity(null);
    if (highlightedIdentity?.key === identityKey) setHighlightedIdentity(null);
    prunePeekedForAuthor(cleanKey, identityKey);
    void saveVault(homeVault.id, { chat: nextChat }, `Blocked ${clean}`);
  };
  const unblockCommenter = (authorName: string, identityKey?: string) => {
    const cleanKey = normalizeFeedAuthorMatchKey(authorName);
    const handleKey =
      identityKey && identityKey.startsWith('persona:')
        ? normalizeFeedAuthorMatchKey(identityKey.slice('persona:'.length))
        : '';
    if (!homeVault || (!cleanKey && !handleKey) || !canMuteCommenter) return;
    const prev = homeVault.chat?.feed ?? {};
    const nextAuthors = (prev.mutedAuthors ?? []).filter((a) => {
      const k = normalizeFeedAuthorMatchKey(a);
      return (!cleanKey || k !== cleanKey) && (!handleKey || k !== handleKey);
    });
    const nextChat = parseVaultChatSettings({ ...(homeVault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    prunePeekedForAuthor(cleanKey, identityKey);
    void saveVault(homeVault.id, { chat: nextChat }, `Unblocked ${authorName.trim()}`);
  };
  const togglePeekBlocked = (peekKey: string) => {
    setPeekedBlocked((cur) => {
      const next = new Set(cur);
      if (next.has(peekKey)) next.delete(peekKey);
      else next.add(peekKey);
      return next;
    });
  };
  const openCommentMenu = (
    e: React.MouseEvent<HTMLButtonElement>,
    author: string,
    authorKey: string,
    blocked: boolean,
    canBlock: boolean,
  ) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setCommentMenu({ author, authorKey, blocked, canBlock, at: { x: r.right, y: r.bottom + 4 } });
  };

  const toggleHighlightIdentity = (key: string, label: string) => {
    setHighlightedIdentity((cur) => (cur?.key === key ? null : { key, label }));
  };

  const toggleReplies = (floor: number) => {
    setExpandedReplies((cur) => {
      const next = new Set(cur);
      if (next.has(floor)) next.delete(floor);
      else next.add(floor);
      return next;
    });
  };

  const getMergedSubComments = useCallback(
    (c: DcardComment): DcardSubComment[] => {
      const base = c.subComments ?? [];
      const extra = loadedSubsByFloor[c.floor];
      if (!extra || extra.length === 0) return base;
      if (base.length === 0) return extra;
      const bySubFloor = new Map<number, DcardSubComment>();
      for (const s of base) bySubFloor.set(s.subFloor, s);
      for (const s of extra) bySubFloor.set(s.subFloor, s);
      return [...bySubFloor.values()].sort((a, b) => a.subFloor - b.subFloor);
    },
    [loadedSubsByFloor],
  );

  const loadRepliesForFloor = useCallback(
    async (c: DcardComment) => {
      if (!extConnected || !card.feed?.url || loadingReplyFloors.has(c.floor)) return;
      const targetCardId = card.id;
      setExpandedReplies((cur) => {
        if (cur.has(c.floor)) return cur;
        const next = new Set(cur);
        next.add(c.floor);
        return next;
      });
      setLoadingReplyFloors((cur) => {
        const next = new Set(cur);
        next.add(c.floor);
        return next;
      });
      setReplyErrorByFloor((cur) => {
        if (!(c.floor in cur)) return cur;
        const { [c.floor]: _drop, ...rest } = cur;
        return rest;
      });
      try {
        const res = await fetchDcardSubcommentsViaExtension({
          vaultId: card.vaultId,
          url: card.feed.url,
          forum: card.feed.dcardForum,
          floor: c.floor,
          commentId: c.commentId,
          limit: 30,
        });
        if (!mountedRef.current || cardIdRef.current !== targetCardId) return;
        if (!res.ok) {
          setReplyErrorByFloor((cur) => ({
            ...cur,
            [c.floor]: res.needsVerification
              ? 'Dcard needs browser verification before loading replies.'
              : res.error || 'Could not load replies from Dcard.',
          }));
          return;
        }
        setAttemptedReplyFloors((cur) => {
          const next = new Set(cur);
          next.add(c.floor);
          return next;
        });
        const fetched = res.subComments ?? [];
        if (fetched.length > 0) {
          setLoadedSubsByFloor((cur) => ({ ...cur, [c.floor]: fetched }));
        }
      } finally {
        if (mountedRef.current && cardIdRef.current === targetCardId) {
          setLoadingReplyFloors((cur) => {
            if (!cur.has(c.floor)) return cur;
            const next = new Set(cur);
            next.delete(c.floor);
            return next;
          });
        }
      }
    },
    [card.id, card.vaultId, card.feed?.url, card.feed?.dcardForum, extConnected, loadingReplyFloors],
  );

  const popularCount = useMemo(
    () => comments.filter((c) => c.isPopular || (c.likeCount ?? 0) >= 5).length,
    [comments],
  );
  const hostCount = useMemo(
    () =>
      comments.filter(
        (c) => c.isHost || getMergedSubComments(c).some((s) => s.isHost),
      ).length,
    [comments, getMergedSubComments],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const floorQuery = q.match(/^#?b?(\d+)(?:-(\d+))?$/i);
    return comments.filter((c) => {
      const subs = getMergedSubComments(c);
      if (filterMode === 'popular' && !c.isPopular && (c.likeCount ?? 0) < 5) return false;
      if (filterMode === 'host' && !c.isHost && !subs.some((s) => s.isHost)) return false;
      if (focusIdentity) {
        const parentMatches = uniqueCommentAuthorKey(c) === focusIdentity.key;
        const subMatches = subs.some((s) => uniqueCommentAuthorKey(s) === focusIdentity.key);
        if (!parentMatches && !subMatches) return false;
      }
      if (q) {
        if (floorQuery) {
          if (String(c.floor) === floorQuery[1]) {
            if (!floorQuery[2]) return true;
            return subs.some((s) => String(s.subFloor) === floorQuery[2]);
          }
        }
        const parentBlocked = isCommentAuthorBlocked(c.author, uniqueCommentAuthorKey(c));
        const parentHits =
          !parentBlocked && (c.author.toLowerCase().includes(q) || c.content.toLowerCase().includes(q));
        const subHits = subs.some(
          (s) =>
            !isCommentAuthorBlocked(s.author, uniqueCommentAuthorKey(s)) &&
            (s.author.toLowerCase().includes(q) || s.content.toLowerCase().includes(q)),
        );
        return parentHits || subHits;
      }
      return true;
    });
  }, [comments, getMergedSubComments, mutedAuthorKeys, filterMode, focusIdentity, query]);

  const orderedItems = useMemo((): CommentSectionItem[] => {
    if (sortMode === 'oldest') {
      return [...filtered].sort((a, b) => a.floor - b.floor).map((comment) => ({ comment }));
    }
    if (sortMode === 'newest') {
      return [...filtered].sort((a, b) => b.floor - a.floor).map((comment) => ({ comment }));
    }
    if (sortMode === 'likes') {
      return [...filtered]
        .sort((a, b) => (b.likeCount ?? 0) - (a.likeCount ?? 0) || a.floor - b.floor)
        .map((comment) => ({ comment }));
    }

    // Dcard default order:
    // 1) OP-pinned comment(s) at the very top
    // 2) Popular comments (explicitly tagged `isPopular`, or top 3 with ≥5 likes when ≥4 comments exist)
    // 3) Remaining comments in chronological B1, B2… order — strictly deduplicated!
    const pinned = filtered.filter((c) => c.isPinned).sort((a, b) => a.floor - b.floor);
    const pinnedFloors = new Set(pinned.map((c) => c.floor));
    const nonPinned = filtered.filter((c) => !pinnedFloors.has(c.floor));

    const explicitPopular = nonPinned.filter((c) => c.isPopular);
    const popularPool =
      explicitPopular.length > 0
        ? explicitPopular
        : nonPinned.length >= 4
          ? nonPinned.filter((c) => (c.likeCount ?? 0) >= 5)
          : [];
    const popular = [...popularPool]
      .sort((a, b) => (b.likeCount ?? 0) - (a.likeCount ?? 0) || a.floor - b.floor)
      .slice(0, explicitPopular.length > 0 ? 10 : 3);
    const popularFloors = new Set(popular.map((c) => c.floor));
    const rest = nonPinned
      .filter((c) => !popularFloors.has(c.floor))
      .sort((a, b) => a.floor - b.floor);

    const hasSections =
      (pinned.length > 0 && (popular.length > 0 || rest.length > 0)) ||
      (popular.length > 0 && rest.length > 0);
    const out: CommentSectionItem[] = [];
    for (const c of pinned) out.push({ comment: c, ...(hasSections ? { section: 'pinned' as const } : {}) });
    for (const c of popular) out.push({ comment: c, ...(hasSections ? { section: 'popular' as const } : {}) });
    for (const c of rest) out.push({ comment: c, ...(hasSections ? { section: 'all' as const } : {}) });
    return out;
  }, [filtered, sortMode]);

  const visible = showAll ? orderedItems : orderedItems.slice(0, INITIAL_VISIBLE_COMMENTS);
  const hiddenCount = Math.max(0, orderedItems.length - visible.length);

  const handleSummarize = useCallback(
    async (force = false) => {
      if (summarizingRef.current || !canAiSummarize) return;
      summarizingRef.current = true;
      autoSummarizedForRef.current = card.id;
      const targetAccountId = accountId;
      const targetCardId = card.id;
      const targetLangKey = summaryLangKeyRef.current;
      const seq = ++summarySeqRef.current;
      setSummarizing(true);
      setSummaryError(null);
      try {
        const res = await summarizeDcardComments(targetCardId, force ? { force: true } : undefined);
        if (!mountedRef.current || cardIdRef.current !== targetCardId || seq !== summarySeqRef.current) return;
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() && getRequestAccount() !== targetAccountId) return;
        setSummary(res);
        if (summaryCacheEligibleRef.current && summaryLangKeyRef.current === targetLangKey) {
          putCachedCommentSummary(targetAccountId, targetCardId, card.vaultId, targetLangKey, res);
        }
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
    },
    [accountId, canAiSummarize, card.id, card.vaultId, onUsage],
  );

  useEffect(() => {
    if (
      collapsed ||
      syncing ||
      waitingForSync ||
      summarizing ||
      summary ||
      !canAiSummarize ||
      autoSummarizedForRef.current === card.id
    ) {
      return;
    }
    if (!shouldAutoSummarizeComments(autoSummarizePrefs, card.feed, comments.length)) return;
    // Defer via a cancellable macrotask so React `<StrictMode>` simulated unmount cancels mount #1 before firing a duplicate LLM request.
    const timer = window.setTimeout(() => {
      if (!mountedRef.current || cardIdRef.current !== card.id || autoSummarizedForRef.current === card.id) return;
      void handleSummarize(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [collapsed, syncing, waitingForSync, summarizing, summary, canAiSummarize, card.id, card.feed, comments.length, autoSummarizePrefs, handleSummarize]);

  if (!comments.length && totalCount === 0 && !safePostUrl && !syncing && !canRefresh) return null;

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

  const sortItems = (): PickItem[] => [
    { key: 'dcard', label: SORT_LABELS.dcard, checked: sortMode === 'dcard', onPick: () => setSortMode('dcard') },
    { key: 'oldest', label: SORT_LABELS.oldest, checked: sortMode === 'oldest', onPick: () => setSortMode('oldest') },
    { key: 'newest', label: SORT_LABELS.newest, checked: sortMode === 'newest', onPick: () => setSortMode('newest') },
    { key: 'likes', label: SORT_LABELS.likes, checked: sortMode === 'likes', onPick: () => setSortMode('likes') },
  ];

  const showFilterControls = comments.length >= FILTER_SHOW_MIN || filterMode !== 'all' || searchOpen;
  const showSortControl = comments.length >= 2 || sortMode !== 'dcard';

  const renderSectionLabel = (section: CommentSectionItem['section']) => {
    if (section === 'pinned') {
      return (
        <div className="feed-comment__group-label" role="heading" aria-level={3}>
          <Icon name="pin" size={12} />
          <span>Pinned by OP</span>
        </div>
      );
    }
    if (section === 'popular') {
      return (
        <div className="feed-comment__group-label" role="heading" aria-level={3}>
          <span>Popular comments</span>
        </div>
      );
    }
    if (section === 'all') {
      return (
        <div className="feed-comment__group-label" role="heading" aria-level={3}>
          <span>All comments</span>
        </div>
      );
    }
    return null;
  };

  let lastSection: CommentSectionItem['section'] = undefined;

  return (
    <section ref={rootRef} className="section comments feed-comments" aria-label="Comments" {...stopBubblePropagation}>
      <div className="feed-comments__head">
        <h2>Comments{totalCount > 0 ? ` (${totalCount})` : ''}</h2>
        <div className="feed-comments__actions">
          {showSortControl && (
            <PickMenu
              name="Sort"
              label="Sort comments"
              title="Sort comments"
              value={sortMode !== 'dcard' ? SORT_LABELS[sortMode] : undefined}
              items={sortItems}
            />
          )}
          {showFilterControls && (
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
              <Icon name="sparkle" size={14} />
              <span>{summarizing ? 'Summarizing…' : 'Summarize'}</span>
            </button>
          )}
          {canRefresh && onRefresh && (
            <button
              type="button"
              className="btn btn--quiet"
              disabled={syncing}
              title="Sync latest post body, counts, and comments via Chrome extension"
              onClick={onRefresh}
            >
              <Icon name="sync" size={14} />
              <span>{syncing ? 'Syncing…' : 'Refresh'}</span>
            </button>
          )}
        </div>
      </div>

      {focusIdentity && (
        <div className="feed-comments__active-filter">
          <button type="button" className="chip filter-chip is-set" onClick={() => setFocusIdentity(null)}>
            Author: {focusIdentity.label} ×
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

      {needsVerification ? (
        <div className="dcard-verify-bar" role="status">
          <span>{syncNotice || 'Dcard asked for browser verification before syncing this post.'}</span>
          <div className="dcard-verify-bar__actions">
            <a
              className="btn btn--quiet"
              href={verifyDcardUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Dcard to verify ↗
            </a>
            {canRefresh && onRefresh && (
              <button type="button" className="btn btn--quiet" disabled={syncing} onClick={onRefresh}>
                {syncing ? 'Retrying…' : 'Retry'}
              </button>
            )}
          </div>
        </div>
      ) : syncNotice ? (
        <p className="prose-note" role="status">
          {syncNotice}
        </p>
      ) : null}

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
                {summary.usage ? ` · AI ${summary.usage.used}/${summary.usage.limit}` : ''}
              </span>
              {canAiSummarize && (
                <button
                  type="button"
                  className="btn btn--quiet feed-comments__summary-refresh"
                  aria-label="Refresh comment summary"
                  disabled={summarizing}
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
        !syncing && !needsVerification && syncNotice ? null : (
        <p className="prose-note">
          {syncing ? (
            syncPhase === 'post'
              ? 'Loading post first, then comments…'
              : 'Loading comments from Dcard…'
          ) : (
            <>
              {totalCount > 0 ? `This post has ${totalCount} ${totalCount === 1 ? 'comment' : 'comments'}. ` : 'No synced comments yet. '}
              {canRefresh && onRefresh ? (
                <>
                  Click <strong>Refresh</strong> above to pull replies in the background
                  {safePostUrl ? (
                    <>
                      , or{' '}
                      <a href={safePostUrl} target="_blank" rel="noopener noreferrer">
                        open original ↗
                      </a>
                      .
                    </>
                  ) : (
                    '.'
                  )}
                </>
              ) : safePostUrl ? (
                <>
                  <a href={safePostUrl} target="_blank" rel="noopener noreferrer">
                    Open original ↗
                  </a>{' '}
                  or install the Chrome extension for automatic background sync.
                </>
              ) : (
                'Install the Chrome extension to sync replies automatically.'
              )}
            </>
          )}
        </p>
        )
      ) : orderedItems.length === 0 ? (
        <p className="prose-note">No matching comments.</p>
      ) : (
        <>
          <div className="feed-comments__list">
            {visible.map(({ comment: c, section }) => {
              const showHeading = section !== undefined && section !== lastSection;
              lastSection = section;

              const idKey = uniqueCommentAuthorKey(c);
              const isIdentifiable = idKey !== null;
              const isBlocked = isCommentAuthorBlocked(c.author, idKey);
              const peekKey = String(c.floor);
              const isPeeked = isBlocked && peekedBlocked.has(peekKey);
              const canBlockThisAuthor =
                canMuteCommenter && isIdentifiable && idKey !== 'op' && !isGenericAnonymousAuthor(c.author);
              const showMoreMenu = isBlocked ? canBlockThisAuthor : isIdentifiable;

              if (isBlocked && !isPeeked) {
                return (
                  <Fragment key={c.floor}>
                    {showHeading && renderSectionLabel(section)}
                    <article className="feed-comment feed-comment--blocked">
                      <span className="feed-comment__avatar feed-comment__avatar--blocked" aria-hidden="true">
                        <Icon name="hide" size={13} />
                      </span>
                      <div className="feed-comment__main feed-comment__blocked-row">
                        <span className="feed-comment__blocked-text">This comment is blocked</span>
                        <button
                          type="button"
                          className="feed-comment__blocked-toggle"
                          onClick={() => togglePeekBlocked(peekKey)}
                        >
                          Show
                        </button>
                        {canBlockThisAuthor && idKey && (
                          <button
                            type="button"
                            className="icon-btn feed-comment__more"
                            aria-label={`Comment actions for ${c.author}`}
                            aria-haspopup="menu"
                            title="More"
                            onClick={(e) => openCommentMenu(e, c.author, idKey, true, true)}
                          >
                            <Icon name="more" size={14} />
                          </button>
                        )}
                      </div>
                    </article>
                  </Fragment>
                );
              }

              const isHighlighted = !isBlocked && !!highlightedIdentity && idKey === highlightedIdentity.key;
              const absTime = formatDcardCommentTime(c.createdAt);
              const timeInfo =
                typeof c.createdAt === 'number' && c.createdAt > 0
                  ? formatRelativeFeedTime(c.createdAt, nowTick, absTime || undefined)
                  : { label: '', full: '' };

              const allSubs = getMergedSubComments(c);
              const totalSubCount = Math.max(c.subCommentCount ?? 0, allSubs.length);
              const hasThreadReplies = totalSubCount > 0;
              const isRepliesExpanded =
                expandedReplies.has(c.floor) ||
                !!focusIdentity ||
                !!query.trim() ||
                filterMode === 'host';
              const shownSubs = isRepliesExpanded ? allSubs : allSubs.slice(0, INITIAL_VISIBLE_REPLIES);
              const collapsedReplyCount = Math.max(0, allSubs.length - shownSubs.length);
              const uncachedReplyCount = Math.max(0, totalSubCount - allSubs.length);
              const isLoadingReplies = loadingReplyFloors.has(c.floor);
              const alreadyFetchedReplies = attemptedReplyFloors.has(c.floor);
              const replyError = replyErrorByFloor[c.floor] ?? null;
              const canFetchMoreReplies = extConnected && uncachedReplyCount > 0 && !alreadyFetchedReplies;
              const remainingVisibleCount = Math.max(0, totalSubCount - shownSubs.length);
              const showUnifiedExpandBtn =
                !isLoadingReplies &&
                !replyError &&
                (collapsedReplyCount > 0 || (canFetchMoreReplies && (!isRepliesExpanded || allSubs.length === 0 || uncachedReplyCount > 0)));
              const showCollapseBtn =
                !isLoadingReplies && !showUnifiedExpandBtn && expandedReplies.has(c.floor) && allSubs.length > INITIAL_VISIBLE_REPLIES;
              const showExternalRepliesLink =
                !isLoadingReplies &&
                uncachedReplyCount > 0 &&
                (!canFetchMoreReplies || !!replyError) &&
                (isRepliesExpanded || allSubs.length === 0 || !!replyError);

              return (
                <Fragment key={c.floor}>
                  {showHeading && renderSectionLabel(section)}
                  <article
                    className={`feed-comment${isHighlighted ? ' feed-comment--highlighted' : ''}${c.isPinned ? ' feed-comment--pinned' : ''}${hasThreadReplies ? ' feed-comment--has-replies' : ''}`}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    data-pinned={c.isPinned ? 'true' : undefined}
                    data-floor={c.floor}
                  >
                    <div className="feed-comment__thread-col" aria-hidden="true">
                      <FeedAvatar
                        name={c.author}
                        seed={c.author}
                        gender={c.gender}
                        avatarUrl={c.avatar}
                        className="feed-comment__avatar"
                      />
                      {hasThreadReplies && <span className="feed-comment__thread-line" />}
                    </div>
                    <div className="feed-comment__main">
                      <header className="feed-comment__head">
                        <span className="feed-comment__who">
                          <span className="feed-comment__floor">B{c.floor}</span>
                          {!isIdentifiable || isBlocked ? (
                            <span
                              className="feed-comment__author feed-comment__author--static"
                              title={
                                !isBlocked
                                  ? 'Anonymous and same-school names are not unique to one person on Dcard'
                                  : undefined
                              }
                            >
                              {c.author}
                            </span>
                          ) : (
                            <button
                              type="button"
                              aria-pressed={isHighlighted}
                              className={`feed-comment__author${isHighlighted ? ' is-highlighted' : ''}`}
                              title={
                                isHighlighted
                                  ? `Clear highlight for ${c.author}`
                                  : `Highlight all comments by ${c.author}`
                              }
                              onClick={() => toggleHighlightIdentity(idKey, c.author)}
                            >
                              {c.author}
                            </button>
                          )}
                          {timeInfo.label && (
                            <time className="feed-comment__time" title={timeInfo.full}>
                              {timeInfo.label}
                            </time>
                          )}
                          {c.isHost && <span className="feed-comment__op">OP</span>}
                          {c.isPinned && (
                            <span className="feed-comment__pinned-badge" title="Pinned by OP">
                              <Icon name="pin" size={10} />
                              <span>Pinned</span>
                            </span>
                          )}
                          {typeof c.likeCount === 'number' && c.likeCount > 0 && (
                            <span className="feed-comment__likes" title={`${c.likeCount} likes`}>
                              <Icon name="heart" size={11} />
                              <span>{formatDcardLikeLabel(c.likeCount)}</span>
                            </span>
                          )}
                        </span>
                        <span className="feed-comment__right">
                          {isPeeked && (
                            <button
                              type="button"
                              className="feed-comment__blocked-toggle"
                              onClick={() => togglePeekBlocked(peekKey)}
                            >
                              Hide
                            </button>
                          )}
                          {showMoreMenu && idKey && (
                            <button
                              type="button"
                              className="icon-btn feed-comment__more"
                              aria-label={`Comment actions for ${c.author}`}
                              aria-haspopup="menu"
                              title="More"
                              onClick={(e) => openCommentMenu(e, c.author, idKey, isBlocked, canBlockThisAuthor)}
                            >
                              <Icon name="more" size={14} />
                            </button>
                          )}
                        </span>
                      </header>
                      <CommentText
                        text={c.content}
                        createdAt={c.createdAt ?? card.createdAt}
                        autoLoadShortMedia={autoLoadShortMedia}
                        allowHttpProxy={allowHttpProxy}
                      />

                      {hasThreadReplies && (
                        <div className="feed-comment__replies" aria-label={`Replies to B${c.floor}`}>
                          {shownSubs.map((sub) => {
                            const subIdKey = uniqueCommentAuthorKey(sub);
                            const subIdentifiable = subIdKey !== null;
                            const subBlocked = isCommentAuthorBlocked(sub.author, subIdKey);
                            const subPeekKey = `${c.floor}-${sub.subFloor}`;
                            const subPeeked = subBlocked && peekedBlocked.has(subPeekKey);
                            const subCanBlock =
                              canMuteCommenter && subIdentifiable && subIdKey !== 'op' && !isGenericAnonymousAuthor(sub.author);
                            const subShowMoreMenu = subBlocked ? subCanBlock : subIdentifiable;
                            if (subBlocked && !subPeeked) {
                              return (
                                <div key={sub.subFloor} className="feed-subcomment feed-subcomment--blocked">
                                  <span className="feed-subcomment__avatar feed-comment__avatar--blocked" aria-hidden="true">
                                    <Icon name="hide" size={10} />
                                  </span>
                                  <div className="feed-subcomment__main feed-comment__blocked-row">
                                    <span className="feed-comment__blocked-text">This reply is blocked</span>
                                    <button
                                      type="button"
                                      className="feed-comment__blocked-toggle"
                                      onClick={() => togglePeekBlocked(subPeekKey)}
                                    >
                                      Show
                                    </button>
                                    {subCanBlock && subIdKey && (
                                      <button
                                        type="button"
                                        className="icon-btn feed-comment__more"
                                        aria-label={`Comment actions for ${sub.author}`}
                                        aria-haspopup="menu"
                                        title="More"
                                        onClick={(e) => openCommentMenu(e, sub.author, subIdKey, true, true)}
                                      >
                                        <Icon name="more" size={14} />
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            }
                            const subHighlighted = !subBlocked && !!highlightedIdentity && subIdKey === highlightedIdentity.key;
                            const subAbsTime = formatDcardCommentTime(sub.createdAt);
                            const subTime =
                              typeof sub.createdAt === 'number' && sub.createdAt > 0
                                ? formatRelativeFeedTime(sub.createdAt, nowTick, subAbsTime || undefined)
                                : { label: '', full: '' };
                            return (
                              <div
                                key={sub.subFloor}
                                className={`feed-subcomment${subHighlighted ? ' feed-subcomment--highlighted' : ''}`}
                                data-highlighted={subHighlighted ? 'true' : undefined}
                                data-subfloor={`${c.floor}-${sub.subFloor}`}
                              >
                                <FeedAvatar
                                  name={sub.author}
                                  seed={sub.author}
                                  gender={sub.gender}
                                  avatarUrl={sub.avatar}
                                  className="feed-subcomment__avatar"
                                />
                                <div className="feed-subcomment__main">
                                  <header className="feed-comment__head">
                                    <span className="feed-comment__who">
                                      <span className="feed-comment__floor">
                                        B{c.floor}-{sub.subFloor}
                                      </span>
                                      {!subIdentifiable || subBlocked ? (
                                        <span
                                          className="feed-comment__author feed-comment__author--static"
                                          title={
                                            !subBlocked
                                              ? 'Anonymous and same-school names are not unique to one person on Dcard'
                                              : undefined
                                          }
                                        >
                                          {sub.author}
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          aria-pressed={subHighlighted}
                                          className={`feed-comment__author${subHighlighted ? ' is-highlighted' : ''}`}
                                          title={
                                            subHighlighted
                                              ? `Clear highlight for ${sub.author}`
                                              : `Highlight all comments by ${sub.author}`
                                          }
                                          onClick={() => toggleHighlightIdentity(subIdKey, sub.author)}
                                        >
                                          {sub.author}
                                        </button>
                                      )}
                                      {subTime.label && (
                                        <time className="feed-comment__time" title={subTime.full}>
                                          {subTime.label}
                                        </time>
                                      )}
                                      {sub.isHost && <span className="feed-comment__op">OP</span>}
                                      {typeof sub.likeCount === 'number' && sub.likeCount > 0 && (
                                        <span className="feed-comment__likes" title={`${sub.likeCount} likes`}>
                                          <Icon name="heart" size={11} />
                                          <span>{formatDcardLikeLabel(sub.likeCount)}</span>
                                        </span>
                                      )}
                                    </span>
                                    <span className="feed-comment__right">
                                      {subPeeked && (
                                        <button
                                          type="button"
                                          className="feed-comment__blocked-toggle"
                                          onClick={() => togglePeekBlocked(subPeekKey)}
                                        >
                                          Hide
                                        </button>
                                      )}
                                      {subShowMoreMenu && subIdKey && (
                                        <button
                                          type="button"
                                          className="icon-btn feed-comment__more"
                                          aria-label={`Comment actions for ${sub.author}`}
                                          aria-haspopup="menu"
                                          title="More"
                                          onClick={(e) => openCommentMenu(e, sub.author, subIdKey, subBlocked, subCanBlock)}
                                        >
                                          <Icon name="more" size={14} />
                                        </button>
                                      )}
                                    </span>
                                  </header>
                                  <CommentText
                                    text={sub.content}
                                    createdAt={sub.createdAt ?? c.createdAt ?? card.createdAt}
                                    autoLoadShortMedia={autoLoadShortMedia}
                                    allowHttpProxy={allowHttpProxy}
                                  />
                                </div>
                              </div>
                            );
                          })}
                          {isLoadingReplies && (
                            <span className="feed-comment__replies-loading" role="status" aria-live="polite">
                              <span className="feed-comment__replies-spinner" aria-hidden="true" />
                              <span>Loading replies from Dcard… (a brief moment)</span>
                            </span>
                          )}
                          {showUnifiedExpandBtn && (
                            <button
                              type="button"
                              className="feed-comment__replies-toggle"
                              aria-expanded={isRepliesExpanded}
                              onClick={() => {
                                if (!expandedReplies.has(c.floor)) toggleReplies(c.floor);
                                if (canFetchMoreReplies) void loadRepliesForFloor(c);
                              }}
                            >
                              <span>
                                {shownSubs.length === 0
                                  ? `View ${totalSubCount} ${totalSubCount === 1 ? 'reply' : 'replies'}`
                                  : `View ${remainingVisibleCount} more ${remainingVisibleCount === 1 ? 'reply' : 'replies'}`}
                              </span>
                              {canFetchMoreReplies && (
                                <span className="feed-comment__replies-hint">· loads from Dcard</span>
                              )}
                            </button>
                          )}
                          {showCollapseBtn && (
                            <button
                              type="button"
                              className="feed-comment__replies-toggle"
                              aria-expanded={true}
                              onClick={() => toggleReplies(c.floor)}
                            >
                              Hide replies
                            </button>
                          )}
                          {replyError && !isLoadingReplies && (
                            <span className="feed-comment__replies-error" role="status">
                              <span>{replyError}</span>
                              {extConnected && (
                                <button
                                  type="button"
                                  className="feed-comment__replies-retry"
                                  onClick={() => void loadRepliesForFloor(c)}
                                >
                                  Retry
                                </button>
                              )}
                            </span>
                          )}
                          {showExternalRepliesLink &&
                            (safePostUrl ? (
                              <a
                                className="feed-comment__replies-more"
                                href={safePostUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {allSubs.length > 0
                                  ? `View all ${totalSubCount} replies on Dcard ↗`
                                  : `${totalSubCount} ${totalSubCount === 1 ? 'reply' : 'replies'} on Dcard ↗`}
                              </a>
                            ) : (
                              <span className="feed-comment__replies-more">
                                {totalSubCount} {totalSubCount === 1 ? 'reply' : 'replies'}
                              </span>
                            ))}
                        </div>
                      )}
                    </div>
                  </article>
                </Fragment>
              );
            })}
          </div>
          {hiddenCount > 0 && (
            <button type="button" className="btn btn--quiet feed-comments__more" onClick={() => setShowAll(true)}>
              Show all {orderedItems.length} comments ({hiddenCount} more)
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
                        const target = { key: commentMenu.authorKey, label: commentMenu.author.trim() };
                        setCommentMenu(null);
                        toggleHighlightIdentity(target.key, target.label);
                      }}
                    >
                      {highlightedIdentity?.key === commentMenu.authorKey
                        ? `Clear highlight (${commentMenu.author})`
                        : `Highlight comments by ${commentMenu.author}`}
                    </Item>
                    <Item
                      icon="search"
                      onClick={() => {
                        const target = { key: commentMenu.authorKey, label: commentMenu.author.trim() };
                        setCommentMenu(null);
                        setFocusIdentity((cur) => (cur?.key === target.key ? null : target));
                      }}
                    >
                      {focusIdentity?.key === commentMenu.authorKey
                        ? 'Show all authors'
                        : `Only comments by ${commentMenu.author}`}
                    </Item>
                  </>
                )}
                {commentMenu.canBlock &&
                  (commentMenu.blocked ? (
                    <Item
                      icon="eye"
                      onClick={() => {
                        const target = commentMenu.author;
                        const key = commentMenu.authorKey;
                        setCommentMenu(null);
                        unblockCommenter(target, key);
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
                        const key = commentMenu.authorKey;
                        setCommentMenu(null);
                        blockCommenter(target, key);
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
