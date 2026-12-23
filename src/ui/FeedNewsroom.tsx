import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router';
import { feedMuteReason, isFeedCardSensitive, isVaultAdmin } from '../domain/chatSettings';
import { plainText } from '../domain/content';
import { formatDcardCountLabel, formatDcardImpressionsDisplay, formatDcardLikeLabel } from '../domain/dcardParser';
import { feedSourceKey, formatFeedSourceKeyLabel, normalizeSourceKey, type FeedBoardDiscovery } from '../domain/feedAdaptive';
import {
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  FEED_KIND_LABELS,
  feedAuthorKey,
  feedLabelKey,
  groupAndRankFeedCards,
  hasVisualFeedMedia,
  type FeedBriefing,
  type FeedBriefingWindow,
  type FeedCardAi,
  type FeedFeedbackSignal,
  type FeedLabelTrend,
  type FeedStoryCluster,
  type FeedTasteProfile,
  type FeedTasteSuggestion,
  type RankedFeedItem,
} from '../domain/feedDigest';
import {
  effectiveFeedCommentCount,
  feedPreviewExcerpt,
  formatFeedHeader,
  formatRelativeFeedTime,
  isGenericAnonymousAuthor,
  parseFeedTitle,
} from '../domain/feedDisplay';
import { feedPlatformLabel, isFeedPlatform, safeHttpHref } from '../domain/feedParser';
import { decodeEmbedding } from '../domain/photoVision';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import {
  askMyFeed,
  createSpaceFeed,
  enrichFeedDigest,
  fetchFeedBriefing,
  fetchFeedDigestState,
  getRequestAccount,
  saveFeedTasteProfile,
  sendFeedFeedback,
} from '../sync/http';
import type { FeedAiUsage, FeedAskCitation } from '../sync/protocol';
import { AttachedPhotos } from './Attachments';
import { FeedMedia } from './bubbles';
import { isDcardArticleCard } from './DcardComments';
import { selectedWordsIn, useEntryMenu, type MenuExtras } from './EntryMenu';
import {
  putCachedFeedCardAiBatch,
  subscribeFeedCardAiUpdates,
  updateFeedAutoSummarizePrefs,
} from './feedAutoSummarizePrefs';
import { useLiveFeedCommentCounts } from './feedCommentCounts';
import {
  formatFeedCategoryFilterLabel,
  isFeedQuickCategoryActive,
  isFeedQuickSourceActive,
  isFeedQuickTopicActive,
  useFeedQuickFilter,
  type FeedCategoryFilter,
  type FeedGenderFilter,
} from './feedQuickFilter';
import { useReadFeedIds, useReadFeedTimes } from './feedReadState';
import {
  captureFeedListScroll,
  consumePendingFeedScrollRestore,
  getRememberedFeedScroll,
  rememberFeedScroll,
  rememberFeedTopPost,
  restoreFeedListScroll,
  subscribeFeedScrollRestore,
} from './feedSpaceSession';
import { PickMenu, type PickItem } from './FilterPanel';
import { FeedAvatar } from './FeedAvatar';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { isPttArticleCard } from './PttComments';
import { useToast } from './Toast';
import { defaultTargetLanguage, sameLanguageCode } from './translate';
import { markFeedCardEngaged, useFeedScrollSkipObserver, useFeedSignalProfileUpdates } from './useFeedSignals';
import { usePermissions, useViewOnly } from './viewOnly';

export type NewsroomMode = 'for-you' | 'briefing' | 'high-signal' | 'visual' | 'explore' | 'stream';
export type FeedTimeRange = 'all' | '24h' | '3d' | '7d';
export type FeedStreamSort = 'newest' | 'hot' | 'oldest';
export type FeedReadSort = 'read-time' | 'rank';

export interface FeedFilterOption {
  key: string;
  label: string;
  count?: number;
}

const MODE_OPTIONS: readonly { id: NewsroomMode; label: string }[] = [
  { id: 'for-you', label: 'For You' },
  { id: 'stream', label: 'Latest' },
  { id: 'briefing', label: 'Briefing & Trends' },
  { id: 'high-signal', label: 'High Signal' },
  { id: 'visual', label: 'Visual Wall' },
  { id: 'explore', label: 'Explore' },
];

const MODE_LABELS: Record<NewsroomMode, string> = {
  'for-you': 'For You',
  stream: 'Latest',
  briefing: 'Briefing & Trends',
  'high-signal': 'High Signal',
  visual: 'Visual Wall',
  explore: 'Explore',
};

const TIME_OPTIONS: readonly { key: FeedTimeRange; label: string; short: string }[] = [
  { key: 'all', label: 'All time', short: 'Time' },
  { key: '24h', label: 'Last 24h', short: '24h' },
  { key: '3d', label: 'Last 3 days', short: '3d' },
  { key: '7d', label: 'Last 7 days', short: '7d' },
];

const SORT_OPTIONS: readonly { key: FeedStreamSort; label: string }[] = [
  { key: 'newest', label: 'Newest' },
  { key: 'hot', label: 'Hot' },
  { key: 'oldest', label: 'Oldest' },
];

const SORT_LABELS: Record<FeedStreamSort, string> = {
  newest: 'Newest',
  hot: 'Hot',
  oldest: 'Oldest',
};

const READ_SORT_OPTIONS: readonly { key: FeedReadSort; label: string }[] = [
  { key: 'read-time', label: 'Read time' },
  { key: 'rank', label: 'Rank' },
];

const READ_SORT_LABELS: Record<FeedReadSort, string> = {
  'read-time': 'Read time',
  rank: 'Rank',
};

const GENDER_OPTIONS: readonly { key: FeedGenderFilter; label: string; short?: string }[] = [
  { key: '', label: 'All genders' },
  { key: 'M', label: 'Male (藍頭)', short: 'Male' },
  { key: 'F', label: 'Female (粉頭)', short: 'Female' },
  { key: 'other', label: 'Other / Unspecified', short: 'Other' },
];

function parseBriefingWindowParam(search: string): FeedBriefingWindow | null {
  const w = new URLSearchParams(search).get('window');
  return w === '24h' || w === '7d' || w === '30d' ? w : null;
}

