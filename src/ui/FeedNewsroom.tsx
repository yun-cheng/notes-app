import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { feedMuteReason, isVaultAdmin } from '../domain/chatSettings';
import { plainText } from '../domain/content';
import { dcardForumDisplayName } from '../domain/dcardParser';
import {
  computeAdaptiveReadingPace,
  decayedSourceStat,
  DEFAULT_FEED_READING_BUDGET,
  feedSourceKey,
  formatFeedSourceKeyLabel,
  normalizeSourceKey,
  type FeedBoardDiscovery,
} from '../domain/feedAdaptive';
import {
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  FEED_CONTENT_KINDS,
  FEED_KIND_LABELS,
  feedAuthorKey,
  feedLabelKey,
  groupAndRankFeedCards,
  hasVisualFeedMedia,
  type FeedBriefing,
  type FeedBriefingWindow,
  type FeedCardAi,
  type FeedContentKind,
  type FeedFeedbackSignal,
  type FeedLabelTrend,
  type FeedStoryCluster,
  type FeedTasteProfile,
  type FeedTasteSuggestion,
  type RankedFeedItem,
} from '../domain/feedDigest';
import { formatDcardLikeLabel } from '../domain/dcardParser';
import { formatFeedHeader } from '../domain/feedDisplay';
import { feedPlatformLabel, isFeedPlatform, safeHttpHref } from '../domain/feedParser';
import { decodeEmbedding } from '../domain/photoVision';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { extractPttTitleTag } from '../domain/pttParser';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import {
  askMyFeed,
  createSpaceFeed,
  enrichFeedDigest,
  fetchFeedBriefing,
  fetchFeedDigestState,
  saveFeedTasteProfile,
  sendFeedFeedback,
} from '../sync/http';
import type { FeedAiUsage, FeedAskCitation } from '../sync/protocol';
import { AttachedPhotos } from './Attachments';
import { FeedMedia } from './bubbles';
import { DcardComments, isDcardArticleCard } from './DcardComments';
import { isPttArticleCard, PttComments, PttPushBadge, PttSeriesNav } from './PttComments';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { useToast } from './Toast';
import { defaultTargetLanguage, TRANSLATE_LANGUAGES } from './translate';
import { markFeedCardEngaged, resetFeedSignalsSession, useFeedScrollSkipObserver, useFeedSignalProfileUpdates } from './useFeedSignals';
import { usePermissions, useViewOnly } from './viewOnly';

export type NewsroomMode = 'for-you' | 'briefing' | 'high-signal' | 'visual' | 'explore' | 'stream';

const BRIEFING_HOURS = Array.from({ length: 24 }, (_, h) => {
  const suffix = h < 12 ? 'AM' : 'PM';
  const display = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return { value: String(h), label: `${display}:00 ${suffix}` };
});

function parseBriefingWindowParam(search: string): FeedBriefingWindow | null {
  const w = new URLSearchParams(search).get('window');
  return w === '24h' || w === '7d' || w === '30d' ? w : null;
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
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

function formatAge(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function trendBadgeText(t: FeedLabelTrend): string {
  if (t.status === 'new') return 'NEW';
  if (t.status === 'spiking' && t.deltaPct !== null) return `↑ +${t.deltaPct}%`;
  if (t.status === 'rising' && t.deltaPct !== null) return `↗ +${t.deltaPct}%`;
  if (t.status === 'cooling' && t.deltaPct !== null) return `↘ ${t.deltaPct}%`;
  return `${t.recentCount}`;
}

function WeightChipGroup({
  title,
  items,
  explicit,
  learned,
  prefix = '',
  disabled = false,
  onCycle,
}: {
  title: string;
  items: readonly { key: string; label: string }[];
  explicit: Record<string, number>;
  learned: Record<string, number>;
  prefix?: string;
  disabled?: boolean;
  onCycle: (key: string, label: string, nextVal: number) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="newsroom-taste__group">
      <span className="newsroom-taste__sub">{title}</span>
      <div className="newsroom-weight-chips">
        {items.map(({ key, label }) => {
          const exp = explicit[key] ?? 0;
          const lrn = learned[key] ?? 0;
          const nextVal = exp > 0 ? -2 : exp < 0 ? 0 : 2;
          const stateLabel = exp > 0 ? 'boosted' : exp < 0 ? 'dialed down' : 'normal';
          const nextAction = nextVal > 0 ? 'boost' : nextVal < 0 ? 'dial down' : 'reset';
          return (
            <button
              key={key}
              type="button"
              disabled={disabled}
              aria-label={`${prefix}${label}: ${stateLabel}, click to ${nextAction}`}
              className={`newsroom-weight-chip${exp > 0 ? ' is-boost' : exp < 0 ? ' is-less' : ''}`}
              onClick={() => onCycle(key, label, nextVal)}
            >
              <span>
                {prefix}
                {label}
              </span>
              {exp !== 0 ? (
                <strong>{exp > 0 ? `+${exp}` : exp}</strong>
              ) : lrn !== 0 ? (
                <em>auto {lrn > 0 ? `+${lrn.toFixed(1)}` : lrn.toFixed(1)}</em>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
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
}

export default function FeedNewsroom({
  cards,
  vaultId,
  mode,
  onModeChange,
  filtered = false,
  searchWords = '',
  chronologicalView,
}: FeedNewsroomProps) {
  const { repo } = useServices();
  const vaults = useCardsSelect((v) => v.vaults);
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();

  const mountedRef = useRef(true);
  const stateReqRef = useRef(0);
  const briefingReqRef = useRef(0);
  const askReqRef = useRef(0);
  const profileSeqRef = useRef(0);
  const profileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const loadedVaultKeyRef = useRef<string | null>(null);
  const modeTabRefs = useRef<Partial<Record<NewsroomMode, HTMLButtonElement | null>>>({});
  const tuneBtnRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [selectedLabel, setSelectedLabel] = useState<string>('');
  const [selectedPttTag, setSelectedPttTag] = useState<string>('');
  const [pttMinPushFilter, setPttMinPushFilter] = useState<0 | 30 | 100>(0);
  const [pttSortHot, setPttSortHot] = useState(false);
  const [tasteOpen, setTasteOpen] = useState(false);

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
  const [profile, setProfile] = useState<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const [votes, setVotes] = useState<Map<string, -1 | 0 | 1>>(() => new Map());
  const [enriching, setEnriching] = useState(false);
  const [latestMorningBriefing, setLatestMorningBriefing] = useState<FeedBriefing | null>(null);
  const [morningBannerDismissed, setMorningBannerDismissed] = useState(false);
  const storyListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (viewOnly) setTasteOpen(false);
  }, [viewOnly]);

  useEffect(() => {
    if (!tasteOpen) return;
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], .dialog-backdrop')) return;
      ev.preventDefault();
      setTasteOpen(false);
      tuneBtnRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tasteOpen]);

  // Taste form local state
  const [promptDraft, setPromptDraft] = useState('');
  const [langDraft, setLangDraft] = useState('');
  const [serendipityDraft, setSerendipityDraft] = useState(0.15);
  const [autoDigestDraft, setAutoDigestDraft] = useState(false);
  const [morningHourDraft, setMorningHourDraft] = useState<string>('');
  const [morningPushDraft, setMorningPushDraft] = useState(false);
  const [savingTaste, setSavingTaste] = useState(false);
  const [savingCheckIn, setSavingCheckIn] = useState(false);

  // Card expansion & muffled peek state
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set());
  const [expandedWhy, setExpandedWhy] = useState<Set<string>>(() => new Set());
  const [expandedPttComments, setExpandedPttComments] = useState<Set<string>>(() => new Set());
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
    setSelectedPttTag('');
    setPttMinPushFilter(0);
    setPttSortHot(false);
    briefingReqRef.current++;
    setBriefing(null);
    setBriefingError(null);
    setDiscoveries([]);
    setLatestMorningBriefing(null);
    setMorningBannerDismissed(false);
  }, [vaultId]);

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const currentVault = vaultId ? vaultById.get(vaultId) : undefined;
  const currentSpaceName = currentVault?.name;
  const canManageCurrentFeedSpace = !!vaultId && isVaultAdmin(currentVault?.role);
  const cloudAiAllowed =
    aiAvailable && (!currentVault || (!currentVault.encryption && vaultAllowsCloudTranslate(currentVault)));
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

  const pttCards = useMemo(() => unmutedCards.filter((c) => c.feed?.platform === 'ptt'), [unmutedCards]);
  const pttTagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of pttCards) {
      const tag = extractPttTitleTag(c.title);
      if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([tag, count]) => ({ tag, count }));
  }, [pttCards]);

  const pttHotDigest = useMemo(() => {
    if (!pttCards.length) return [] as (NoteCard | TodoCard)[];
    const cutoff = nowTick - WINDOW_MS[briefingWindow];
    const lblKey = selectedLabel ? feedLabelKey(selectedLabel) : '';
    let pool = pttCards.filter((c) => {
      if (c.createdAt < cutoff) return false;
      if (!lblKey) return true;
      const ai = enrichments.get(c.id);
      return ai?.labels.some((l) => feedLabelKey(l) === lblKey) ?? false;
    });
    const nonNegative = pool.filter((c) => (c.feed?.pttPushScore ?? 0) >= 0);
    if (nonNegative.length > 0) pool = nonNegative;
    return pool
      .sort((a, b) => {
        const scoreDiff = (b.feed?.pttPushScore ?? 0) - (a.feed?.pttPushScore ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        const cntDiff = (b.feed?.pttCommentCount ?? 0) - (a.feed?.pttCommentCount ?? 0);
        if (cntDiff !== 0) return cntDiff;
        return b.createdAt - a.createdAt;
      })
      .slice(0, 6);
  }, [pttCards, nowTick, briefingWindow, selectedLabel, enrichments]);

  const newsroomSourceCards = useMemo(() => {
    if (!selectedPttTag && pttMinPushFilter === 0) return unmutedCards;
    const tagLower = selectedPttTag.toLowerCase();
    return unmutedCards.filter((c) => {
      if (c.feed?.platform !== 'ptt') return false;
      if (pttMinPushFilter > 0 && (c.feed.pttPushScore ?? 0) < pttMinPushFilter) return false;
      if (tagLower) {
        const tag = extractPttTitleTag(c.title)?.toLowerCase() ?? '';
        if (tag !== tagLower) return false;
      }
      return true;
    });
  }, [unmutedCards, selectedPttTag, pttMinPushFilter]);

  const effectiveLang = profile.lang || defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);

  // Derive visible unenriched IDs live from visible non-muted, cloud-AI-allowed cards + active digest language.
  const visibleUnenrichedIds = useMemo(() => {
    const out: string[] = [];
    for (const c of unmutedCards) {
      if (!c.feed) continue;
      const v = vaultById.get(c.vaultId);
      if (v && (v.encryption || !vaultAllowsCloudTranslate(v))) continue;
      const e = enrichments.get(c.id);
      if (!e || e.lang !== effectiveLang) out.push(c.id);
    }
    return out;
  }, [unmutedCards, vaultById, enrichments, effectiveLang]);

  const syncDraftsFromProfile = useCallback((raw: FeedTasteProfile) => {
    const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
    profileRef.current = p;
    setProfile(p);
    setPromptDraft(p.interestPrompt);
    setLangDraft(p.lang);
    setSerendipityDraft(p.serendipity);
    setAutoDigestDraft(Boolean(p.autoDigest));
    setMorningHourDraft(p.morningBriefingHour != null ? String(p.morningBriefingHour) : '');
    setMorningPushDraft(Boolean(p.morningBriefingPush));
  }, []);

  const applyServerProfile = useCallback((raw: FeedTasteProfile, seq: number) => {
    if (!mountedRef.current || seq !== profileSeqRef.current) return;
    const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
    profileRef.current = p;
    setProfile(p);
  }, []);

  const loadState = useCallback(async () => {
    const reqId = ++stateReqRef.current;
    const profSeq = ++profileSeqRef.current;
    const targetKey = vaultId ?? '__all__';
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchFeedDigestState({ vaultId, limit: 300 });
      if (!mountedRef.current || reqId !== stateReqRef.current) return;
      const aiMap = new Map<string, FeedCardAi>();
      for (const e of res.enrichments) aiMap.set(e.cardId, e);
      const voteMap = new Map<string, -1 | 0 | 1>();
      for (const [k, v] of Object.entries(res.votes)) voteMap.set(k, v);
      setEnrichments(aiMap);
      setRawEmbeddings(res.embeddings ?? {});
      setDiscoveries(res.discoveries ?? []);
      if (profSeq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
      setProfileLoaded(true);
      loadedVaultKeyRef.current = targetKey;
      setVotes(voteMap);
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
  }, [vaultId, syncDraftsFromProfile]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  // Background implicit signal batches only update learned state — never overwrite explicit prefs or race profileSeqRef.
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

  const handleEnrich = useCallback(async () => {
    if (viewOnly || !cloudAiAllowed || enriching) return;
    const targetIds = visibleUnenrichedIds.slice(0, 10);
    setEnriching(true);
    try {
      const res = await enrichFeedDigest({
        ...(targetIds.length > 0 ? { cardIds: targetIds } : {}),
        vaultId,
        lang: effectiveLang,
        maxItems: 10,
      });
      if (!mountedRef.current) return;
      if (res.enriched.length > 0) {
        setEnrichments((cur) => {
          const next = new Map(cur);
          for (const e of res.enriched) next.set(e.cardId, e);
          return next;
        });
        setNowTick(Date.now());
      }
      if (res.embeddings && Object.keys(res.embeddings).length > 0) {
        setRawEmbeddings((cur) => ({ ...cur, ...res.embeddings }));
      }
      setUsage(res.usage);
      const remaining = Math.max(0, visibleUnenrichedIds.length - res.enriched.length);
      toast(
        res.enriched.length > 0
          ? `AI digested ${res.enriched.length} ${res.enriched.length === 1 ? 'post' : 'posts'}${remaining > 0 ? ` · ${remaining} remaining` : ''}`
          : 'All visible feed posts are already digested',
      );
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not run AI digest.');
    } finally {
      if (mountedRef.current) setEnriching(false);
    }
  }, [viewOnly, cloudAiAllowed, enriching, visibleUnenrichedIds, vaultId, effectiveLang, toast]);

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
    // Reuse a fresh preloaded 24h global Morning Briefing directly without flashing or re-POSTing.
    if (
      briefingWindow === '24h' &&
      !selectedLabel &&
      !vaultId &&
      latestMorningBriefing &&
      latestMorningBriefing.lang === effectiveLang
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

  // Clear Ask My Feed answers when scope changes so stale Q&A never displays under a different label/window.
  useEffect(() => {
    askReqRef.current++;
    setAskResult(null);
    setAskError(null);
  }, [vaultId, briefingWindow, selectedLabel]);

  const handleSaveTaste = async (e: FormEvent) => {
    e.preventDefault();
    if (savingTaste || !canMutateTaste) return;
    const seq = ++profileSeqRef.current;
    setSavingTaste(true);
    try {
      const parsedHour = morningHourDraft === '' ? null : Number(morningHourDraft);
      const tzOffsetMinutes = Math.round(-new Date().getTimezoneOffset());
      const tz = browserTimeZone();
      const prev = profileRef.current;
      const tasteMutated =
        promptDraft.trim() !== prev.interestPrompt ||
        langDraft !== prev.lang ||
        Math.abs(serendipityDraft - prev.serendipity) > 0.001;
      const res = await saveFeedTasteProfile({
        interestPrompt: promptDraft,
        lang: langDraft,
        serendipity: serendipityDraft,
        ...(aiAvailable
          ? {
              autoDigest: autoDigestDraft,
              morningBriefingHour: parsedHour,
              tzOffsetMinutes,
              ...(tz ? { timeZone: tz } : {}),
              morningBriefingPush: parsedHour !== null ? morningPushDraft : false,
            }
          : {}),
      });
      if (!mountedRef.current) return;
      if (seq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
      if (tasteMutated) setLatestMorningBriefing(null);
      toast('Algorithm preferences saved — stream re-ranked');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not save preferences.');
    } finally {
      if (mountedRef.current) setSavingTaste(false);
    }
  };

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
      applyServerProfile(res.profile, seq);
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

  const adjustWeight = async (
    bucket: 'labelWeights' | 'authorWeights' | 'kindWeights' | 'sourceWeights',
    rawKey: string,
    nextVal: number,
    toastLabel: string,
  ) => {
    if (!canMutateTaste) return;
    const key =
      bucket === 'authorWeights'
        ? feedAuthorKey(rawKey)
        : bucket === 'labelWeights'
          ? feedLabelKey(rawKey)
          : bucket === 'sourceWeights'
            ? normalizeSourceKey(rawKey)
            : rawKey;
    if (!key) return;
    const seq = ++profileSeqRef.current;
    const cur = profileRef.current;
    const curBucketMap = cur[bucket] ?? {};
    const prevKeyVal = curBucketMap[key];
    const nextMapSnapshot = { ...curBucketMap };
    if (nextVal === 0) delete nextMapSnapshot[key];
    else nextMapSnapshot[key] = nextVal;
    const optimistic = { ...cur, [bucket]: nextMapSnapshot };
    profileRef.current = optimistic;
    setProfile(optimistic);
    try {
      const res = await saveFeedTasteProfile({ [bucket]: nextMapSnapshot });
      if (mountedRef.current) {
        applyServerProfile(res.profile, seq);
        setLatestMorningBriefing(null);
        toast(toastLabel);
      }
    } catch (err) {
      if (mountedRef.current) {
        if (seq === profileSeqRef.current) {
          const reverted = { ...(profileRef.current[bucket] ?? {}) };
          if (prevKeyVal === undefined) delete reverted[key];
          else reverted[key] = prevKeyVal;
          const nextRev = { ...profileRef.current, [bucket]: reverted };
          profileRef.current = nextRev;
          setProfile(nextRev);
        }
        toast(err instanceof Error ? err.message : 'Could not update weight.');
      }
    }
  };

  const handleResetLearned = async () => {
    if (!canMutateTaste || savingTaste) return;
    const seq = ++profileSeqRef.current;
    try {
      const res = await saveFeedTasteProfile({ resetLearned: true });
      if (mountedRef.current) {
        resetFeedSignalsSession();
        applyServerProfile(res.profile, seq);
        setLatestMorningBriefing(null);
        toast('Cleared learned reading signals');
      }
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not reset signals.');
    }
  };

  const handleSignal = async (card: NoteCard | TodoCard, signal: FeedFeedbackSignal) => {
    if (!canTrackCardSignals(card)) return;
    if (signal !== 'skip' && signal !== 'dismiss' && signal !== 'vote_down') {
      markFeedCardEngaged(card.id);
    }
    const isVote = signal === 'vote_up' || signal === 'vote_down' || signal === 'vote_clear';
    const prevVote = votes.get(card.id) ?? 0;
    const seq = ++profileSeqRef.current;
    if (isVote) {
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
      applyServerProfile(res.profile, seq);
      if (isVote) {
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
        setVotes((cur) => {
          const next = new Map(cur);
          if (prevVote === 0) next.delete(card.id);
          else next.set(card.id, prevVote);
          return next;
        });
        toast(err instanceof Error ? err.message : 'Could not save feedback.');
      }
    }
  };

  const handleOpenCard = (card: NoteCard | TodoCard) => {
    markFeedCardEngaged(card.id);
    // `EntrySheet`'s `useFeedDwellTracker` is the single owner of `'open'` + `'dwell'` signals (prevents double-open races).
    void navigate(cardPath(card), { state: sheetState(location, card) });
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
      if (!mountedRef.current) return;
      setDiscoveries((cur) => cur.filter((d) => d.board !== disc.board));
      const imported = res.imported ?? 0;
      toast(
        imported > 0
          ? `Following PTT ${disc.board} in “${targetVault.name}” · ${imported} posts imported`
          : `Following PTT ${disc.board} in “${targetVault.name}”`,
      );
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : `Could not follow PTT ${disc.board}.`);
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

  // Computed trends and ranked story clusters (strictly excluding muted posts!)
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
    const ranked = groupAndRankFeedCards(newsroomSourceCards, enrichments, profile, votes, nowTick, {
      filterLabel: selectedLabel || undefined,
      highSignalOnly,
      exploreMode,
      embeddingsByCard,
    });
    if (!pttSortHot) return ranked;
    const clusterPeakScore = (cl: FeedStoryCluster) =>
      Math.max(
        cl.primary.card.feed?.pttPushScore ?? -9999,
        ...cl.related.map((r) => r.card.feed?.pttPushScore ?? -9999),
      );
    const clusterPeakComments = (cl: FeedStoryCluster) =>
      Math.max(
        cl.primary.card.feed?.pttCommentCount ?? 0,
        ...cl.related.map((r) => r.card.feed?.pttCommentCount ?? 0),
      );
    return [...ranked].sort((a, b) => {
      const scoreDiff = clusterPeakScore(b) - clusterPeakScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      const cntDiff = clusterPeakComments(b) - clusterPeakComments(a);
      if (cntDiff !== 0) return cntDiff;
      return b.latestAt - a.latestAt;
    });
  }, [needsClusters, newsroomSourceCards, enrichments, profile, votes, nowTick, selectedLabel, highSignalOnly, exploreMode, pttSortHot, embeddingsByCard]);

  const skipTrackKey = useMemo(() => clusters.map((c) => c.primary.card.id).join(','), [clusters]);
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
    return out;
  }, [mode, clusters]);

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

  const knownLabels = useMemo(() => {
    const map = new Map(labelDisplayByKey);
    for (const k of [...Object.keys(profile.labelWeights), ...Object.keys(profile.learnedLabels)]) {
      if (!map.has(k)) map.set(k, k);
    }
    return [...map.entries()].slice(0, 24).map(([key, label]) => ({ key, label }));
  }, [labelDisplayByKey, profile.labelWeights, profile.learnedLabels]);

  const knownAuthors = useMemo(() => {
    const set = new Set<string>([...Object.keys(profile.authorWeights), ...Object.keys(profile.learnedAuthors)]);
    return [...set].slice(0, 16).map((key) => ({ key, label: key }));
  }, [profile.authorWeights, profile.learnedAuthors]);

  const { knownSources, learnedSourceScores } = useMemo(() => {
    const keys = new Set<string>([
      ...Object.keys(profile.sourceWeights ?? {}),
      ...Object.keys(profile.sourceStats ?? {}),
    ]);
    for (const c of unmutedCards) {
      const k = feedSourceKey(c.feed);
      if (k) keys.add(k);
    }
    const scores: Record<string, number> = {};
    for (const [k, stat] of Object.entries(profile.sourceStats ?? {})) {
      const { a, b } = decayedSourceStat(stat, nowTick);
      if (a + b > 4.2) {
        const s = Math.round((a / (a + b) - 0.5) * 4 * 100) / 100;
        if (Math.abs(s) >= 0.08) scores[k] = s;
      }
    }
    const items = [...keys].slice(0, 18).map((key) => ({ key, label: formatFeedSourceKeyLabel(key) || key }));
    return { knownSources: items, learnedSourceScores: scores };
  }, [profile.sourceWeights, profile.sourceStats, unmutedCards, nowTick]);

  const readingPace = useMemo(
    () => computeAdaptiveReadingPace(profile.readingBudget ?? DEFAULT_FEED_READING_BUDGET),
    [profile.readingBudget],
  );

  const visibleDiscoveries = useMemo(
    () => discoveries.filter((d) => !dismissedDiscoveries.has(d.board)),
    [discoveries, dismissedDiscoveries],
  );

  const kindItems = useMemo(
    () => FEED_CONTENT_KINDS.map((k: FeedContentKind) => ({ key: k, label: FEED_KIND_LABELS[k] })),
    [],
  );

  const langOptions = useMemo(() => {
    const base = [
      { code: '', label: 'Follow browser language' },
      ...TRANSLATE_LANGUAGES.map((l) => ({ code: l.code, label: l.label })),
    ];
    if (langDraft && !base.some((o) => o.code === langDraft)) {
      base.push({ code: langDraft, label: langDraft });
    }
    return base;
  }, [langDraft]);

  const toggleSet = (setter: (fn: (cur: Set<string>) => Set<string>) => void, id: string) => {
    setter((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderCardActions = (item: RankedFeedItem) => {
    const { card, vote } = item;
    const safeUrl = card.feed?.url ? safeHttpHref(card.feed.url) ?? undefined : undefined;
    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
    const canPin = !viewOnly && may(card).pin && !card.archived && !card.template;
    const trackable = canTrackCardSignals(card);
    return (
      <div className="newsroom-card__actions">
        {trackable && (
          <>
            <button
              type="button"
              className={`newsroom-act${vote === 1 ? ' is-on' : ''}`}
              aria-pressed={vote === 1}
              title="More like this"
              onClick={() => void handleSignal(card, vote === 1 ? 'vote_clear' : 'vote_up')}
            >
              👍 More
            </button>
            <button
              type="button"
              className={`newsroom-act${vote === -1 ? ' is-on is-neg' : ''}`}
              aria-pressed={vote === -1}
              title="Less like this"
              onClick={() => void handleSignal(card, vote === -1 ? 'vote_clear' : 'vote_down')}
            >
              👎 Less
            </button>
          </>
        )}
        {canPin && (
          <button
            type="button"
            className={`newsroom-act${pinned ? ' is-on' : ''}`}
            aria-pressed={pinned}
            onClick={() => void handlePinCard(card)}
          >
            {pinned ? 'Pinned' : 'Pin'}
          </button>
        )}
        {isPttArticleCard(card) && (
          <button
            type="button"
            className={`newsroom-act${expandedPttComments.has(card.id) ? ' is-on' : ''}`}
            aria-expanded={expandedPttComments.has(card.id)}
            onClick={() => {
              markFeedCardEngaged(card.id);
              toggleSet(setExpandedPttComments, card.id);
            }}
          >
            <Icon name="comment" size={13} />
            <span>
              {expandedPttComments.has(card.id)
                ? 'Hide comments'
                : typeof card.feed?.pttCommentCount === 'number' && card.feed.pttCommentCount > 0
                  ? `${card.feed.pttCommentCount}`
                  : 'Comments'}
            </span>
          </button>
        )}
        {isDcardArticleCard(card) &&
          ((card.feed?.dcardComments?.length ?? 0) > 0 || (card.feed?.dcardCommentCount ?? 0) > 0) && (
            <button
              type="button"
              className={`newsroom-act${expandedPttComments.has(card.id) ? ' is-on' : ''}`}
              aria-expanded={expandedPttComments.has(card.id)}
              onClick={() => {
                markFeedCardEngaged(card.id);
                toggleSet(setExpandedPttComments, card.id);
              }}
            >
              <Icon name="comment" size={13} />
              <span>
                {expandedPttComments.has(card.id)
                  ? 'Hide comments'
                  : `${Math.max(card.feed?.dcardCommentCount ?? 0, card.feed?.dcardComments?.length ?? 0)}`}
              </span>
            </button>
          )}
        {isDcardArticleCard(card) && formatDcardLikeLabel(card.feed?.dcardLikeCount) && (
          <span className="dcard-heat-pill" title={`❤️ ${card.feed?.dcardLikeCount ?? 0} likes`}>
            ♥ {formatDcardLikeLabel(card.feed?.dcardLikeCount)}
          </span>
        )}
        <button type="button" className="newsroom-act" onClick={() => handleOpenCard(card)}>
          Read
        </button>
        {safeUrl && (
          <a
            className="newsroom-act"
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => {
              if (trackable) void handleSignal(card, 'open');
            }}
          >
            Original ↗
          </a>
        )}
      </div>
    );
  };

  const renderItemBody = (item: RankedFeedItem, isRelated = false, onHideMuted?: () => void) => {
    const { card, ai } = item;
    const excerpt = plainText(card.content).slice(0, isRelated ? 180 : 320);
    const header = card.feed ? formatFeedHeader(card.feed, { currentSpaceName }) : null;
    const author = card.feed?.author || card.feed?.source || '';
    const whyOpen = expandedWhy.has(card.id);

    return (
      <div className={isRelated ? 'newsroom-related__item' : 'newsroom-card__inner'}>
        <div className="newsroom-card__meta">
          {header && (
            <span className="bubble__feed-trail">
              <span className="bubble__feed-author" title={header.primaryTitle}>
                {header.primary}
              </span>
              {header.destination && (
                <>
                  <span className="bubble__feed-sep" aria-hidden="true">
                    ›
                  </span>
                  <span className="bubble__feed-source">{header.destination}</span>
                </>
              )}
            </span>
          )}
          <span className="newsroom-card__age">{formatAge(card.createdAt, nowTick)}</span>
          {ai && <span className="newsroom-kind-pill">{FEED_KIND_LABELS[ai.kind]}</span>}
          {onHideMuted && (
            <button type="button" className="bubble__muffler-btn" onClick={onHideMuted}>
              Hide
            </button>
          )}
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
        </div>

        {ai?.summary && <p className="newsroom-card__tldr">{ai.summary}</p>}
        {card.title && (
          <h3 className="newsroom-card__title">
            <button type="button" className="newsroom-card__title-btn" onClick={() => handleOpenCard(card)}>
              {card.title}
            </button>
          </h3>
        )}
        {excerpt && (!ai?.summary || excerpt.toLowerCase() !== ai.summary.toLowerCase()) && (
          <p className="newsroom-card__excerpt" onClick={() => { if (!String(window.getSelection() ?? '')) handleOpenCard(card); }}>
            {excerpt}
          </p>
        )}

        {!isRelated && (
          <>
            <FeedMedia card={card} />
            <AttachedPhotos card={card} includePureMedia />
          </>
        )}

        {ai && ai.labels.length > 0 && (
          <div className="newsroom-card__labels" aria-label="Topic labels">
            {ai.labels.map((lbl) => {
              const isSelected = feedLabelKey(lbl) === feedLabelKey(selectedLabel);
              return (
                <button
                  key={lbl}
                  type="button"
                  className={`newsroom-label-pill${isSelected ? ' is-active' : ''}`}
                  onClick={() => setSelectedLabel(isSelected ? '' : lbl)}
                >
                  #{lbl}
                </button>
              );
            })}
          </div>
        )}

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
                <span>Baseline chronological & quality score</span>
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
                {author && (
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
        {isPttArticleCard(card) && <PttSeriesNav card={card} compact />}
        {isPttArticleCard(card) && expandedPttComments.has(card.id) && (
          <PttComments card={card} compact aiAvailable={cloudAiAllowed} onUsage={setUsage} />
        )}
        {isDcardArticleCard(card) && expandedPttComments.has(card.id) && (
          <DcardComments card={card} compact aiAvailable={aiAvailable} onUsage={setUsage} />
        )}
      </div>
    );
  };

  const showLabelStrip = trends.length > 0 || !!selectedLabel;
  const visibleUnenrichedCount = visibleUnenrichedIds.length;
  const hasPttFilter = !!selectedPttTag || pttMinPushFilter > 0;
  const showMutedStubs = mode === 'for-you' && !selectedLabel && !hasPttFilter && mutedCards.length > 0;
  const unenrichedBanner =
    !viewOnly && visibleUnenrichedCount > 0 && cloudAiAllowed ? (
      <div className="newsroom-banner">
        <span>
          {visibleUnenrichedCount} {visibleUnenrichedCount === 1 ? 'post hasn’t' : 'posts haven’t'} been AI-labeled or grouped yet.
        </span>
        <button type="button" className="btn btn--primary" disabled={enriching} onClick={() => void handleEnrich()}>
          {enriching ? 'Digesting…' : `Digest next ${Math.min(10, visibleUnenrichedCount)} with Gemma 4`}
        </button>
      </div>
    ) : null;

  const modeTabs = [
    ['for-you', 'For You'],
    ['briefing', 'Briefing & Trends'],
    ['high-signal', 'High Signal'],
    ['visual', 'Visual Wall'],
    ['explore', 'Explore'],
    ['stream', 'Latest'],
  ] as const;

  const handleModeTabKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    const idx = modeTabs.findIndex(([id]) => id === mode);
    let nextIdx = -1;
    if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % modeTabs.length;
    else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + modeTabs.length) % modeTabs.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = modeTabs.length - 1;
    if (nextIdx >= 0) {
      ev.preventDefault();
      const next = modeTabs[nextIdx][0];
      onModeChange(next);
      modeTabRefs.current[next]?.focus();
    }
  };

  return (
    <div className="newsroom">
      <div className="newsroom-bar">
        <div className="newsroom-modes" role="tablist" aria-label="Feed view mode" onKeyDown={handleModeTabKeyDown}>
          {modeTabs.map(([id, label]) => (
            <button
              key={id}
              ref={(el) => {
                modeTabRefs.current[id] = el;
              }}
              id={`newsroom-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={mode === id}
              aria-controls="newsroom-panel"
              tabIndex={mode === id ? 0 : -1}
              className={`newsroom-mode${mode === id ? ' is-active' : ''}`}
              onClick={() => onModeChange(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="newsroom-bar__right">
          {cloudAiAllowed && profile.autoDigest && (
            <span className="newsroom-auto-pill" title="New feed posts are automatically labeled and grouped in the background">
              Auto-digest on
            </span>
          )}
          {!viewOnly && cloudAiAllowed && (
            <button
              type="button"
              className="btn btn--quiet newsroom-digest-btn"
              disabled={enriching || loading || unmutedCards.length === 0}
              title={usage ? `AI Digest calls today: ${usage.used}/${usage.limit}` : 'Label, summarize, and group unread posts with Gemma 4'}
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
          {!viewOnly && (
            <button
              ref={tuneBtnRef}
              type="button"
              className={`btn btn--quiet${tasteOpen ? ' is-active' : ''}`}
              aria-expanded={tasteOpen}
              onClick={() => setTasteOpen((v) => !v)}
            >
              Tune Algo
            </button>
          )}
        </div>
      </div>

      {!viewOnly && tasteOpen && (
        <section className="newsroom-taste" aria-label="Algorithm and taste preferences">
          <div className="newsroom-taste__head">
            <div>
              <strong>Steer your personal algorithm</strong>
              <p className="prose-note">
                Tell the feed directly what you want more or less of. Your pins, saves, opens, and 👍/👎 votes also tune ranking automatically.
              </p>
            </div>
            {usage && (
              <span className="newsroom-quota" title={`Resets at ${usage.resetsAt}`}>
                AI today: {usage.used}/{usage.limit}
              </span>
            )}
          </div>

          <form className="newsroom-taste__form" onSubmit={(e) => void handleSaveTaste(e)}>
            <label className="feed-cfg__mute-field">
              <span>What do you want to read? (plain-English interest prompt)</span>
              <textarea
                className="text-input newsroom-taste__prompt"
                rows={2}
                aria-label="Interest prompt"
                placeholder="e.g. More deep engineering breakdowns, camera/ISP tech, and close friends' updates; less crypto hype and product promos"
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
              />
            </label>

            <div className="newsroom-taste__row">
              <label className="feed-cfg__mute-field">
                <span>AI labels & summaries language</span>
                <select aria-label="Digest language" value={langDraft} onChange={(e) => setLangDraft(e.target.value)}>
                  {langOptions.map((opt) => (
                    <option key={opt.code || 'auto'} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="feed-cfg__mute-field">
                <span>Serendipity / Exploration ({Math.round(serendipityDraft * 100)}%)</span>
                <input
                  type="range"
                  min={0}
                  max={0.5}
                  step={0.05}
                  aria-label="Serendipity"
                  value={serendipityDraft}
                  onChange={(e) => setSerendipityDraft(Number(e.target.value))}
                />
              </label>
            </div>

            {aiAvailable && (
              <div className="newsroom-taste__automation">
                <span className="newsroom-taste__sub">Hands-free automation (Gemma 4)</span>
                <label className="newsroom-toggle-row">
                  <input
                    type="checkbox"
                    aria-label="Background AI auto-digest"
                    checked={autoDigestDraft}
                    onChange={(e) => setAutoDigestDraft(e.target.checked)}
                  />
                  <span>
                    Auto-digest new feed posts in the background{' '}
                    <small className="prose-note">(pauses automatically when 20 daily calls remain for interactive use)</small>
                  </span>
                </label>

                <div className="newsroom-taste__row">
                  <label className="feed-cfg__mute-field">
                    <span>Scheduled Morning Briefing (local time)</span>
                    <select
                      aria-label="Morning briefing hour"
                      value={morningHourDraft}
                      onChange={(e) => {
                        setMorningHourDraft(e.target.value);
                        if (e.target.value === '') setMorningPushDraft(false);
                      }}
                    >
                      <option value="">Off</option>
                      {BRIEFING_HOURS.map((h) => (
                        <option key={h.value} value={h.value}>
                          Daily at {h.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className={`newsroom-toggle-row newsroom-toggle-row--inline${morningHourDraft === '' ? ' is-disabled' : ''}`}>
                    <input
                      type="checkbox"
                      aria-label="Morning briefing push notification"
                      disabled={morningHourDraft === ''}
                      checked={morningHourDraft !== '' && morningPushDraft}
                      onChange={(e) => setMorningPushDraft(e.target.checked)}
                    />
                    <span>Send push notification when ready</span>
                  </label>
                </div>
              </div>
            )}

            <div className="newsroom-taste__actions">
              <button type="submit" className="btn btn--primary" disabled={!canMutateTaste || savingTaste || savingCheckIn}>
                {savingTaste ? 'Saving…' : 'Save algorithm preferences'}
              </button>
              <button
                type="button"
                className="btn btn--quiet"
                disabled={!canMutateTaste || savingTaste || savingCheckIn}
                onClick={() => void handleResetLearned()}
              >
                Reset learned signals
              </button>
            </div>
          </form>

          {readingPace.dailyReads > 0 && (
            <div className="newsroom-pace-pill">
              <strong>Adaptive pace:</strong>{' '}
              <span>
                {readingPace.pace === 'light' ? 'Light' : readingPace.pace === 'avid' ? 'Avid' : 'Steady'} reader (~
                {readingPace.dailyReads} {readingPace.dailyReads === 1 ? 'post' : 'posts'}/day) · auto-tuning board priority, keywords &amp; poll freshness
              </span>
            </div>
          )}
          <WeightChipGroup
            title="Boards & sources (click to cycle Boost / Normal / Less)"
            items={knownSources}
            explicit={profile.sourceWeights ?? {}}
            learned={learnedSourceScores}
            disabled={!canMutateTaste}
            onCycle={(key, label, nextVal) =>
              void adjustWeight(
                'sourceWeights',
                key,
                nextVal,
                nextVal > 0 ? `Boosted ${label}` : nextVal < 0 ? `Dialed down ${label}` : `Reset ${label}`,
              )
            }
          />
          <WeightChipGroup
            title="Content kinds (click to cycle Boost / Normal / Less)"
            items={kindItems}
            explicit={profile.kindWeights}
            learned={profile.learnedKinds}
            disabled={!canMutateTaste}
            onCycle={(key, label, nextVal) =>
              void adjustWeight(
                'kindWeights',
                key,
                nextVal,
                nextVal > 0 ? `Boosted ${label}` : nextVal < 0 ? `Dialed down ${label}` : `Reset ${label}`,
              )
            }
          />
          <WeightChipGroup
            title="Topic labels (click to cycle Boost / Normal / Less)"
            items={knownLabels}
            explicit={profile.labelWeights}
            learned={profile.learnedLabels}
            prefix="#"
            disabled={!canMutateTaste}
            onCycle={(_key, label, nextVal) =>
              void adjustWeight(
                'labelWeights',
                label,
                nextVal,
                nextVal > 0 ? `Boosted #${label}` : nextVal < 0 ? `Dialed down #${label}` : `Reset #${label}`,
              )
            }
          />
          <WeightChipGroup
            title="Authors & sources (explicit + learned)"
            items={knownAuthors}
            explicit={profile.authorWeights}
            learned={profile.learnedAuthors}
            prefix="@"
            disabled={!canMutateTaste}
            onCycle={(key, _label, nextVal) =>
              void adjustWeight(
                'authorWeights',
                key,
                nextVal,
                nextVal > 0 ? `Boosted @${key}` : nextVal < 0 ? `Dialed down @${key}` : `Reset @${key}`,
              )
            }
          />
        </section>
      )}

      {mode === 'stream' ? (
        <div id="newsroom-panel" role="tabpanel" aria-labelledby="newsroom-tab-stream">
          {chronologicalView}
        </div>
      ) : (
        <div id="newsroom-panel" className="newsroom-body" role="tabpanel" aria-labelledby={`newsroom-tab-${mode}`}>
          {loadError && (
            <div className="newsroom-banner" role="alert">
              <span className="field-error">{loadError}</span>
              <button type="button" className="btn btn--quiet" onClick={() => void loadState()}>
                Retry
              </button>
            </div>
          )}

          {showLabelStrip && (
            <div className="newsroom-labels-strip" role="group" aria-label="Filter by AI topic label">
              <button
                type="button"
                aria-pressed={!selectedLabel}
                className={`chip filter-chip${!selectedLabel ? ' is-set' : ''}`}
                onClick={() => setSelectedLabel('')}
              >
                All topics
              </button>
              {trends.slice(0, 14).map((t) => {
                const active = feedLabelKey(selectedLabel) === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    aria-pressed={active}
                    className={`chip filter-chip newsroom-trend-chip newsroom-trend-chip--${t.status}${active ? ' is-set' : ''}`}
                    onClick={() => setSelectedLabel(active ? '' : t.label)}
                  >
                    <span>#{t.label}</span>
                    <span className="newsroom-trend-chip__delta">{trendBadgeText(t)}</span>
                  </button>
                );
              })}
              {selectedLabel && !trends.some((t) => t.key === feedLabelKey(selectedLabel)) && (
                <button type="button" className="chip filter-chip is-set" onClick={() => setSelectedLabel('')}>
                  #{selectedLabel} ×
                </button>
              )}
              {selectedLabel && mode !== 'briefing' && (
                <button
                  type="button"
                  className="btn btn--quiet newsroom-summarize-label"
                  onClick={() => onModeChange('briefing')}
                >
                  Summarize #{selectedLabel} trends →
                </button>
              )}
            </div>
          )}

          {mode !== 'briefing' && (pttCards.length > 0 || hasPttFilter) && (
            <div className="ptt-filter-bar" role="group" aria-label="PTT quick filters">
              <span className="ptt-filter-bar__label">PTT 快捷篩選</span>
              <button
                type="button"
                aria-pressed={!hasPttFilter}
                className={`ptt-filter-chip${!hasPttFilter ? ' is-active' : ''}`}
                onClick={() => {
                  setPttMinPushFilter(0);
                  setSelectedPttTag('');
                }}
              >
                全部
              </button>
              <button
                type="button"
                aria-pressed={pttMinPushFilter === 30}
                className={`ptt-filter-chip${pttMinPushFilter === 30 ? ' is-active' : ''}`}
                onClick={() => setPttMinPushFilter((cur) => (cur === 30 ? 0 : 30))}
              >
                熱門 ≥30推
              </button>
              <button
                type="button"
                aria-pressed={pttMinPushFilter === 100}
                className={`ptt-filter-chip${pttMinPushFilter === 100 ? ' is-active' : ''}`}
                onClick={() => setPttMinPushFilter((cur) => (cur === 100 ? 0 : 100))}
              >
                爆文
              </button>
              {pttTagCounts.map(({ tag, count }) => {
                const active = selectedPttTag.toLowerCase() === tag.toLowerCase();
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    className={`ptt-filter-chip${active ? ' is-active' : ''}`}
                    onClick={() => setSelectedPttTag(active ? '' : tag)}
                  >
                    [{tag}] ({count})
                  </button>
                );
              })}
              {selectedPttTag && !pttTagCounts.some((t) => t.tag.toLowerCase() === selectedPttTag.toLowerCase()) && (
                <button
                  type="button"
                  aria-pressed
                  className="ptt-filter-chip is-active"
                  onClick={() => setSelectedPttTag('')}
                >
                  [{selectedPttTag}] ×
                </button>
              )}
              <button
                type="button"
                aria-pressed={pttSortHot}
                className={`ptt-filter-chip${pttSortHot ? ' is-active' : ''}`}
                onClick={() => setPttSortHot((v) => !v)}
              >
                {pttSortHot ? '🔥 推文熱度排序' : '依推文熱度排序'}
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

              {pttHotDigest.length > 0 && (
                <section className="ptt-hot-strip" aria-label="PTT 熱門與爆文精選">
                  <div className="newsroom-section-head">
                    <strong>🔥 PTT 熱門 / 爆文精選 ({WINDOW_OPTIONS.find((w) => w.key === briefingWindow)?.label})</strong>
                    <span className="prose-note">依推文熱度與樓數排序</span>
                  </div>
                  <div className="ptt-hot-strip__grid">
                    {pttHotDigest.map((card) => {
                      const openComments = expandedPttComments.has(card.id);
                      return (
                        <article key={card.id} className="ptt-hot-card">
                          <div className="ptt-hot-card__top">
                            {card.feed?.pttBoard && (
                              <span className="ptt-board-pill">{card.feed.pttBoard}</span>
                            )}
                            <PttPushBadge label={card.feed?.pttPushLabel} score={card.feed?.pttPushScore} />
                            <span className="ptt-hot-card__age">{formatAge(card.createdAt, nowTick)}</span>
                          </div>
                          <button
                            type="button"
                            className="ptt-hot-card__title"
                            onClick={() => handleOpenCard(card)}
                          >
                            {card.title || '(Untitled PTT post)'}
                          </button>
                          <div className="ptt-hot-card__foot">
                            {card.feed?.author && (
                              <span className="prose-note">{card.feed.author}</span>
                            )}
                            {isPttArticleCard(card) && (
                              <button
                                type="button"
                                className={`newsroom-act${openComments ? ' is-on' : ''}`}
                                aria-expanded={openComments}
                                onClick={() => toggleSet(setExpandedPttComments, card.id)}
                              >
                                {openComments
                                  ? '收起推文'
                                  : typeof card.feed?.pttCommentCount === 'number' && card.feed.pttCommentCount > 0
                                    ? `💬 ${card.feed.pttCommentCount}`
                                    : '💬 推文'}
                              </button>
                            )}
                          </div>
                          {openComments && isPttArticleCard(card) && (
                            <PttComments card={card} compact aiAvailable={cloudAiAllowed} onUsage={setUsage} />
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}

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
                  <p className="prose-note">Ask My Feed Q&A becomes available once Cloudflare Workers AI is configured.</p>
                ) : !cloudAiAllowed ? (
                  <p className="prose-note">Ask My Feed Q&A is paused because cloud AI is disabled for this space.</p>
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
              {unenrichedBanner}

              {visualItems.length === 0 ? (
                <div className="newsroom-empty">
                  <p>
                    {hasPttFilter
                      ? 'No visual PTT posts match your current PTT filters.'
                      : selectedLabel
                        ? `No visual posts labeled #${selectedLabel} match your current filters.`
                        : 'No photo or visual feed posts yet. Instagram, photo-bearing RSS posts, and visual-tagged items appear here.'}
                  </p>
                  {cards.length === 0 && !filtered && !searchWords && vaultId && canManageCurrentFeedSpace && (
                    <Link className="btn btn--primary" to={`/vault/${encodeURIComponent(vaultId)}`} state={{ fromSpace: true }}>
                      Manage feed sources
                    </Link>
                  )}
                  {hasPttFilter && (
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() => {
                        setPttMinPushFilter(0);
                        setSelectedPttTag('');
                      }}
                    >
                      Clear PTT filters
                    </button>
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
                    const platform = card.feed && isFeedPlatform(card.feed.platform) ? card.feed.platform : 'web';
                    const author = card.feed?.author || card.feed?.source || '';
                    const caption = ai?.summary || card.title || plainText(card.content).slice(0, 140);
                    return (
                      <article key={card.id} className="newsroom-visual-card">
                        <div className="newsroom-visual-card__media">
                          <FeedMedia card={card} />
                          <AttachedPhotos card={card} includePureMedia />
                        </div>
                        <div className="newsroom-visual-card__body">
                          <div className="newsroom-card__meta">
                            <span className={`bubble__feed-badge bubble__feed-badge--${platform}`}>{feedPlatformLabel(platform)}</span>
                            {platform === 'ptt' && card.feed?.pttBoard && <span className="ptt-board-pill">{card.feed.pttBoard}</span>}
                            {platform === 'ptt' && <PttPushBadge label={card.feed?.pttPushLabel} score={card.feed?.pttPushScore} />}
                            {platform === 'dcard' && (card.feed?.dcardForum || card.feed?.dcardForumName) && (
                              <span className="ptt-board-pill">{dcardForumDisplayName(card.feed.dcardForum, card.feed.dcardForumName)}</span>
                            )}
                            {author && <span className="newsroom-card__author">{author}</span>}
                            <span className="newsroom-card__age">{formatAge(card.createdAt, nowTick)}</span>
                          </div>
                          {caption && (
                            <p className="newsroom-visual-card__caption">
                              <button type="button" className="newsroom-card__title-btn" onClick={() => handleOpenCard(card)}>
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
                          {isPttArticleCard(card) && expandedPttComments.has(card.id) && (
                            <PttComments card={card} compact aiAvailable={cloudAiAllowed} onUsage={setUsage} />
                          )}
                          {isDcardArticleCard(card) && expandedPttComments.has(card.id) && (
                            <DcardComments card={card} compact aiAvailable={aiAvailable} onUsage={setUsage} />
                          )}
                        </div>
                      </article>
                    );
                  })}
                </section>
              )}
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

              {unenrichedBanner}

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
                      ? `Nothing in your feeds has “${searchWords}” in it.`
                      : hasPttFilter
                        ? 'No PTT posts match your current PTT filters.'
                        : cards.length === 0 && filtered
                          ? 'No feed posts match the current filters.'
                          : cards.length === 0
                            ? vaultId
                              ? 'No feed posts yet. Add or sync a feed source in this space’s settings to start reading.'
                              : 'No feed posts yet. Create a Feed Space from + New space → From a feed source to subscribe to PTT, RSS, or social feeds.'
                            : mode === 'high-signal'
                              ? 'No high-signal (4–5/5) posts yet. Click AI Digest to score incoming posts, or switch to For You.'
                              : mode === 'explore'
                                ? 'No fresh exploratory stories match right now. Digest more posts or switch back to For You.'
                                : selectedLabel
                                  ? `No posts labeled #${selectedLabel} match your current filters.`
                                  : 'No feed posts match your current filters.'}
                  </p>
                  {cards.length === 0 && !filtered && !searchWords && vaultId && canManageCurrentFeedSpace && (
                    <Link className="btn btn--primary" to={`/vault/${encodeURIComponent(vaultId)}`} state={{ fromSpace: true }}>
                      Manage feed sources
                    </Link>
                  )}
                  {hasPttFilter && (
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() => {
                        setPttMinPushFilter(0);
                        setSelectedPttTag('');
                      }}
                    >
                      Clear PTT filters
                    </button>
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

                        {renderItemBody(cluster.primary, false)}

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
            </div>
          )}
        </div>
      )}
    </div>
  );
}