const WINDOW_OPTIONS: { key: FeedBriefingWindow; label: string }[] = [
  { key: '24h', label: 'Last 24h' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Overall (30d)' },
];

const WINDOW_MS: Record<FeedBriefingWindow, number> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

function trendBadgeText(t: FeedLabelTrend): string {
  if (t.status === 'new') return 'NEW';
  if (t.status === 'spiking' && t.deltaPct !== null) return `↑ +${t.deltaPct}%`;
  if (t.status === 'rising' && t.deltaPct !== null) return `↗ +${t.deltaPct}%`;
  if (t.status === 'cooling' && t.deltaPct !== null) return `↘ ${t.deltaPct}%`;
  return `${t.recentCount}`;
}

function NewsroomCardMenuHost({
  card,
  extras,
  children,
}: {
  card: NoteCard | TodoCard;
  extras: MenuExtras;
  children: (menu: {
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => void;
    openFromButton: (e: React.MouseEvent<HTMLButtonElement>) => void;
  }) => ReactNode;
}) {
  const menu = useEntryMenu(card, extras);
  return (
    <>
      {children({
        onContextMenu: menu.onContextMenu,
        openFromButton: (e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          menu.openAt({ x: r.right, y: r.bottom + 4 });
        },
      })}
      {menu.view}
    </>
  );
}

export interface FeedNewsroomProps {
  cards: readonly (NoteCard | TodoCard)[];
  vaultId?: string;
  mode: NewsroomMode;
  onModeChange: (next: NewsroomMode) => void;
  filtered?: boolean;
  searchWords?: string;
  chronologicalView: ReactNode;
  /** Optional portal host inside `.page__head > .page__below` so the 1-row filter bar stays pinned on top. */
  filterBarHost?: HTMLElement | null;
  sourceOptions?: readonly FeedFilterOption[];
  sourceFilter?: string;
  sourceFilterLabel?: string;
  onSourceFilterChange?: (key: string) => void;
  categoryFilter?: FeedCategoryFilter | null;
  onCategoryFilterChange?: (category: FeedCategoryFilter | null) => void;
  dcardTopicFilter?: string;
  onDcardTopicFilterChange?: (topic: string) => void;
  dcardTopicFooter?: ReactNode;
  genderFilter?: FeedGenderFilter;
  showGenderFilter?: boolean;
  onGenderFilterChange?: (next: FeedGenderFilter) => void;
  readFilter?: 'unread' | 'read' | 'all';
  readCount?: number;
  readHiddenCount?: number;
  onReadFilterChange?: (next: 'unread' | 'read' | 'all') => void;
  readSort?: FeedReadSort;
  onReadSortChange?: (next: FeedReadSort) => void;
  timeRange?: FeedTimeRange;
  onTimeRangeChange?: (next: FeedTimeRange) => void;
  pinnedOnly?: boolean;
  hasPinned?: boolean;
  onPinnedOnlyChange?: (next: boolean) => void;
  showSensitive?: boolean;
  hasSensitiveBoards?: boolean;
  sensitiveHiddenCount?: number;
  onShowSensitiveChange?: (next: boolean) => void;
  streamSort?: FeedStreamSort;
  onStreamSortChange?: (next: FeedStreamSort) => void;
  /** Optional atomic reset handler so clearing multiple URL-backed filters happens in a single navigation. */
  onClearAllFilters?: () => void;
  /** Incremented on explicit feed reload/sync to unfreeze and re-snapshot For You ranking order. */
  refreshSeq?: number;
}

export default function FeedNewsroom({
  cards,
  vaultId,
  mode,
  onModeChange,
  filtered = false,
  searchWords = '',
  chronologicalView,
  filterBarHost = null,
  sourceOptions = [],
  sourceFilter = '',
  sourceFilterLabel = 'Source',
  onSourceFilterChange,
  categoryFilter = null,
  onCategoryFilterChange,
  dcardTopicFilter = '',
  onDcardTopicFilterChange,
  dcardTopicFooter = null,
  genderFilter = '',
  showGenderFilter = false,
  onGenderFilterChange,
  readFilter = 'unread',
  readCount = 0,
  readHiddenCount = 0,
  onReadFilterChange,
  readSort = 'read-time',
  onReadSortChange,
  timeRange = 'all',
  onTimeRangeChange,
  pinnedOnly = false,
  hasPinned = false,
  onPinnedOnlyChange,
  showSensitive = false,
  hasSensitiveBoards = false,
  sensitiveHiddenCount = 0,
  onShowSensitiveChange,
  streamSort = 'newest',
  onStreamSortChange,
  onClearAllFilters,
  refreshSeq = 0,
}: FeedNewsroomProps) {
  const { repo, engine, accountId, latest } = useServices();
  const vaults = useCardsSelect((v) => v.vaults);
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const location = useLocation();
  const readFeedIds = useReadFeedIds();
  const readFeedTimes = useReadFeedTimes();
  const liveCommentCounts = useLiveFeedCommentCounts();
  const quickFilter = useFeedQuickFilter();
  const toast = useToast();

  const mountedRef = useRef(true);
  const vaultIdRef = useRef(vaultId);
  vaultIdRef.current = vaultId;
  const stateReqRef = useRef(0);
  const enrichSeqRef = useRef(0);
  const briefingReqRef = useRef(0);
  const askReqRef = useRef(0);
  const profileSeqRef = useRef(0);
  const voteSeqByCardRef = useRef<Map<string, number>>(new Map());
  const weightQueueRef = useRef<Promise<void>>(Promise.resolve());
  const profileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const lastConfirmedProfileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const loadedVaultKeyRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [selectedLabel, setSelectedLabel] = useState<string>('');

  // Server digest state
  const [loading, setLoading] = useState(true);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiAvailable, setAiAvailable] = useState(true);
  const [usage, setUsage] = useState<FeedAiUsage | null>(null);
  const [enrichments, setEnrichments] = useState<Map<string, FeedCardAi>>(() => new Map());
  const [rawEmbeddings, setRawEmbeddings] = useState<Record<string, string>>({});
  const [discoveries, setDiscoveries] = useState<FeedBoardDiscovery[]>([]);
  const [dismissedDiscoveries, setDismissedDiscoveries] = useState<Set<string>>(() => new Set());
  const [followingBoard, setFollowingBoard] = useState<string | null>(null);

  // Live profile & votes (used by Taste Check-In, button aria-pressed states, etc.)
  const [profile, setProfile] = useState<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const [votes, setVotes] = useState<Map<string, -1 | 0 | 1>>(() => new Map());

  // Frozen ranking snapshot so opening a post or voting never jumps cards or shifts scores mid-scroll.
  const [rankingProfile, setRankingProfile] = useState<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const [rankingVotes, setRankingVotes] = useState<Map<string, -1 | 0 | 1>>(() => new Map());
  const [rankingNow, setRankingNow] = useState(() => Date.now());
  const latestLiveRef = useRef({ profile, votes });
  latestLiveRef.current = { profile, votes };
  useEffect(() => {
    if (refreshSeq <= 0) return;
    const nowMs = Date.now();
    setRankingProfile(latestLiveRef.current.profile);
    setRankingVotes(new Map(latestLiveRef.current.votes));
    setRankingNow(nowMs);
    setNowTick(nowMs);
  }, [refreshSeq]);

  const [enriching, setEnriching] = useState(false);
  const [savingCheckIn, setSavingCheckIn] = useState(false);
  const [latestMorningBriefing, setLatestMorningBriefing] = useState<FeedBriefing | null>(null);
  const [morningBannerDismissed, setMorningBannerDismissed] = useState(false);
  const storyListRef = useRef<HTMLDivElement | null>(null);

  // Card expansion & muffled peek state
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set());
  const [expandedWhy, setExpandedWhy] = useState<Set<string>>(() => new Set());
  const [peekedMuted, setPeekedMuted] = useState<Set<string>>(() => new Set());

  // Briefing & Trends state (honors `?window=24h` deep-links from Morning Briefing Web Push notifications).
  const [briefingWindow, setBriefingWindow] = useState<FeedBriefingWindow>(() => parseBriefingWindowParam(location.search) ?? '7d');
  useEffect(() => {
    const w = parseBriefingWindowParam(location.search);
    if (w) setBriefingWindow(w);
  }, [location.search]);
  const [briefing, setBriefing] = useState<FeedBriefing | null>(null);
  const [briefingLoading, setBriefingLoading] = useState(false);
  const [briefingError, setBriefingError] = useState<string | null>(null);

  // Ask My Feed Q&A state
  const [askQuestion, setAskQuestion] = useState('');
  const [askLoading, setAskLoading] = useState(false);
  const [askResult, setAskResult] = useState<{ answer: string; citations: FeedAskCitation[]; cardCount: number } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);

  // Relative age clock (display only — never triggers re-ranking).
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const prevCardCountRef = useRef(cards.length);
  useEffect(() => {
    if (cards.length > prevCardCountRef.current) setNowTick(Date.now());
    prevCardCountRef.current = cards.length;
  }, [cards.length]);

  useEffect(() => {
    setSelectedLabel('');
    enrichSeqRef.current++;
    briefingReqRef.current++;
    setBriefing(null);
    setBriefingError(null);
    setDiscoveries([]);
    setLatestMorningBriefing(null);
    setMorningBannerDismissed(false);
    setRankingNow(Date.now());
  }, [vaultId]);

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const currentVault = vaultId ? vaultById.get(vaultId) : undefined;
  const currentSpaceName = currentVault?.name;
  const canManageCurrentFeedSpace = !!vaultId && isVaultAdmin(currentVault?.role);
  const isVaultCloudAiAllowed = useCallback(
    (v: (typeof vaults)[number] | undefined) =>
      !!v &&
      !v.encryption &&
      v.lock !== 'pin' &&
      !v.pin &&
      !v.hidden &&
      !v.members_need_pin &&
      !v.withheld &&
      vaultAllowsCloudTranslate(v),
    [],
  );
  const cloudAiAllowed = aiAvailable && (!currentVault || isVaultCloudAiAllowed(currentVault));
  const canMutateTaste = !viewOnly && profileLoaded && !loadError && !loading;

  const canTrackCardSignals = useCallback(
    (card: NoteCard | TodoCard) => {
      if (viewOnly || !card.feed || card.deleted || card.archived || card.template || card.seq <= 0) return false;
      const v = vaultById.get(card.vaultId);
      return (
        !!v &&
        !v.encryption &&
        v.lock !== 'pin' &&
        !v.pin &&
        !v.hidden &&
        !v.members_need_pin &&
        !v.withheld &&
        vaultAllowsCloudTranslate(v)
      );
    },
    [viewOnly, vaultById],
  );

  const cardById = useMemo(() => {
    const map = new Map<string, NoteCard | TodoCard>();
    for (const c of cards) map.set(c.id, c);
    return map;
  }, [cards]);

  const feedScrollPath = `${location.pathname}${location.search}`;
  const restoredForViewRef = useRef<string | null>(null);
  const stopRestoreRef = useRef<(() => void) | null>(null);

  // Persist FeedNewsroom scroll position continuously while browsing (ignored when a full-page post overlay covers the stream)
  // and restore it seamlessly when returning from another space or closing a restored feed post.
  // Never write on useEffect cleanup, because a sibling route's useLayoutEffect may have already reset window.scrollY to 0.
  useEffect(() => {
    if (mode === 'stream') return;
    const onScroll = () => {
      if (document.querySelector('.feed-post-page')) return;
      rememberFeedScroll(accountId, feedScrollPath, captureFeedListScroll(storyListRef.current));
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
    };
  }, [accountId, feedScrollPath, mode]);

  useLayoutEffect(() => {
    if (mode === 'stream') return;
    const viewKey = `${accountId}::${feedScrollPath}::${mode}`;
    if (restoredForViewRef.current === viewKey) return;
    if (cards.length === 0) return;
    restoredForViewRef.current = viewKey;
    const saved = getRememberedFeedScroll(accountId, feedScrollPath);
    if (!saved) {
      if (!document.querySelector('.feed-post-page')) {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      return;
    }
    stopRestoreRef.current?.();
    stopRestoreRef.current = restoreFeedListScroll(saved, storyListRef.current);
  }, [accountId, feedScrollPath, mode, cards.length]);

  useEffect(() => {
    if (mode === 'stream') return;
    return subscribeFeedScrollRestore(() => {
      if (!consumePendingFeedScrollRestore(accountId, feedScrollPath)) return;
      const saved = getRememberedFeedScroll(accountId, feedScrollPath);
      if (!saved) return;
      stopRestoreRef.current?.();
      stopRestoreRef.current = restoreFeedListScroll(saved, storyListRef.current);
    });
  }, [accountId, feedScrollPath, mode]);

  useEffect(
    () => () => {
      stopRestoreRef.current?.();
      stopRestoreRef.current = null;
    },
    [],
  );

  // Respect per-Space Tapestry soft-mute mufflers across every Newsroom mode.
  const muteReasonByCard = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      if (!c.feed) continue;
      const settings = vaultById.get(c.vaultId)?.chat?.feed;
      if (!settings?.mutedKeywords?.length && !settings?.mutedAuthors?.length) continue;
      const reason = feedMuteReason(c.feed, `${c.title} ${plainText(c.content)}`, settings);
      if (reason) map.set(c.id, reason);
    }
    return map;
  }, [cards, vaultById]);

  const unmutedCards = useMemo(() => cards.filter((c) => !muteReasonByCard.has(c.id)), [cards, muteReasonByCard]);
  const mutedCards = useMemo(() => cards.filter((c) => muteReasonByCard.has(c.id)), [cards, muteReasonByCard]);

  const effectiveLang = profile.lang || defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);

  // Derive visible unenriched IDs live from visible non-muted, cloud-AI-allowed cards + active digest language.
  const visibleUnenrichedIds = useMemo(() => {
    const out: string[] = [];
    for (const c of unmutedCards) {
      if (!c.feed) continue;
      const v = vaultById.get(c.vaultId);
      if (!isVaultCloudAiAllowed(v)) continue;
      const e = enrichments.get(c.id);
      if (!e || !sameLanguageCode(e.lang, effectiveLang)) out.push(c.id);
    }
    return out;
  }, [unmutedCards, vaultById, isVaultCloudAiAllowed, enrichments, effectiveLang]);

  const applyServerProfile = useCallback(
    (raw: FeedTasteProfile, seq: number, opts: { rerank?: boolean } = {}) => {
      const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
      lastConfirmedProfileRef.current = p;
      if (!mountedRef.current || seq !== profileSeqRef.current) return;
      profileRef.current = p;
      setProfile(p);
      updateFeedAutoSummarizePrefs(accountId, p);
      if (opts.rerank) {
        setRankingProfile(p);
        setRankingNow(Date.now());
      }
    },
    [accountId],
  );

  const loadState = useCallback(async () => {
    const reqId = ++stateReqRef.current;
    const profSeq = ++profileSeqRef.current;
    const targetKey = vaultId ?? '__all__';
    setLoading(true);
    setLoadError(null);
    try {
      const browserLang = defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
      const res = await fetchFeedDigestState({ vaultId, limit: 300, lang: browserLang }, accountId);
      if (!mountedRef.current || reqId !== stateReqRef.current) return;
      const aiMap = new Map<string, FeedCardAi>();
      for (const e of res.enrichments) aiMap.set(e.cardId, e);
      const voteMap = new Map<string, -1 | 0 | 1>();
      for (const [k, v] of Object.entries(res.votes)) voteMap.set(k, v);
      setEnrichments(aiMap);
      setRawEmbeddings(res.embeddings ?? {});
      setDiscoveries(res.discoveries ?? []);
      if (profSeq === profileSeqRef.current) {
        const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...res.profile };
        profileRef.current = p;
        lastConfirmedProfileRef.current = p;
        setProfile(p);
        updateFeedAutoSummarizePrefs(accountId, p);
        setRankingProfile(p);
        setRankingNow(Date.now());
        setVotes(voteMap);
        setRankingVotes(new Map(voteMap));
      }
      const skipVaultIds = new Set(latest().vaults.filter((v) => !isVaultCloudAiAllowed(v)).map((v) => v.id));
      putCachedFeedCardAiBatch(accountId, res.enrichments, { skipVaultIds });
      setProfileLoaded(true);
      loadedVaultKeyRef.current = targetKey;
      setUsage(res.usage);
      setAiAvailable(res.aiAvailable);
      setLatestMorningBriefing(res.latestMorningBriefing ?? null);
    } catch (err) {
      if (mountedRef.current && reqId === stateReqRef.current) {
        setLoadError(err instanceof Error ? err.message : 'Could not load AI feed digest.');
      }
    } finally {
      if (mountedRef.current && reqId === stateReqRef.current) setLoading(false);
    }
  }, [vaultId, accountId, latest, isVaultCloudAiAllowed]);

  useEffect(() => {
    setEnriching(false);
    void loadState();
  }, [loadState]);

  // Background implicit signal batches update learned state silently without changing displayed scores or list order!
  useFeedSignalProfileUpdates((updatedProfile) => {
    if (!mountedRef.current) return;
    const merged: FeedTasteProfile = {
      ...profileRef.current,
      learnedLabels: updatedProfile.learnedLabels,
      learnedAuthors: updatedProfile.learnedAuthors,
      learnedKinds: updatedProfile.learnedKinds,
      learnedKeywords: updatedProfile.learnedKeywords,
      sourceStats: updatedProfile.sourceStats,
      posVec: updatedProfile.posVec,
      negVec: updatedProfile.negVec,
      readingBudget: updatedProfile.readingBudget,
    };
    profileRef.current = merged;
    setProfile(merged);
  });

  useEffect(() => {
    return subscribeFeedCardAiUpdates((updatedAccountId, items) => {
      if (!mountedRef.current || updatedAccountId !== accountId) return;
      setEnrichments((cur) => {
        const next = new Map(cur);
        for (const item of items) next.set(item.cardId, item);
        return next;
      });
    });
  }, [accountId]);

  const handleEnrich = useCallback(async () => {
    if (viewOnly || !cloudAiAllowed || enriching) return;
    // Send up to 40 visible unenriched cards so shared public-URL cache hits hydrate at 0 quota while capping fresh LLM work to 10.
    const targetIds = visibleUnenrichedIds.slice(0, 40);
    const targetVaultId = vaultId;
    const seq = ++enrichSeqRef.current;
    setEnriching(true);
    try {
      const res = await enrichFeedDigest(
        {
          ...(targetIds.length > 0 ? { cardIds: targetIds } : {}),
          vaultId: targetVaultId,
          lang: effectiveLang,
          maxItems: 10,
        },
        accountId,
      );
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId || seq !== enrichSeqRef.current) return;
      if (res.enriched.length > 0) {
        setEnrichments((cur) => {
          const next = new Map(cur);
          for (const e of res.enriched) next.set(e.cardId, e);
          return next;
        });
        const skipVaultIds = new Set(latest().vaults.filter((v) => !isVaultCloudAiAllowed(v)).map((v) => v.id));
        putCachedFeedCardAiBatch(accountId, res.enriched, { skipVaultIds });
        setNowTick(Date.now());
      }
      if (res.embeddings && Object.keys(res.embeddings).length > 0) {
        setRawEmbeddings((cur) => ({ ...cur, ...res.embeddings }));
      }
      setUsage(res.usage);
      const remaining = Math.max(0, visibleUnenrichedIds.length - res.enriched.length);
      const cacheHits = res.cacheHits ?? 0;
      const freshCount = res.freshCount ?? Math.max(0, res.enriched.length - cacheHits);
      toast(
        res.enriched.length > 0
          ? cacheHits > 0 && freshCount === 0
            ? `Loaded ${cacheHits} cached AI ${cacheHits === 1 ? 'digest' : 'digests'} (0 quota)${remaining > 0 ? ` · ${remaining} remaining` : ''}`
            : cacheHits > 0
              ? `AI digested ${res.enriched.length} posts (${cacheHits} cached · ${freshCount} new)${remaining > 0 ? ` · ${remaining} remaining` : ''}`
              : `AI digested ${res.enriched.length} ${res.enriched.length === 1 ? 'post' : 'posts'}${remaining > 0 ? ` · ${remaining} remaining` : ''}`
          : 'All visible feed posts are already digested',
      );
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId && seq === enrichSeqRef.current) {
        toast(err instanceof Error ? err.message : 'Could not run AI digest.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId && seq === enrichSeqRef.current) setEnriching(false);
    }
  }, [viewOnly, cloudAiAllowed, enriching, visibleUnenrichedIds, vaultId, effectiveLang, toast, accountId, latest, isVaultCloudAiAllowed]);

  const loadBriefing = useCallback(
    async (opts: { windowKey?: FeedBriefingWindow; label?: string; force?: boolean } = {}) => {
      if (viewOnly || !cloudAiAllowed) return;
      const win = opts.windowKey ?? briefingWindow;
      const lbl = opts.label !== undefined ? opts.label : selectedLabel;
      const reqId = ++briefingReqRef.current;
      setBriefingLoading(true);
      setBriefingError(null);
      if (!opts.force) setBriefing(null);
      try {
        const res = await fetchFeedBriefing({
          windowKey: win,
          label: lbl || undefined,
          vaultId,
          lang: effectiveLang,
          force: opts.force,
        });
        if (!mountedRef.current || reqId !== briefingReqRef.current) return;
        setBriefing(res.briefing);
        if (win === '24h' && !lbl && !vaultId && res.briefing.cardCount > 0) {
          setLatestMorningBriefing(res.briefing);
        }
        setUsage(res.usage);
      } catch (err) {
        if (mountedRef.current && reqId === briefingReqRef.current) {
          setBriefingError(err instanceof Error ? err.message : 'Could not load AI briefing.');
        }
      } finally {
        if (mountedRef.current && reqId === briefingReqRef.current) setBriefingLoading(false);
      }
    },
    [viewOnly, cloudAiAllowed, briefingWindow, selectedLabel, vaultId, effectiveLang],
  );

  const hasCards = unmutedCards.length > 0;
  const currentVaultKey = vaultId ?? '__all__';
  useEffect(() => {
    if (mode !== 'briefing' || loading || loadError || loadedVaultKeyRef.current !== currentVaultKey) return;
    if (!hasCards || !cloudAiAllowed) {
      briefingReqRef.current++;
      setBriefing(null);
      setBriefingError(null);
      setBriefingLoading(false);
      return;
    }
    if (
      briefingWindow === '24h' &&
      !selectedLabel &&
      !vaultId &&
      latestMorningBriefing &&
      sameLanguageCode(latestMorningBriefing.lang, effectiveLang)
    ) {
      briefingReqRef.current++;
      setBriefing(latestMorningBriefing);
      setBriefingError(null);
      setBriefingLoading(false);
      return;
    }
    if (viewOnly) {
      briefingReqRef.current++;
      setBriefing(null);
      setBriefingError(null);
      setBriefingLoading(false);
      return;
    }
    void loadBriefing({ windowKey: briefingWindow, label: selectedLabel });
  }, [
    mode,
    briefingWindow,
    selectedLabel,
    loading,
    loadError,
    currentVaultKey,
    hasCards,
    cloudAiAllowed,
    viewOnly,
    vaultId,
    latestMorningBriefing,
    effectiveLang,
    loadBriefing,
  ]);

  useEffect(() => {
    askReqRef.current++;
    setAskResult(null);
    setAskError(null);
  }, [vaultId, briefingWindow, selectedLabel]);

  const handleApplyCheckIn = async (items: readonly FeedTasteSuggestion[], dismissAfter: boolean) => {
    if (savingCheckIn || !canMutateTaste || !items.length) return;
    const seq = ++profileSeqRef.current;
    setSavingCheckIn(true);
    try {
      const cur = profileRef.current;
      const nextLabelWeights = { ...cur.labelWeights };
      const nextAuthorWeights = { ...cur.authorWeights };
      const nextKindWeights = { ...cur.kindWeights };
      const nextSourceWeights = { ...(cur.sourceWeights ?? {}) };
      let touchedLabels = false;
      let touchedAuthors = false;
      let touchedKinds = false;
      let touchedSources = false;
      for (const s of items) {
        if (s.bucket === 'labelWeights') {
          nextLabelWeights[s.key] = s.suggestedWeight;
          touchedLabels = true;
        } else if (s.bucket === 'authorWeights') {
          nextAuthorWeights[s.key] = s.suggestedWeight;
          touchedAuthors = true;
        } else if (s.bucket === 'kindWeights') {
          nextKindWeights[s.key] = s.suggestedWeight;
          touchedKinds = true;
        } else if (s.bucket === 'sourceWeights') {
          nextSourceWeights[s.key] = s.suggestedWeight;
          touchedSources = true;
        }
      }
      const res = await saveFeedTasteProfile({
        ...(touchedLabels ? { labelWeights: nextLabelWeights } : {}),
        ...(touchedAuthors ? { authorWeights: nextAuthorWeights } : {}),
        ...(touchedKinds ? { kindWeights: nextKindWeights } : {}),
        ...(touchedSources ? { sourceWeights: nextSourceWeights } : {}),
        ...(dismissAfter ? { dismissCheckIn: true } : {}),
      });
      if (!mountedRef.current) return;
      applyServerProfile(res.profile, seq, { rerank: true });
      setLatestMorningBriefing(null);
      toast(
        items.length === 1
          ? `Locked in ${items[0].suggestedWeight > 0 ? 'boost' : 'less'} for ${items[0].display}`
          : `Applied ${items.length} taste check-in preferences`,
      );
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not apply taste check-in.');
    } finally {
      if (mountedRef.current) setSavingCheckIn(false);
    }
  };

  const handleDismissCheckIn = async () => {
    if (savingCheckIn || !canMutateTaste) return;
    const seq = ++profileSeqRef.current;
    setSavingCheckIn(true);
    try {
      const res = await saveFeedTasteProfile({ dismissCheckIn: true });
      if (mountedRef.current) {
        applyServerProfile(res.profile, seq);
        toast('Taste check-in snoozed for 7 days');
      }
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not dismiss check-in.');
    } finally {
      if (mountedRef.current) setSavingCheckIn(false);
    }
  };

  const handleOpenMorningBriefing = () => {
    if (latestMorningBriefing) setBriefing(latestMorningBriefing);
    setSelectedLabel('');
    setBriefingWindow('24h');
    onModeChange('briefing');
  };

  const adjustWeight = (
    bucket: 'labelWeights' | 'authorWeights' | 'kindWeights' | 'sourceWeights',
    rawKey: string,
    nextVal: number,
    toastLabel: string,
  ): Promise<void> => {
    if (!canMutateTaste) return Promise.resolve();
    const key =
      bucket === 'authorWeights'
        ? feedAuthorKey(rawKey)
        : bucket === 'labelWeights'
          ? feedLabelKey(rawKey)
          : bucket === 'sourceWeights'
            ? normalizeSourceKey(rawKey)
            : rawKey;
    if (!key) return Promise.resolve();
    const targetAccountId = accountId;
    const seq = ++profileSeqRef.current;
    const cur = profileRef.current;
    const curBucketMap = cur[bucket] ?? {};
    const nextMapSnapshot = { ...curBucketMap };
    if (nextVal === 0) delete nextMapSnapshot[key];
    else nextMapSnapshot[key] = nextVal;
    const optimistic = { ...cur, [bucket]: nextMapSnapshot };
    profileRef.current = optimistic;
    setProfile(optimistic);

    // Serialize server writes so rapid chip toggles in the same bucket compose cleanly and never overwrite each other.
    const run = async () => {
      if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
      const latestBucketMap = { ...(profileRef.current[bucket] ?? {}) };
      try {
        const res = await saveFeedTasteProfile({ [bucket]: latestBucketMap }, targetAccountId);
        applyServerProfile(res.profile, seq, { rerank: true });
        if (mountedRef.current) {
          setLatestMorningBriefing(null);
          toast(toastLabel);
        }
      } catch (err) {
        if (seq === profileSeqRef.current) {
          const confirmed = lastConfirmedProfileRef.current;
          profileRef.current = confirmed;
          if (mountedRef.current) setProfile(confirmed);
        }
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not update weight.');
      }
    };
    const queued = weightQueueRef.current.then(run, run);
    weightQueueRef.current = queued;
    return queued;
  };

  const handleSignal = async (card: NoteCard | TodoCard, signal: FeedFeedbackSignal) => {
    if (!canTrackCardSignals(card)) return;
    if (signal !== 'skip' && signal !== 'dismiss' && signal !== 'vote_down') {
      markFeedCardEngaged(card.id);
    }
    const isVote = signal === 'vote_up' || signal === 'vote_down' || signal === 'vote_clear';
    const prevVote = votes.get(card.id) ?? 0;
    const seq = ++profileSeqRef.current;
    let voteSeq = 0;
    if (isVote) {
      voteSeq = (voteSeqByCardRef.current.get(card.id) ?? 0) + 1;
      voteSeqByCardRef.current.set(card.id, voteSeq);
      const nextVote: -1 | 0 | 1 = signal === 'vote_up' ? 1 : signal === 'vote_down' ? -1 : 0;
      setVotes((cur) => {
        const next = new Map(cur);
        if (nextVote === 0) next.delete(card.id);
        else next.set(card.id, nextVote);
        return next;
      });
    }
    try {
      const res = await sendFeedFeedback(card.id, signal);
      if (!mountedRef.current) return;
      // Keep current list order & scores frozen while browsing; new preferences take effect on next visit.
      applyServerProfile(res.profile, seq, { rerank: false });
      if (isVote && voteSeqByCardRef.current.get(card.id) === voteSeq) {
        setVotes((cur) => {
          const next = new Map(cur);
          if (res.vote === 0) next.delete(card.id);
          else next.set(card.id, res.vote);
          return next;
        });
      }
      if (signal === 'vote_up') toast('Boosted similar topics & author');
      else if (signal === 'vote_down') toast('Dialed down similar topics & author');
    } catch (err) {
      if (mountedRef.current && isVote) {
        if (voteSeqByCardRef.current.get(card.id) === voteSeq) {
          setVotes((cur) => {
            const next = new Map(cur);
            if (prevVote === 0) next.delete(card.id);
            else next.set(card.id, prevVote);
            return next;
          });
        }
        toast(err instanceof Error ? err.message : 'Could not save feedback.');
      }
    }
  };

  const handleOpenCard = (card: NoteCard | TodoCard) => {
    markFeedCardEngaged(card.id);
    void navigate(cardPath(card), { state: sheetState(location, card) });
  };

  const handleOpenComments = (card: NoteCard | TodoCard) => {
    markFeedCardEngaged(card.id);
    void navigate(cardPath(card), { state: sheetState(location, card, { feedComments: true }) });
  };

  const followTargetVault = useMemo(() => {
    const isWritableOpen = (v: typeof vaults[number] | undefined) =>
      !!v && !v.encryption && !v.withheld && isVaultAdmin(v.role);
    const currentIsPtt =
      !!currentVault &&
      (/^ptt\b/i.test(currentVault.name.trim()) ||
        cards.some((c) => c.vaultId === currentVault.id && c.feed?.platform === 'ptt'));
    return (
      (currentIsPtt && isWritableOpen(currentVault) ? currentVault : undefined) ??
      vaults.find((v) => isWritableOpen(v) && /^ptt\b/i.test(v.name.trim())) ??
      (() => {
        const pttCard = cards.find((c) => c.feed?.platform === 'ptt' && isWritableOpen(vaultById.get(c.vaultId)));
        return pttCard ? vaultById.get(pttCard.vaultId) : undefined;
      })()
    );
  }, [vaults, currentVault, cards, vaultById]);

  const handleFollowDiscovery = async (disc: FeedBoardDiscovery) => {
    if (followingBoard || viewOnly) return;
    const targetVault = followTargetVault;
    if (!targetVault) {
      toast('Open or create a PTT Space first to follow this board.');
      return;
    }
    const startedVaultId = vaultId;
    setFollowingBoard(disc.board);
    try {
      const res = await createSpaceFeed(targetVault.id, {
        kind: 'rss',
        platform: 'ptt',
        pttBoard: disc.board,
        minPush: 0,
        skipAnnouncements: true,
        intervalMinutes: 30,
      });
      void engine.sync().catch(() => undefined);
      if (!mountedRef.current || vaultIdRef.current !== startedVaultId) return;
      setDiscoveries((cur) => cur.filter((d) => d.board !== disc.board));
      const imported = res.imported ?? 0;
      toast(
        imported > 0
          ? `Following PTT ${disc.board} in “${targetVault.name}” · ${imported} posts imported`
          : `Following PTT ${disc.board} in “${targetVault.name}”`,
      );
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === startedVaultId) {
        toast(err instanceof Error ? err.message : `Could not follow PTT ${disc.board}.`);
      }
    } finally {
      if (mountedRef.current) setFollowingBoard(null);
    }
  };

  const handlePinCard = async (card: NoteCard | TodoCard) => {
    if (viewOnly || !may(card).pin || card.archived || card.template) return;
    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
    try {
      await repo.update(card.id, { pinnedAt: pinned ? null : Date.now() });
      if (!pinned) void handleSignal(card, 'pin');
      toast(pinned ? 'Unpinned' : 'Pinned (kept forever & boosted in algo)');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update pin.');
    }
  };

  const handleAsk = async (e: FormEvent) => {
    e.preventDefault();
    const q = askQuestion.trim();
    if (viewOnly || !cloudAiAllowed || q.length < 2 || askLoading) return;
    const reqId = ++askReqRef.current;
    setAskLoading(true);
    setAskError(null);
    try {
      const res = await askMyFeed({
        question: q,
        windowKey: briefingWindow,
        label: selectedLabel || undefined,
        vaultId,
        lang: effectiveLang,
      });
      if (!mountedRef.current || reqId !== askReqRef.current) return;
      setAskResult({ answer: res.answer, citations: res.citations, cardCount: res.cardCount });
      setUsage(res.usage);
    } catch (err) {
      if (mountedRef.current && reqId === askReqRef.current) {
        setAskError(err instanceof Error ? err.message : 'Could not answer that question.');
      }
    } finally {
      if (mountedRef.current && reqId === askReqRef.current) setAskLoading(false);
    }
  };

  // Computed trends and frozen-snapshot ranked clusters (strictly excluding muted posts!)
  const trends = useMemo(
    () => computeLabelTrends(unmutedCards, enrichments, nowTick, WINDOW_MS[briefingWindow]),
    [unmutedCards, enrichments, nowTick, briefingWindow],
  );

  const embeddingsByCard = useMemo(() => {
    const map = new Map<string, Int8Array>();
    for (const [id, b64] of Object.entries(rawEmbeddings)) {
      const vec = decodeEmbedding(b64);
      if (vec) map.set(id, vec);
    }
    return map;
  }, [rawEmbeddings]);

  const needsClusters = mode !== 'stream' && mode !== 'briefing';
  const highSignalOnly = mode === 'high-signal';
  const exploreMode = mode === 'explore';
  const clusters = useMemo(() => {
    if (!needsClusters) return [] as FeedStoryCluster[];
    const ranked = groupAndRankFeedCards(unmutedCards, enrichments, rankingProfile, rankingVotes, rankingNow, {
      filterLabel: selectedLabel || undefined,
      highSignalOnly,
      exploreMode,
      embeddingsByCard,
    });
    if (readFilter === 'read' && readSort === 'read-time') {
      const clusterReadAt = (c: FeedStoryCluster) => {
        let best = readFeedTimes.get(c.primary.card.id) ?? 0;
        for (const rel of c.related) {
          const ts = readFeedTimes.get(rel.card.id) ?? 0;
          if (ts > best) best = ts;
        }
        return best;
      };
      return [...ranked].sort(
        (a, b) =>
          clusterReadAt(b) - clusterReadAt(a) ||
          b.score - a.score ||
          b.primary.card.createdAt - a.primary.card.createdAt,
      );
    }
    return ranked;
  }, [
    needsClusters,
    unmutedCards,
    enrichments,
    rankingProfile,
    rankingVotes,
    rankingNow,
    selectedLabel,
    highSignalOnly,
    exploreMode,
    embeddingsByCard,
    readFilter,
    readSort,
    readFeedTimes,
  ]);

  const skipTrackKey = useMemo(() => clusters.map((c) => c.primary.card.id).join(','), [clusters]);

  // Publish the personalized #1 top post of an unfiltered For You feed space so the sidebar shows the exact top post.
  const topForYouCardId =
    !filtered &&
    !searchWords &&
    !selectedLabel &&
    mode === 'for-you' &&
    readFilter === 'unread' &&
    !showSensitive &&
    currentVault?.chat?.feed?.defaultMode !== 'latest'
      ? (clusters[0]?.primary.card.id ?? null)
      : undefined;
  useEffect(() => {
    if (!vaultId || topForYouCardId === undefined) return;
    rememberFeedTopPost(accountId, vaultId, topForYouCardId);
  }, [accountId, vaultId, topForYouCardId]);
  const currentVaultTrackable =
    !currentVault ||
    (!currentVault.encryption &&
      currentVault.lock !== 'pin' &&
      !currentVault.pin &&
      !currentVault.hidden &&
      !currentVault.members_need_pin &&
      !currentVault.withheld &&
      vaultAllowsCloudTranslate(currentVault));
  useFeedScrollSkipObserver(
    storyListRef,
    !viewOnly && currentVaultTrackable && (mode === 'for-you' || mode === 'high-signal' || mode === 'explore'),
    `${mode}:${skipTrackKey}`,
  );

  const visualItems = useMemo(() => {
    if (mode !== 'visual') return [] as RankedFeedItem[];
    const out: RankedFeedItem[] = [];
    for (const c of clusters) {
      if (hasVisualFeedMedia(c.primary.card, c.primary.ai)) out.push(c.primary);
      for (const rel of c.related) {
        if (hasVisualFeedMedia(rel.card, rel.ai)) out.push(rel);
      }
    }
    if (readFilter === 'read' && readSort === 'read-time') {
      return [...out].sort(
        (a, b) =>
          (readFeedTimes.get(b.card.id) ?? 0) - (readFeedTimes.get(a.card.id) ?? 0) ||
          b.score - a.score ||
          b.card.createdAt - a.card.createdAt,
      );
    }
    return out;
  }, [mode, clusters, readFilter, readSort, readFeedTimes]);

  const labelDisplayByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of trends) map.set(t.key, t.label);
    for (const e of enrichments.values()) {
      for (const lbl of e.labels) {
        const k = feedLabelKey(lbl);
        if (k && !map.has(k)) map.set(k, lbl);
      }
    }
    return map;
  }, [trends, enrichments]);

  const checkInSuggestions = useMemo(
    () => computeTasteCheckInSuggestions(profile, labelDisplayByKey, nowTick),
    [profile, labelDisplayByKey, nowTick],
  );

  const visibleDiscoveries = useMemo(
    () => discoveries.filter((d) => !dismissedDiscoveries.has(d.board)),
    [discoveries, dismissedDiscoveries],
  );

  const toggleSet = (setter: (fn: (cur: Set<string>) => Set<string>) => void, id: string) => {
    setter((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const cardMenuExtras = (card: NoteCard | TodoCard): MenuExtras => {
    const vote = votes.get(card.id) ?? 0;
    const trackable = canTrackCardSignals(card);
    return {
      open: () => handleOpenCard(card),
      feedVote: vote,
      onFeedMore: trackable ? () => void handleSignal(card, vote === 1 ? 'vote_clear' : 'vote_up') : undefined,
      onFeedLess: trackable ? () => void handleSignal(card, vote === -1 ? 'vote_clear' : 'vote_down') : undefined,
      onFeedPin: () => void handlePinCard(card),
      onFeedOpenOriginal: trackable ? () => void handleSignal(card, 'open') : undefined,
      hideSelect: true,
    };
  };

  const renderCardActions = (item: RankedFeedItem) => {
    const { card } = item;
    const effectiveCount = effectiveFeedCommentCount(card.feed, liveCommentCounts.get(card.id));
    const hasExternalComments = isPttArticleCard(card) || (isDcardArticleCard(card) && effectiveCount > 0);
    const dcardLikes = isDcardArticleCard(card) ? formatDcardLikeLabel(card.feed?.dcardLikeCount) : '';
    const dcardSaved = isDcardArticleCard(card) ? formatDcardCountLabel(card.feed?.dcardCollectionCount) : '';
    const dcardImp = isDcardArticleCard(card)
      ? formatDcardImpressionsDisplay(card.feed?.dcardImpressions, card.feed?.dcardImpressionLabel)
      : null;

    if (!hasExternalComments && !dcardLikes && !dcardSaved && !dcardImp) return null;

    return (
      <div className="newsroom-card__actions">
        {dcardLikes && (
          <span
            className="bubble__feed-stat"
            aria-label={`Likes ${dcardLikes}`}
            title={`${card.feed?.dcardLikeCount ?? 0} likes`}
          >
            <Icon name="heart" size={12} />
            <span>{dcardLikes}</span>
          </span>
        )}
        {hasExternalComments && (
          <button
            type="button"
            className="newsroom-act"
            aria-label={effectiveCount > 0 ? `Comments (${effectiveCount})` : 'Comments'}
            onClick={() => handleOpenComments(card)}
          >
            <Icon name="comment" size={13} />
            <span>{effectiveCount > 0 ? `${effectiveCount}` : 'Comments'}</span>
          </button>
        )}
        {dcardSaved && (
          <span
            className="bubble__feed-stat"
            aria-label={`Saved ${dcardSaved}`}
            title={`${card.feed?.dcardCollectionCount ?? 0} saved`}
          >
            <Icon name="bookmark" size={12} />
            <span>{dcardSaved}</span>
          </span>
        )}
        {dcardImp && (
          <span
            className={`bubble__feed-stat${dcardImp.isViral ? ' dcard-impressions--viral' : ''}`}
            aria-label={`Impressions ${dcardImp.full}`}
            title={dcardImp.full}
          >
            <Icon name="eye" size={12} />
            <span>{dcardImp.compact}</span>
          </span>
        )}
      </div>
    );
  };

  const handleCardSurfaceClick = (e: React.MouseEvent<HTMLElement>, card: NoteCard | TodoCard) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea, [role="menu"]')) return;
    if (String(window.getSelection() ?? '').trim()) return;
    handleOpenCard(card);
  };

  const renderItemBody = (
    item: RankedFeedItem,
    isRelated = false,
    onHideMuted?: () => void,
    hasThreadBelow = false,
  ) => {
    const { card, ai } = item;
    const excerpt = feedPreviewExcerpt(card.content, card.feed?.images, isRelated ? 180 : 360, {
      platform: card.feed?.platform,
    });
    const header = card.feed ? formatFeedHeader(card.feed, { currentSpaceName, title: card.title }) : null;
    const srcKey = card.feed ? feedSourceKey(card.feed) : '';
    const displayTitle = card.title ? parseFeedTitle(card.feed, card.title).displayTitle : '';
    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
    const isRead = readFeedIds.has(card.id);
    const author = card.feed?.author || card.feed?.source || '';
    const whyOpen = expandedWhy.has(card.id);
    const avatarSeed = (header?.primary || author || 'feed').toLowerCase();
    const ageInfo = formatRelativeFeedTime(card.createdAt, nowTick);

    return (
      <NewsroomCardMenuHost card={card} extras={cardMenuExtras(card)}>
        {({ onContextMenu, openFromButton }) => (
          <div
            className={`${isRelated ? 'newsroom-related__item' : 'newsroom-card__inner'}${isRead ? ' is-read' : ''}`}
            onClick={(e) => handleCardSurfaceClick(e, card)}
            onContextMenu={onContextMenu}
          >
            <div className="feed-post__grid">
              <div className="feed-post__avatar-col" aria-hidden="true">
                <FeedAvatar
                  name={header?.primary || author}
                  seed={avatarSeed}
                  gender={card.feed?.platform === 'dcard' ? card.feed.dcardAuthorGender : undefined}
                  avatarUrl={card.feed?.platform === 'dcard' ? card.feed.dcardAuthorAvatar : undefined}
                  className="feed-post__avatar"
                />
                {hasThreadBelow && <span className="feed-post__thread-line" />}
              </div>
              <div className="feed-post__body-col">
                <div className="newsroom-card__meta">
                  <div className="newsroom-card__meta-start">
                  {header && (
                    <span className="bubble__feed-trail">
                      {header.primaryIsSource && quickFilter?.onPickSource && srcKey ? (
                        <button
                          type="button"
                          className={`bubble__feed-author bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
                          title={`Filter by ${header.primary}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            quickFilter.onPickSource!(srcKey);
                          }}
                        >
                          {header.primary}
                        </button>
                      ) : (
                        <span className="bubble__feed-author" title={header.primaryTitle}>
                          {header.primary}
                        </span>
                      )}
                      {header.destination && (
                        <>
                          <span className="bubble__feed-sep" aria-hidden="true">
                            ›
                          </span>
                          {quickFilter?.onPickSource && srcKey ? (
                            <button
                              type="button"
                              className={`bubble__feed-source bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
                              title={`Filter by ${header.destination}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                quickFilter.onPickSource!(srcKey);
                              }}
                            >
                              {header.destination}
                            </button>
                          ) : (
                            <span className="bubble__feed-source">{header.destination}</span>
                          )}
                        </>
                      )}
                      {header.category && (
                        <>
                          <span className="bubble__feed-sep" aria-hidden="true">
                            ›
                          </span>
                          {quickFilter?.onPickCategory ? (
                            <button
                              type="button"
                              className={`bubble__feed-category bubble__feed-crumb${isFeedQuickCategoryActive(quickFilter.activeCategory, header.category, srcKey) ? ' is-active' : ''}`}
                              title={`Filter by ${header.destination ? `${header.destination} › ` : ''}${header.category}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                quickFilter.onPickCategory!(header.category!, srcKey || undefined);
                              }}
                            >
                              {header.category}
                            </button>
                          ) : (
                            <span className="bubble__feed-category">{header.category}</span>
                          )}
                        </>
                      )}
                    </span>
                  )}
                  <time className="newsroom-card__age" title={ageInfo.full}>
                    {ageInfo.label}
                  </time>
                  {isRead && (() => {
                    const readAt = readFeedTimes.get(card.id);
                    const readLabel = readAt && readAt > 1_000_000_000_000 ? `Read ${formatRelativeFeedTime(readAt, nowTick).label}` : 'Read';
                    return (
                      <span className="feed-read-mark" title={readLabel} aria-label="Read">
                        <Icon name="check" size={12} />
                      </span>
                    );
                  })()}
                  {pinned && (
                    <span className="newsroom-card__pinned" title="Pinned" aria-label="Pinned">
                      <Icon name="pin" size={12} />
                    </span>
                  )}
                  {isFeedCardSensitive(card.feed, vaultById.get(card.vaultId)?.chat?.feed) && (
                    <span className="feed-sensitive-badge">Sensitive</span>
                  )}
                  {ai && <span className="newsroom-kind-pill">{FEED_KIND_LABELS[ai.kind]}</span>}
                  {onHideMuted && (
                    <button type="button" className="bubble__muffler-btn" onClick={onHideMuted}>
                      Hide
                    </button>
                  )}
                  </div>
                  <div className="newsroom-card__meta-end">
                  {!isRelated && (
                    <button
                      type="button"
                      className="newsroom-score-pill"
                      aria-expanded={whyOpen}
                      title="Why this post is ranked here"
                      onClick={() => toggleSet(setExpandedWhy, card.id)}
                    >
                      ★ {item.score}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn newsroom-card__more"
                    aria-label="Post actions"
                    title="More actions"
                    onClick={openFromButton}
                  >
                    <Icon name="more" size={15} />
                  </button>
                  </div>
                </div>

                {ai?.summary && <p className="newsroom-card__tldr">{ai.summary}</p>}
                {displayTitle && (
                  <h3 className="newsroom-card__title">
                    <button
                      type="button"
                      className="newsroom-card__title-btn"
                      onClick={(e) => {
                        if (e.detail > 0 && selectedWordsIn(e.currentTarget, window.getSelection())) return;
                        handleOpenCard(card);
                      }}
                    >
                      {displayTitle}
                    </button>
                  </h3>
                )}
                {excerpt && (!ai?.summary || excerpt.toLowerCase() !== ai.summary.toLowerCase()) && (
                  <p className="newsroom-card__excerpt">{excerpt}</p>
                )}

                {!isRelated && (
                  <>
                    <FeedMedia card={card} />
                    <AttachedPhotos card={card} includePureMedia />
                  </>
                )}

                {(() => {
                  const nativeTopics =
                    card.feed?.platform === 'dcard' && Array.isArray(card.feed.dcardTopics) && quickFilter?.onPickTopic
                      ? card.feed.dcardTopics.slice(0, 3)
                      : [];
                  const nativeKeys = new Set(nativeTopics.map((t) => feedLabelKey(t)));
                  const aiLabels = (ai?.labels ?? []).filter((l) => !nativeKeys.has(feedLabelKey(l)));
                  if (aiLabels.length === 0 && nativeTopics.length === 0) return null;
                  return (
                    <div className="newsroom-card__labels" aria-label="Topic labels">
                      {nativeTopics.map((topic) => {
                        const isSelected = isFeedQuickTopicActive(quickFilter?.activeTopic, topic);
                        return (
                          <button
                            key={`dcard-topic:${topic}`}
                            type="button"
                            className={`newsroom-label-pill${isSelected ? ' is-active' : ''}`}
                            title={`Filter feed by #${topic}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              quickFilter?.onPickTopic?.(topic);
                            }}
                          >
                            #{topic}
                          </button>
                        );
                      })}
                      {aiLabels.map((lbl) => {
                        const isSelected = feedLabelKey(lbl) === feedLabelKey(selectedLabel);
                        return (
                          <button
                            key={lbl}
                            type="button"
                            className={`newsroom-label-pill${isSelected ? ' is-active' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedLabel(isSelected ? '' : lbl);
                            }}
                          >
                            #{lbl}
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}

                {!isRelated && whyOpen && (
                  <div className="newsroom-why" role="region" aria-label="Ranking explanation">
                    <div className="newsroom-why__reasons">
                      <strong>Why ranked #{item.score}:</strong>
                      {item.reasons.length ? (
                        item.reasons.map((r, idx) => (
                          <span key={`${r.text}-${idx}`} className={`newsroom-why__chip${r.delta >= 0 ? ' is-pos' : ' is-neg'}`}>
                            {r.text} ({r.delta >= 0 ? `+${r.delta}` : r.delta})
                          </span>
                        ))
                      ) : (
                        <span>Baseline chronological &amp; quality score</span>
                      )}
                    </div>
                    {canMutateTaste && (
                      <div className="newsroom-why__quick">
                        {ai?.labels[0] && (
                          <>
                            <button
                              type="button"
                              className="btn btn--quiet"
                              onClick={() => void adjustWeight('labelWeights', ai.labels[0], 2, `Boosted #${ai.labels[0]}`)}
                            >
                              Boost #{ai.labels[0]}
                            </button>
                            <button
                              type="button"
                              className="btn btn--quiet"
                              onClick={() => void adjustWeight('labelWeights', ai.labels[0], -2, `Dialed down #${ai.labels[0]}`)}
                            >
                              Less #{ai.labels[0]}
                            </button>
                          </>
                        )}
                        {author && !isGenericAnonymousAuthor(author) && (
                          <button
                            type="button"
                            className="btn btn--quiet"
                            onClick={() => void adjustWeight('authorWeights', author, 2, `Boosted ${author}`)}
                          >
                            Boost {author}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {renderCardActions(item)}
              </div>
            </div>
          </div>
        )}
      </NewsroomCardMenuHost>
    );
  };

  const visibleUnenrichedCount = visibleUnenrichedIds.length;
  const showMutedStubs = mode === 'for-you' && !selectedLabel && mutedCards.length > 0;

  const activeSourceLabel = useMemo(() => {
    if (!sourceFilter) return undefined;
    const found = sourceOptions.find((o) => o.key === sourceFilter);
    if (found) return found.label;
    let label = formatFeedSourceKeyLabel(sourceFilter) || sourceFilter;
    const spaceLow = (currentSpaceName ?? '').trim().toLowerCase();
    if (label.toLowerCase().startsWith('ptt ') && spaceLow.startsWith('ptt')) label = label.slice(4);
    else if (label.toLowerCase().startsWith('dcard ') && spaceLow.startsWith('dcard')) label = label.slice(6);
    return label;
  }, [sourceFilter, sourceOptions, currentSpaceName]);

  const activeTimeLabel = useMemo(() => {
    if (!timeRange || timeRange === 'all') return undefined;
    return TIME_OPTIONS.find((t) => t.key === timeRange)?.short;
  }, [timeRange]);

  const activeGenderLabel = useMemo(() => {
    if (!genderFilter) return undefined;
    return GENDER_OPTIONS.find((g) => g.key === genderFilter)?.short;
  }, [genderFilter]);

  const hasActiveFilter =
    !!sourceFilter ||
    !!categoryFilter ||
    !!dcardTopicFilter ||
    !!genderFilter ||
    (!!onReadFilterChange && readFilter !== 'unread') ||
    (!!onTimeRangeChange && timeRange !== 'all') ||
    !!selectedLabel ||
    (!!onPinnedOnlyChange && pinnedOnly) ||
    (!!onShowSensitiveChange && showSensitive);

  const readPickItems = (): PickItem[] => [
    { key: 'unread', label: 'Unread', checked: readFilter === 'unread', onPick: () => onReadFilterChange?.('unread') },
    {
      key: 'read',
      label: 'Read',
      hint: readCount > 0 ? String(readCount) : undefined,
      checked: readFilter === 'read',
      onPick: () => onReadFilterChange?.('read'),
    },
    { key: 'all', label: 'All posts', checked: readFilter === 'all', onPick: () => onReadFilterChange?.('all') },
  ];

  const activeReadLabel = readFilter === 'read' ? 'Read' : readFilter === 'all' ? 'All posts' : undefined;

  const viewPickItems = (): PickItem[] =>
    MODE_OPTIONS.map((opt) => ({
      key: opt.id,
      label: opt.label,
      checked: mode === opt.id,
      onPick: () => onModeChange(opt.id),
    }));

  const sourcePickItems = (): PickItem[] => {
    const out: PickItem[] = [
      {
        key: 'all',
        label: sourceFilterLabel === 'Platform' ? 'All platforms' : 'All sources',
        checked: !sourceFilter,
        onPick: () => onSourceFilterChange?.(''),
      },
      ...sourceOptions.map((src) => ({
        key: src.key,
        label: src.label,
        hint: typeof src.count === 'number' && src.count > 0 ? String(src.count) : undefined,
        checked: sourceFilter === src.key,
        onPick: () => onSourceFilterChange?.(src.key),
      })),
    ];
    if (sourceFilter && !sourceOptions.some((src) => src.key === sourceFilter)) {
      out.push({
        key: sourceFilter,
        label: activeSourceLabel ?? sourceFilter,
        checked: true,
        onPick: () => onSourceFilterChange?.(''),
      });
    }
    return out;
  };

  const timePickItems = (): PickItem[] =>
    TIME_OPTIONS.map((opt) => ({
      key: opt.key,
      label: opt.label,
      checked: timeRange === opt.key,
      onPick: () => onTimeRangeChange?.(opt.key),
    }));

  const topicPickItems = (): PickItem[] => {
    const out: PickItem[] = [
      {
        key: 'all',
        label: 'All topics',
        checked: !selectedLabel,
        onPick: () => setSelectedLabel(''),
      },
      ...trends.slice(0, 30).map((t) => ({
        key: t.key,
        label: `#${t.label}`,
        hint: trendBadgeText(t),
        checked: feedLabelKey(selectedLabel) === t.key,
        onPick: () => setSelectedLabel(t.label),
      })),
    ];
    if (selectedLabel && !trends.some((t) => t.key === feedLabelKey(selectedLabel))) {
      out.push({
        key: feedLabelKey(selectedLabel),
        label: `#${selectedLabel}`,
        checked: true,
        onPick: () => setSelectedLabel(''),
      });
    }
    return out;
  };

  const sortPickItems = (): PickItem[] =>
    SORT_OPTIONS.map((opt) => ({
      key: opt.key,
      label: opt.label,
      checked: streamSort === opt.key,
      onPick: () => onStreamSortChange?.(opt.key),
    }));

  const readSortPickItems = (): PickItem[] =>
    READ_SORT_OPTIONS.map((opt) => ({
      key: opt.key,
      label: opt.label,
      checked: readSort === opt.key,
      onPick: () => onReadSortChange?.(opt.key),
    }));

  const genderPickItems = (): PickItem[] =>
    GENDER_OPTIONS.map((opt) => ({
      key: opt.key || 'all',
      label: opt.label,
      checked: genderFilter === opt.key,
      onPick: () => onGenderFilterChange?.(opt.key),
    }));

  const clearAllFilters = () => {
    if (selectedLabel) setSelectedLabel('');
    if (onClearAllFilters) {
      onClearAllFilters();
      return;
    }
    if (sourceFilter && onSourceFilterChange) onSourceFilterChange('');
    if (categoryFilter && onCategoryFilterChange) onCategoryFilterChange(null);
    if (dcardTopicFilter && onDcardTopicFilterChange) onDcardTopicFilterChange('');
    if (genderFilter && onGenderFilterChange) onGenderFilterChange('');
    if (readFilter !== 'unread' && onReadFilterChange) onReadFilterChange('unread');
    if (timeRange !== 'all' && onTimeRangeChange) onTimeRangeChange('all');
    if (pinnedOnly && onPinnedOnlyChange) onPinnedOnlyChange(false);
    if (showSensitive && onShowSensitiveChange) onShowSensitiveChange(false);
  };

  const categoryChipLabel = categoryFilter ? formatFeedCategoryFilterLabel(categoryFilter, currentSpaceName) : '';

  const filterBarNode = (
    <div className={`filter-bar feed-filter-bar${filterBarHost ? ' feed-filter-bar--pinned' : ''}`}>
      <div className="filter-bar__chips" role="group" aria-label="Feed filters">
        <PickMenu
          name="For You"
          label="Feed view"
          title="Feed view"
          value={mode !== 'for-you' ? MODE_LABELS[mode] : undefined}
          items={viewPickItems}
        />
        {onSourceFilterChange && (sourceOptions.length > 1 || !!sourceFilter) && (
          <PickMenu
            name={sourceFilterLabel}
            label={`Filter by ${sourceFilterLabel.toLowerCase()}`}
            title={sourceFilterLabel}
            noun={sourceFilterLabel === 'Platform' ? 'platforms' : 'sources'}
            value={activeSourceLabel}
            items={sourcePickItems}
          />
        )}
        {onGenderFilterChange && (showGenderFilter || !!genderFilter) && (
          <PickMenu
            name="Gender"
            label="Filter by author gender"
            title="Author gender"
            value={activeGenderLabel}
            items={genderPickItems}
          />
        )}
        {onReadFilterChange && (
          <PickMenu
            name="Unread"
            label="Read status"
            title="Read status"
            value={activeReadLabel}
            items={readPickItems}
          />
        )}
        {onTimeRangeChange && (
          <PickMenu
            name="Time"
            label="Filter by time"
            title="Time"
            value={activeTimeLabel}
            items={timePickItems}
          />
        )}
        {(trends.length > 0 || !!selectedLabel) && (
          <PickMenu
            name="Topic"
            label="Filter by topic"
            title="Topic"
            noun="topics"
            value={selectedLabel ? `#${selectedLabel}` : undefined}
            items={topicPickItems}
          />
        )}
        {categoryFilter && onCategoryFilterChange && (
          <button
            type="button"
            className="chip filter-chip is-set"
            aria-label={`Clear category filter: ${categoryChipLabel}`}
            onClick={() => onCategoryFilterChange(null)}
          >
            {categoryChipLabel} ×
          </button>
        )}
        {dcardTopicFilter && onDcardTopicFilterChange && (
          <button
            type="button"
            className="chip filter-chip is-set"
            aria-label={`Clear tag filter: #${dcardTopicFilter}`}
            onClick={() => onDcardTopicFilterChange('')}
          >
            #{dcardTopicFilter} ×
          </button>
        )}
        {onPinnedOnlyChange && (hasPinned || pinnedOnly) && (
          <button
            type="button"
            className={`chip filter-chip filter-chip--toggle${pinnedOnly ? ' is-set' : ''}`}
            aria-pressed={pinnedOnly}
            onClick={() => onPinnedOnlyChange(!pinnedOnly)}
          >
            Pinned
          </button>
        )}
        {onShowSensitiveChange && (hasSensitiveBoards || showSensitive || sensitiveHiddenCount > 0) && (
          <button
            type="button"
            className={`chip filter-chip filter-chip--toggle${showSensitive ? ' is-set' : ''}`}
            aria-pressed={showSensitive}
            title={
              showSensitive
                ? 'Showing posts from boards marked sensitive — click to hide'
                : 'Show posts from boards marked sensitive'
            }
            onClick={() => onShowSensitiveChange(!showSensitive)}
          >
            {!showSensitive && sensitiveHiddenCount > 0 ? `Sensitive (${sensitiveHiddenCount})` : 'Sensitive'}
          </button>
        )}
        {hasActiveFilter && (
          <button type="button" className="filter-bar__clear" onClick={clearAllFilters}>
            Clear all
          </button>
        )}
      </div>

      <div className="filter-bar__end">
        {readFilter === 'read' && mode !== 'briefing' && onReadSortChange ? (
          <PickMenu
            name="Read time"
            label="Sort read posts"
            title="Sort read posts"
            icon="sort"
            value={READ_SORT_LABELS[readSort]}
            items={readSortPickItems}
          />
        ) : (
          mode === 'stream' &&
          onStreamSortChange && (
            <PickMenu
              name="Sort"
              label="Sort posts"
              title="Sort"
              icon="sort"
              value={SORT_LABELS[streamSort]}
              items={sortPickItems}
            />
          )
        )}
        {!viewOnly && cloudAiAllowed && (
          <button
            type="button"
            className="btn btn--quiet newsroom-digest-btn"
            disabled={enriching || loading || unmutedCards.length === 0}
            title={
              usage
                ? `AI Digest calls today: ${usage.used}/${usage.limit}${profile.autoDigest ? ' · Auto-digest on' : ''}`
                : 'Label, summarize, and group unread posts with Gemma 4'
            }
            onClick={() => void handleEnrich()}
          >
            <Icon name="sparkle" size={13} />
            <span>
              {enriching
                ? 'Digesting…'
                : visibleUnenrichedCount > 0
                  ? `AI Digest (${visibleUnenrichedCount})`
                  : 'AI Digest'}
            </span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="newsroom">
      {filterBarHost ? createPortal(filterBarNode, filterBarHost) : filterBarNode}

      {mode === 'stream' ? (
        <div id="newsroom-panel">{chronologicalView}</div>
      ) : (
        <div id="newsroom-panel" className="newsroom-body">
          {loadError && (
            <div className="newsroom-banner" role="alert">
              <span className="field-error">{loadError}</span>
              <button type="button" className="btn btn--quiet" onClick={() => void loadState()}>
                Retry
              </button>
            </div>
          )}

          {mode === 'briefing' ? (
            <div className="newsroom-briefing-wrap">
              <div className="newsroom-briefing-controls">
                <div className="newsroom-windows" role="group" aria-label="Briefing time window">
                  {WINDOW_OPTIONS.map((w) => (
                    <button
                      key={w.key}
                      type="button"
                      aria-pressed={briefingWindow === w.key}
                      className={`chip filter-chip${briefingWindow === w.key ? ' is-set' : ''}`}
                      onClick={() => setBriefingWindow(w.key)}
                    >
                      {w.label}
                    </button>
                  ))}
                  {selectedLabel && (
                    <button type="button" className="chip filter-chip is-set" onClick={() => setSelectedLabel('')}>
                      Topic: #{selectedLabel} ×
                    </button>
                  )}
                </div>
                <div className="newsroom-bar__right">
                  {!vaultId && filtered && <span className="prose-note">Across all unencrypted feeds</span>}
                  {!viewOnly && (
                    <button
                      type="button"
                      className="btn btn--quiet"
                      disabled={briefingLoading || !cloudAiAllowed || !hasCards || !!loadError}
                      onClick={() => void loadBriefing({ force: true })}
                    >
                      {briefingLoading ? 'Summarizing…' : 'Refresh summary'}
                    </button>
                  )}
                </div>
              </div>

              {trends.length > 0 && (
                <section className="newsroom-radar" aria-label="Topic trend radar">
                  <div className="newsroom-section-head">
                    <strong>Trend Radar ({WINDOW_OPTIONS.find((w) => w.key === briefingWindow)?.label})</strong>
                    <span className="prose-note">Click any label for a focused AI trend summary</span>
                  </div>
                  <div className="newsroom-radar__grid">
                    {trends.slice(0, 8).map((t) => {
                      const active = feedLabelKey(selectedLabel) === t.key;
                      return (
                        <button
                          key={t.key}
                          type="button"
                          aria-pressed={active}
                          className={`newsroom-radar__card newsroom-radar__card--${t.status}${active ? ' is-active' : ''}`}
                          onClick={() => setSelectedLabel(active ? '' : t.label)}
                        >
                          <div className="newsroom-radar__top">
                            <strong>#{t.label}</strong>
                            <span className={`newsroom-radar__badge newsroom-radar__badge--${t.status}`}>
                              {trendBadgeText(t)}
                            </span>
                          </div>
                          <span className="newsroom-radar__meta">
                            {t.recentCount} recent · {t.totalCount} total
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              <section className="newsroom-briefing-card" aria-label="AI trend briefing">
                {!aiAvailable ? (
                  <p className="prose-note">
                    AI trend briefings require Cloudflare Workers AI, which isn’t configured on this server. You can still browse and rank posts in For You or Latest view.
                  </p>
                ) : !cloudAiAllowed ? (
                  <p className="prose-note">
                    Cloud AI is turned off for this space. Enable cloud AI in space settings to generate briefings and Q&amp;A.
                  </p>
                ) : briefingLoading ? (
                  <p className="prose-note">Synthesizing your personalized briefing with Gemma 4…</p>
                ) : briefingError ? (
                  <p className="field-error" role="alert">
                    {briefingError}
                  </p>
                ) : briefing ? (
                  <>
                    <div className="newsroom-briefing__head">
                      <h2>{briefing.headline}</h2>
                      <span className="newsroom-briefing__meta">
                        {briefing.cardCount} {briefing.cardCount === 1 ? 'post' : 'posts'} analyzed
                        {briefing.cached ? ' · cached' : ''}
                      </span>
                    </div>
                    <p className="newsroom-briefing__summary">{briefing.summary}</p>
                    {briefing.highlights.length > 0 && (
                      <div className="newsroom-briefing__highlights">
                        {briefing.highlights.map((h, idx) => (
                          <article key={`${h.title}-${idx}`} className="newsroom-highlight">
                            <div className="newsroom-highlight__top">
                              <h3>{h.title}</h3>
                              <div className="newsroom-card__labels">
                                {h.labels.map((lbl) => (
                                  <button
                                    key={lbl}
                                    type="button"
                                    className="newsroom-label-pill"
                                    onClick={() => {
                                      setSelectedLabel(lbl);
                                      onModeChange('for-you');
                                    }}
                                  >
                                    #{lbl}
                                  </button>
                                ))}
                              </div>
                            </div>
                            <p>{h.summary}</p>
                            {h.cardIds.length > 0 && (
                              <div className="newsroom-citations">
                                {h.cardIds.map((cid) => {
                                  const target = cardById.get(cid);
                                  if (!target) return null;
                                  return (
                                    <button
                                      key={cid}
                                      type="button"
                                      className="newsroom-cite-btn"
                                      onClick={() => handleOpenCard(target)}
                                    >
                                      {target.feed?.author || target.title || 'View source'} ↗
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </article>
                        ))}
                      </div>
                    )}
                    {briefing.contrarian && (
                      <div className="newsroom-contrarian">
                        <strong>Different angle / contrarian take:</strong> {briefing.contrarian}
                      </div>
                    )}
                  </>
                ) : viewOnly ? (
                  <p className="prose-note">Read-only mode — AI briefing generation is paused.</p>
                ) : (
                  <p className="prose-note">No posts to summarize in this window yet.</p>
                )}
              </section>

              <section className="newsroom-ask" aria-label="Ask My Feed">
                {!aiAvailable ? (
                  <p className="prose-note">Ask My Feed Q&amp;A becomes available once Cloudflare Workers AI is configured.</p>
                ) : !cloudAiAllowed ? (
                  <p className="prose-note">Ask My Feed Q&amp;A is paused because cloud AI is disabled for this space.</p>
                ) : viewOnly ? (
                  <p className="prose-note">Read-only mode — Ask My Feed Q&amp;A is disabled.</p>
                ) : (
                  <>
                    <form className="newsroom-ask__form" onSubmit={(e) => void handleAsk(e)}>
                      <input
                        type="text"
                        className="text-input"
                        aria-label="Ask your feed"
                        placeholder={
                          selectedLabel
                            ? `Ask anything about #${selectedLabel} in your feeds…`
                            : 'Ask your feed (e.g. "What did people say about AI this week?")'
                        }
                        value={askQuestion}
                        disabled={askLoading}
                        onChange={(e) => setAskQuestion(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn btn--primary"
                        disabled={askLoading || askQuestion.trim().length < 2}
                      >
                        {askLoading ? 'Thinking…' : 'Ask'}
                      </button>
                    </form>
                    {askError && (
                      <p className="field-error" role="alert">
                        {askError}
                      </p>
                    )}
                    {askResult && (
                      <div className="newsroom-ask__answer">
                        <p>{askResult.answer}</p>
                        {askResult.citations.length > 0 && (
                          <div className="newsroom-citations">
                            {askResult.citations.map((cit) => {
                              const target = cardById.get(cit.cardId);
                              if (!target) return null;
                              return (
                                <button
                                  key={cit.cardId}
                                  type="button"
                                  className="newsroom-cite-btn"
                                  title={cit.note}
                                  onClick={() => handleOpenCard(target)}
                                >
                                  {target.feed?.author || target.title || 'Source'} — {cit.note.slice(0, 48)}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>
            </div>
          ) : mode === 'visual' ? (
            <div className="newsroom-visual-wrap">
              {visualItems.length === 0 ? (
                <div className="newsroom-empty">
                  <p>
                    {cards.length === 0 && !showSensitive && sensitiveHiddenCount > 0
                      ? `${sensitiveHiddenCount} ${sensitiveHiddenCount === 1 ? 'post' : 'posts'} from sensitive boards ${sensitiveHiddenCount === 1 ? 'is' : 'are'} hidden.`
                      : cards.length === 0 && readFilter === 'unread' && readHiddenCount > 0
                      ? `You’re all caught up (${readHiddenCount} read ${readHiddenCount === 1 ? 'post' : 'posts'}).`
                      : cards.length === 0 && readFilter === 'read'
                        ? 'No read posts yet.'
                        : selectedLabel
                          ? `No visual posts labeled #${selectedLabel} match your current filters.`
                          : 'No photo or visual feed posts yet. Instagram, photo-bearing RSS posts, and visual-tagged items appear here.'}
                  </p>
                  {cards.length === 0 && !showSensitive && sensitiveHiddenCount > 0 && onShowSensitiveChange && (
                    <button type="button" className="btn btn--quiet" onClick={() => onShowSensitiveChange(true)}>
                      Show sensitive
                    </button>
                  )}
                  {cards.length === 0 && readFilter === 'unread' && readHiddenCount > 0 && onReadFilterChange && (
                    <button type="button" className="btn btn--quiet" onClick={() => onReadFilterChange('read')}>
                      Show read posts
                    </button>
                  )}
                  {cards.length === 0 && !filtered && readHiddenCount === 0 && sensitiveHiddenCount === 0 && !searchWords && vaultId && canManageCurrentFeedSpace && (
                    <Link className="btn btn--primary" to={`/vault/${encodeURIComponent(vaultId)}/feeds`} state={{ fromSpace: true }}>
                      Manage feed sources
                    </Link>
                  )}
                  {selectedLabel && (
                    <button type="button" className="btn btn--quiet" onClick={() => setSelectedLabel('')}>
                      Show all topics
                    </button>
                  )}
                </div>
              ) : (
                <section className="newsroom-visual-grid" aria-label="Visual feed wall">
                  {visualItems.map((item) => {
                    const { card, ai } = item;
                    const header = card.feed ? formatFeedHeader(card.feed, { currentSpaceName, title: card.title }) : null;
                    const srcKey = card.feed ? feedSourceKey(card.feed) : '';
                    const displayTitle = card.title ? parseFeedTitle(card.feed, card.title).displayTitle : '';
                    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
                    const isRead = readFeedIds.has(card.id);
                    const caption =
                      ai?.summary ||
                      displayTitle ||
                      feedPreviewExcerpt(card.content, card.feed?.images, 140, { platform: card.feed?.platform });
                    const visualAge = formatRelativeFeedTime(card.createdAt, nowTick);
                    return (
                      <NewsroomCardMenuHost key={card.id} card={card} extras={cardMenuExtras(card)}>
                        {({ onContextMenu, openFromButton }) => (
                          <article
                            className={`newsroom-visual-card${isRead ? ' is-read' : ''}`}
                            onClick={(e) => handleCardSurfaceClick(e, card)}
                            onContextMenu={onContextMenu}
                          >
                            <div className="newsroom-visual-card__media">
                              <FeedMedia card={card} />
                              <AttachedPhotos card={card} includePureMedia />
                            </div>
                            <div className="newsroom-visual-card__body">
                              <div className="newsroom-card__meta">
                                <div className="newsroom-card__meta-start">
                                {header && (
                                  <span className="bubble__feed-trail">
                                    {header.primaryIsSource && quickFilter?.onPickSource && srcKey ? (
                                      <button
                                        type="button"
                                        className={`bubble__feed-author bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
                                        title={`Filter by ${header.primary}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          quickFilter.onPickSource!(srcKey);
                                        }}
                                      >
                                        {header.primary}
                                      </button>
                                    ) : (
                                      <span className="bubble__feed-author" title={header.primaryTitle}>
                                        {header.primary}
                                      </span>
                                    )}
                                    {header.destination && (
                                      <>
                                        <span className="bubble__feed-sep" aria-hidden="true">
                                          ›
                                        </span>
                                        {quickFilter?.onPickSource && srcKey ? (
                                          <button
                                            type="button"
                                            className={`bubble__feed-source bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
                                            title={`Filter by ${header.destination}`}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              quickFilter.onPickSource!(srcKey);
                                            }}
                                          >
                                            {header.destination}
                                          </button>
                                        ) : (
                                          <span className="bubble__feed-source">{header.destination}</span>
                                        )}
                                      </>
                                    )}
                                    {header.category && (
                                      <>
                                        <span className="bubble__feed-sep" aria-hidden="true">
                                          ›
                                        </span>
                                        {quickFilter?.onPickCategory ? (
                                          <button
                                            type="button"
                                            className={`bubble__feed-category bubble__feed-crumb${isFeedQuickCategoryActive(quickFilter.activeCategory, header.category, srcKey) ? ' is-active' : ''}`}
                                            title={`Filter by ${header.destination ? `${header.destination} › ` : ''}${header.category}`}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              quickFilter.onPickCategory!(header.category!, srcKey || undefined);
                                            }}
                                          >
                                            {header.category}
                                          </button>
                                        ) : (
                                          <span className="bubble__feed-category">{header.category}</span>
                                        )}
                                      </>
                                    )}
                                  </span>
                                )}
                                <time className="newsroom-card__age" title={visualAge.full}>
                                  {visualAge.label}
                                </time>
                                {isFeedCardSensitive(card.feed, vaultById.get(card.vaultId)?.chat?.feed) && (
                                  <span className="feed-sensitive-badge">Sensitive</span>
                                )}
                                {isRead && (
                                  <span className="feed-read-mark" title="Read" aria-label="Read">
                                    <Icon name="check" size={12} />
                                  </span>
                                )}
                                {pinned && (
                                  <span className="newsroom-card__pinned" title="Pinned" aria-label="Pinned">
                                    <Icon name="pin" size={12} />
                                  </span>
                                )}
                                </div>
                                <div className="newsroom-card__meta-end">
                                <button
                                  type="button"
                                  className="icon-btn newsroom-card__more"
                                  aria-label="Post actions"
                                  title="More actions"
                                  onClick={openFromButton}
                                >
                                  <Icon name="more" size={15} />
                                </button>
                                </div>
                              </div>
                              {caption && (
                                <p className="newsroom-visual-card__caption">
                                  <button
                                    type="button"
                                    className="newsroom-card__title-btn"
                                    onClick={(e) => {
                                      if (e.detail > 0 && selectedWordsIn(e.currentTarget, window.getSelection())) return;
                                      handleOpenCard(card);
                                    }}
                                  >
                                    {caption}
                                  </button>
                                </p>
                              )}
                              {ai && ai.labels.length > 0 && (
                                <div className="newsroom-card__labels" aria-label="Topic labels">
                                  {ai.labels.slice(0, 3).map((lbl) => (
                                    <button
                                      key={lbl}
                                      type="button"
                                      className={`newsroom-label-pill${feedLabelKey(lbl) === feedLabelKey(selectedLabel) ? ' is-active' : ''}`}
                                      onClick={() => setSelectedLabel(feedLabelKey(lbl) === feedLabelKey(selectedLabel) ? '' : lbl)}
                                    >
                                      #{lbl}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {renderCardActions(item)}
                            </div>
                          </article>
                        )}
                      </NewsroomCardMenuHost>
                    );
                  })}
                </section>
              )}
              {dcardTopicFooter}
            </div>
          ) : (
            <div className="newsroom-list">
              {mode === 'for-you' && aiAvailable && latestMorningBriefing && !morningBannerDismissed && !vaultId && (
                <section className="newsroom-morning-banner" aria-label="Morning briefing ready">
                  <div className="newsroom-morning-banner__copy">
                    <span className="newsroom-morning-banner__eyebrow">Morning Briefing ready</span>
                    <strong>{latestMorningBriefing.headline}</strong>
                  </div>
                  <div className="newsroom-morning-banner__actions">
                    <button type="button" className="btn btn--primary" onClick={handleOpenMorningBriefing}>
                      Read briefing →
                    </button>
                    <button
                      type="button"
                      className="btn btn--quiet"
                      aria-label="Dismiss morning briefing banner"
                      onClick={() => setMorningBannerDismissed(true)}
                    >
                      ×
                    </button>
                  </div>
                </section>
              )}

              {!viewOnly && mode === 'for-you' && checkInSuggestions.length > 0 && (
                <section className="newsroom-checkin" aria-label="Taste check-in suggestions">
                  <div className="newsroom-checkin__head">
                    <div>
                      <strong>Taste check-in</strong>
                      <p className="prose-note">
                        Based on your recent pins, opens, and votes — lock any of these into your permanent algorithm?
                      </p>
                    </div>
                    <div className="newsroom-checkin__head-actions">
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={!canMutateTaste || savingCheckIn}
                        onClick={() => void handleApplyCheckIn(checkInSuggestions, true)}
                      >
                        Apply all
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet"
                        disabled={!canMutateTaste || savingCheckIn}
                        onClick={() => void handleDismissCheckIn()}
                      >
                        Not now
                      </button>
                    </div>
                  </div>
                  <div className="newsroom-checkin__chips">
                    {checkInSuggestions.map((s) => (
                      <button
                        key={`${s.bucket}:${s.key}`}
                        type="button"
                        className={`newsroom-checkin__chip${s.suggestedWeight > 0 ? ' is-boost' : ' is-less'}`}
                        disabled={!canMutateTaste || savingCheckIn}
                        title={s.reason}
                        onClick={() => void handleApplyCheckIn([s], checkInSuggestions.length === 1)}
                      >
                        <span>
                          {s.suggestedWeight > 0 ? 'Boost' : 'Less'} {s.display}
                        </span>
                        <em>{s.suggestedWeight > 0 ? '+2' : '-2'}</em>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {mode === 'explore' && (
                <div className="newsroom-banner newsroom-banner--explore">
                  <span>
                    <strong>Explore mode:</strong> surfacing fresh, high-signal perspectives outside your usual boosted topics (muted topics stay hidden).
                  </span>
                </div>
              )}

              {!viewOnly && (mode === 'for-you' || mode === 'explore') && !selectedLabel && visibleDiscoveries.length > 0 && (
                <section className="newsroom-discover" aria-label="Discover boards">
                  <div className="newsroom-discover__head">
                    <div>
                      <strong>Discover a board you might like</strong>
                      <p className="prose-note">{visibleDiscoveries[0].reason}</p>
                    </div>
                    <div className="newsroom-discover__actions">
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={!followTargetVault || followingBoard === visibleDiscoveries[0].board}
                        title={!followTargetVault ? 'Create or open an unencrypted PTT Space to follow this board.' : undefined}
                        onClick={() => void handleFollowDiscovery(visibleDiscoveries[0])}
                      >
                        {followingBoard === visibleDiscoveries[0].board
                          ? 'Following…'
                          : `+ Follow ${visibleDiscoveries[0].label}`}
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet"
                        onClick={() =>
                          setDismissedDiscoveries((cur) => {
                            const next = new Set(cur);
                            next.add(visibleDiscoveries[0].board);
                            return next;
                          })
                        }
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                  {visibleDiscoveries[0].samplePosts.length > 0 && (
                    <ul className="newsroom-discover__samples">
                      {visibleDiscoveries[0].samplePosts.map((sp) => {
                        const safeSampleUrl = safeHttpHref(sp.url);
                        return (
                          <li key={sp.url}>
                            {safeSampleUrl ? (
                              <a href={safeSampleUrl} target="_blank" rel="noopener noreferrer">
                                {sp.pushLabel && <span className="newsroom-discover__heat">{sp.pushLabel}</span>}
                                <span>{sp.title}</span>
                              </a>
                            ) : (
                              <span>
                                {sp.pushLabel && <span className="newsroom-discover__heat">{sp.pushLabel}</span>}
                                <span>{sp.title}</span>
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}

              {clusters.length === 0 && !showMutedStubs ? (
                <div className="newsroom-empty">
                  <p>
                    {searchWords
                      ? cards.length === 0 && !showSensitive && sensitiveHiddenCount > 0
                        ? `No visible posts match “${searchWords}” (${sensitiveHiddenCount} sensitive ${sensitiveHiddenCount === 1 ? 'post' : 'posts'} hidden).`
                        : cards.length === 0 && readFilter === 'unread' && readHiddenCount > 0
                          ? `No unread posts match “${searchWords}” (${readHiddenCount} read ${readHiddenCount === 1 ? 'post matches' : 'posts match'}).`
                          : `Nothing in your feeds has “${searchWords}” in it.`
                      : cards.length === 0 && !showSensitive && sensitiveHiddenCount > 0
                        ? `${sensitiveHiddenCount} ${sensitiveHiddenCount === 1 ? 'post' : 'posts'} from sensitive boards ${sensitiveHiddenCount === 1 ? 'is' : 'are'} hidden.`
                      : cards.length === 0 && readFilter === 'unread' && readHiddenCount > 0
                        ? `You’re all caught up (${readHiddenCount} read ${readHiddenCount === 1 ? 'post' : 'posts'}).`
                        : cards.length === 0 && readFilter === 'read'
                          ? 'No read posts yet.'
                          : cards.length === 0 && dcardTopicFilter
                            ? vaultId
                              ? `No synced posts in this Space are tagged #${dcardTopicFilter}.`
                              : `No synced posts are tagged #${dcardTopicFilter}.`
                          : cards.length === 0 && filtered
                            ? 'No feed posts match the current filters.'
                            : cards.length === 0
                              ? vaultId
                                ? 'No feed posts yet. Add or sync a feed source in this space’s settings to start reading.'
                                : 'No feed posts yet. Create a Feed Space from + New space → From a feed source to subscribe to PTT, Dcard, RSS, or social feeds.'
                              : mode === 'high-signal'
                                ? 'No high-signal (4–5/5) posts yet. Click AI Digest to score incoming posts, or switch to For You.'
                                : mode === 'explore'
                                  ? 'No fresh exploratory stories match right now. Digest more posts or switch back to For You.'
                                  : selectedLabel
                                    ? `No posts labeled #${selectedLabel} match your current filters.`
                                    : 'No feed posts match your current filters.'}
                  </p>
                  {cards.length === 0 && !showSensitive && sensitiveHiddenCount > 0 && onShowSensitiveChange && (
                    <button type="button" className="btn btn--quiet" onClick={() => onShowSensitiveChange(true)}>
                      Show sensitive
                    </button>
                  )}
                  {cards.length === 0 && readFilter === 'unread' && readHiddenCount > 0 && onReadFilterChange && (
                    <button type="button" className="btn btn--quiet" onClick={() => onReadFilterChange('read')}>
                      Show read posts
                    </button>
                  )}
                  {cards.length === 0 && !filtered && readHiddenCount === 0 && sensitiveHiddenCount === 0 && !searchWords && vaultId && canManageCurrentFeedSpace && (
                    <Link className="btn btn--primary" to={`/vault/${encodeURIComponent(vaultId)}/feeds`} state={{ fromSpace: true }}>
                      Manage feed sources
                    </Link>
                  )}
                  {selectedLabel && (
                    <button type="button" className="btn btn--quiet" onClick={() => setSelectedLabel('')}>
                      Show all topics
                    </button>
                  )}
                </div>
              ) : (
                <div ref={storyListRef} className="newsroom-story-list">
                  {clusters.map((cluster: FeedStoryCluster) => {
                    const isOpen = expandedClusters.has(cluster.id);
                    const headlineSuffix = cluster.headline ? ` on “${cluster.headline.slice(0, 60)}”` : '';
                    return (
                      <article
                        key={cluster.id}
                        data-feed-anchor-id={cluster.primary.card.id}
                        data-feed-card-id={canTrackCardSignals(cluster.primary.card) ? cluster.primary.card.id : undefined}
                        className={`newsroom-card${cluster.exploratory ? ' newsroom-card--explore' : ''}`}
                      >
                        {(cluster.related.length > 0 || cluster.exploratory) && (
                          <div className="newsroom-card__ribbon">
                            {cluster.related.length > 0 && (
                              <span className="newsroom-cluster-tag">
                                Story cluster · {cluster.related.length + 1} posts ({cluster.platforms.map(feedPlatformLabel).join(', ')})
                              </span>
                            )}
                            {cluster.exploratory && (
                              <span className="newsroom-explore-tag">Explore · serendipity pick</span>
                            )}
                          </div>
                        )}

                        {renderItemBody(cluster.primary, false, undefined, cluster.related.length > 0)}

                        {cluster.related.length > 0 && (
                          <div className="newsroom-related">
                            <button
                              type="button"
                              className="newsroom-related__toggle"
                              aria-expanded={isOpen}
                              onClick={() => toggleSet(setExpandedClusters, cluster.id)}
                            >
                              {isOpen
                                ? `Hide ${cluster.related.length} related ${cluster.related.length === 1 ? 'post' : 'posts'}`
                                : `Show ${cluster.related.length} more ${cluster.related.length === 1 ? 'take' : 'takes'}${headlineSuffix}`}
                            </button>
                            {isOpen && (
                              <div className="newsroom-related__list">
                                {cluster.related.map((rel) => (
                                  <div key={rel.card.id}>{renderItemBody(rel, true)}</div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}

                  {/* Soft-muted feed posts stay collapsed as Tapestry muffler stubs until explicitly peeked. */}
                  {showMutedStubs &&
                    mutedCards.map((card) => {
                      const reason = muteReasonByCard.get(card.id)!;
                      const platform = card.feed && isFeedPlatform(card.feed.platform) ? card.feed.platform : 'web';
                      const peeked = peekedMuted.has(card.id);
                      if (peeked) {
                        const item: RankedFeedItem = {
                          card,
                          ai: enrichments.get(card.id),
                          score: 0,
                          reasons: [],
                          vote: votes.get(card.id) ?? 0,
                        };
                        return (
                          <article key={`muted:${card.id}`} className="newsroom-card">
                            {renderItemBody(item, false, () => toggleSet(setPeekedMuted, card.id))}
                          </article>
                        );
                      }
                      return (
                        <div key={`muted:${card.id}`} className="bubble bubble--muffled" role="article">
                          <span className={`bubble__feed-badge bubble__feed-badge--${platform}`}>{feedPlatformLabel(platform)}</span>
                          <span className="bubble__muffler-text">
                            Muted ({reason}){card.feed?.author ? ` · ${card.feed.author}` : ''}
                          </span>
                          <button
                            type="button"
                            className="bubble__muffler-btn"
                            onClick={() => toggleSet(setPeekedMuted, card.id)}
                          >
                            Peek
                          </button>
                        </div>
                      );
                    })}
                </div>
              )}
              {dcardTopicFooter}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
