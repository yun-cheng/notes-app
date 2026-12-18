import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { feedMuteReason } from '../domain/chatSettings';
import { displayTitle, plainText } from '../domain/content';
import { canRemindEveryone as vaultAllowsRemindEveryone, formatReminderTime } from '../domain/entryReminders';
import {
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  estimateReadingMinutes,
  FEED_CONTENT_KINDS,
  FEED_KIND_LABELS,
  feedAuthorKey,
  feedLabelKey,
  formatReadingTime,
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
import { feedPlatformLabel, isFeedPlatform } from '../domain/feedParser';
import { fromMarkdown } from '../domain/markdownIn';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { extractPttTitleTag } from '../domain/pttParser';
import type { JSONNode, NoteCard, TodoCard, Vault } from '../domain/types';
import { canWriteIn } from '../domain/access';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { setEntryReminder } from '../state/entryReminders';
import {
  askMyFeed,
  clipWebUrl,
  enrichFeedDigest,
  fetchFeedBriefing,
  fetchFeedDigestState,
  reportVaultRead,
  saveFeedTasteProfile,
  sendFeedFeedback,
  type ClippedArticleResponse,
} from '../sync/http';
import type { FeedAiUsage, FeedAskCitation } from '../sync/protocol';
import { AttachedPhotos } from './Attachments';
import { FeedMedia } from './bubbles';
import { isPttArticleCard, PttComments, PttPushBadge, PttSeriesNav } from './PttComments';
import { FeedArticleReader } from './FeedArticleReader';
import { archiveFeedImagesToDrive, safeFeedImageUrls } from './feedMediaArchive';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { ReminderDialog } from './ReminderPicker';
import { useToast } from './Toast';
import { defaultTargetLanguage, TRANSLATE_LANGUAGES } from './translate';
import { usePopover } from './usePopover';
import { useUndo } from './useUndo';
import { isEditableElement } from './useVisualViewport';
import { markVaultSeen, useVaultSeen } from './vaultSeen';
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

const SAFE_HTTP_URL = /^https?:\/\//i;
const safeHttpUrl = (url?: string): string | undefined => (url && SAFE_HTTP_URL.test(url) ? url : undefined);
const INTERACTIVE_ENTER_SELECTOR =
  'button, a[href], summary, input, textarea, select, [role="button"], [role="tab"], [role="menuitem"], [contenteditable="true"]';

const MARK_READ_OPTIONS: readonly { olderThanMs: number | null; label: string; toast: string }[] = [
  { olderThanMs: null, label: 'Mark all as read', toast: 'Marked all feed posts as read' },
  { olderThanMs: 86_400_000, label: 'Mark older than 24h as read', toast: 'Marked posts older than 24h as read' },
  { olderThanMs: 7 * 86_400_000, label: 'Mark older than 7 days as read', toast: 'Marked posts older than 7 days as read' },
];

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
  onCycle,
}: {
  title: string;
  items: readonly { key: string; label: string }[];
  explicit: Record<string, number>;
  learned: Record<string, number>;
  prefix?: string;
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
          return (
            <button
              key={key}
              type="button"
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
  const { repo, photos, accountId } = useServices();
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const seen = useVaultSeen(accountId);
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const { said } = useUndo();
  const markReadPopover = usePopover();
  const { close: closeMarkRead } = markReadPopover;
  const clippingRef = useRef<Set<string>>(new Set());

  const mountedRef = useRef(true);
  const stateReqRef = useRef(0);
  const briefingReqRef = useRef(0);
  const askReqRef = useRef(0);
  const profileSeqRef = useRef(0);
  const profileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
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

  useEffect(() => {
    setSelectedPttTag('');
    setPttMinPushFilter(0);
    setPttSortHot(false);
  }, [vaultId]);

  // Server digest state
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiAvailable, setAiAvailable] = useState(true);
  const [usage, setUsage] = useState<FeedAiUsage | null>(null);
  const [enrichments, setEnrichments] = useState<Map<string, FeedCardAi>>(() => new Map());
  const [profile, setProfile] = useState<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const [votes, setVotes] = useState<Map<string, -1 | 0 | 1>>(() => new Map());
  const [enriching, setEnriching] = useState(false);
  const [latestMorningBriefing, setLatestMorningBriefing] = useState<FeedBriefing | null>(null);
  const [morningBannerDismissed, setMorningBannerDismissed] = useState(false);

  // Taste form local state
  const [promptDraft, setPromptDraft] = useState('');
  const [langDraft, setLangDraft] = useState('');
  const [serendipityDraft, setSerendipityDraft] = useState(0.15);
  const [autoDigestDraft, setAutoDigestDraft] = useState(false);
  const [morningHourDraft, setMorningHourDraft] = useState<string>('');
  const [morningPushDraft, setMorningPushDraft] = useState(false);
  const [savingTaste, setSavingTaste] = useState(false);
  const [savingCheckIn, setSavingCheckIn] = useState(false);

  // Card expansion, reader, triage & muffled peek state
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set());
  const [expandedWhy, setExpandedWhy] = useState<Set<string>>(() => new Set());
  const [expandedPttComments, setExpandedPttComments] = useState<Set<string>>(() => new Set());
  const [peekedMuted, setPeekedMuted] = useState<Set<string>>(() => new Set());
  const [clippedArticles, setClippedArticles] = useState<Map<string, ClippedArticleResponse>>(() => new Map());
  const [openReaders, setOpenReaders] = useState<Set<string>>(() => new Set());
  const [clippingIds, setClippingIds] = useState<Set<string>>(() => new Set());
  const [savingArticleIds, setSavingArticleIds] = useState<Set<string>>(() => new Set());
  const [savedArticleUpdatedAt, setSavedArticleUpdatedAt] = useState<Map<string, number>>(() => new Map());
  const [promoteCardId, setPromoteCardId] = useState<string | null>(null);
  const [remindCard, setRemindCard] = useState<(NoteCard | TodoCard) | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [focusedCardId, setFocusedCardId] = useState<string | null>(null);

  useEffect(() => {
    setPromoteCardId(null);
    setFocusedCardId(null);
    closeMarkRead();
  }, [mode, vaultId, closeMarkRead]);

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

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);

  const cardById = useMemo(() => {
    const map = new Map<string, NoteCard | TodoCard>();
    for (const c of cards) map.set(c.id, c);
    return map;
  }, [cards]);

  const plainTextByCard = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) map.set(c.id, plainText(c.content));
    return map;
  }, [cards]);

  const cardReadMinutes = useMemo(() => {
    const map = new Map<string, number>();
    for (const [id, body] of plainTextByCard) map.set(id, estimateReadingMinutes(body));
    return map;
  }, [plainTextByCard]);

  const clippedReadMinutes = useMemo(() => {
    const map = new Map<string, number>();
    for (const [id, art] of clippedArticles) map.set(id, estimateReadingMinutes(art.markdown));
    return map;
  }, [clippedArticles]);

  // Respect per-Space Tapestry soft-mute mufflers across every Newsroom mode.
  const muteReasonByCard = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      if (!c.feed) continue;
      const settings = vaultById.get(c.vaultId)?.chat?.feed;
      if (!settings?.mutedKeywords?.length && !settings?.mutedAuthors?.length) continue;
      const reason = feedMuteReason(c.feed, `${c.title} ${plainTextByCard.get(c.id) ?? ''}`, settings);
      if (reason) map.set(c.id, reason);
    }
    return map;
  }, [cards, vaultById, plainTextByCard]);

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
      if (profSeq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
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

  const handleEnrich = useCallback(async () => {
    if (enriching) return;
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
  }, [enriching, visibleUnenrichedIds, vaultId, effectiveLang, toast]);

  const loadBriefing = useCallback(
    async (opts: { windowKey?: FeedBriefingWindow; label?: string; force?: boolean } = {}) => {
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
    [briefingWindow, selectedLabel, vaultId, effectiveLang],
  );

  const hasCards = unmutedCards.length > 0;
  useEffect(() => {
    if (mode !== 'briefing' || loading) return;
    if (!hasCards || !aiAvailable) {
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
    void loadBriefing({ windowKey: briefingWindow, label: selectedLabel });
  }, [mode, briefingWindow, selectedLabel, loading, hasCards, aiAvailable, vaultId, latestMorningBriefing, effectiveLang, loadBriefing]);

  // Clear Ask My Feed answers when scope changes so stale Q&A never displays under a different label/window.
  useEffect(() => {
    askReqRef.current++;
    setAskResult(null);
    setAskError(null);
  }, [vaultId, briefingWindow, selectedLabel]);

  const handleSaveTaste = async (e: FormEvent) => {
    e.preventDefault();
    if (savingTaste || loading) return;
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
    if (savingCheckIn || loading || !items.length) return;
    const seq = ++profileSeqRef.current;
    setSavingCheckIn(true);
    try {
      const cur = profileRef.current;
      const nextLabelWeights = { ...cur.labelWeights };
      const nextAuthorWeights = { ...cur.authorWeights };
      const nextKindWeights = { ...cur.kindWeights };
      let touchedLabels = false;
      let touchedAuthors = false;
      let touchedKinds = false;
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
        }
      }
      const res = await saveFeedTasteProfile({
        ...(touchedLabels ? { labelWeights: nextLabelWeights } : {}),
        ...(touchedAuthors ? { authorWeights: nextAuthorWeights } : {}),
        ...(touchedKinds ? { kindWeights: nextKindWeights } : {}),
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
    if (savingCheckIn || loading) return;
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
    bucket: 'labelWeights' | 'authorWeights' | 'kindWeights',
    rawKey: string,
    nextVal: number,
    toastLabel: string,
  ) => {
    const key = bucket === 'authorWeights' ? feedAuthorKey(rawKey) : bucket === 'labelWeights' ? feedLabelKey(rawKey) : rawKey;
    if (!key) return;
    const seq = ++profileSeqRef.current;
    const cur = profileRef.current;
    const prevKeyVal = cur[bucket][key];
    const nextMapSnapshot = { ...cur[bucket] };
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
          const reverted = { ...profileRef.current[bucket] };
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
    if (loading || savingTaste) return;
    const seq = ++profileSeqRef.current;
    try {
      const res = await saveFeedTasteProfile({ resetLearned: true });
      if (mountedRef.current) {
        applyServerProfile(res.profile, seq);
        setLatestMorningBriefing(null);
        toast('Cleared learned reading signals');
      }
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not reset signals.');
    }
  };

  const handleSignal = async (card: NoteCard | TodoCard, signal: FeedFeedbackSignal) => {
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
    const seq = ++profileSeqRef.current;
    void sendFeedFeedback(card.id, 'open')
      .then((res) => applyServerProfile(res.profile, seq))
      .catch(() => undefined);
    void navigate(cardPath(card), { state: sheetState(location, card) });
  };

  const handlePinCard = async (card: NoteCard | TodoCard) => {
    if (viewOnly || !may(card).pin || card.archived || card.template) return;
    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
    try {
      await repo.update(card.id, { pinnedAt: pinned ? null : Date.now() });
      if (!pinned) {
        void handleSignal(card, 'pin');
        const hasExternalImages = may(card).edit && safeFeedImageUrls(card).length > 0;
        if (hasExternalImages) {
          toast('Pinned · archiving preview photos to Drive…');
          void archiveFeedImagesToDrive(card, { photos, repo }, { auto: true })
            .then((res) => {
              if (!mountedRef.current) return;
              if (res.saved > 0) {
                toast(`Archived ${res.saved} ${res.saved === 1 ? 'photo' : 'photos'} to Drive for pinned post`);
              } else if (res.fatalMsg) {
                toast(`Pinned, but photo archive paused: ${res.fatalMsg}`);
              } else if (res.failed > 0) {
                toast('Pinned, but preview photos could not be archived (links may have expired)');
              }
            })
            .catch(() => {
              if (mountedRef.current) toast('Pinned, but preview photos could not be archived.');
            });
          return;
        }
      }
      toast(pinned ? 'Unpinned' : 'Pinned (kept forever & boosted in algo)');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update pin.');
    }
  };

  const handleToggleArticle = async (card: NoteCard | TodoCard) => {
    const safeUrl = safeHttpUrl(card.feed?.url);
    if (!safeUrl) return;
    if (openReaders.has(card.id)) {
      toggleSet(setOpenReaders, card.id);
      return;
    }
    if (clippedArticles.has(card.id)) {
      setOpenReaders((cur) => new Set(cur).add(card.id));
      return;
    }
    if (clippingRef.current.has(card.id) || clippingIds.has(card.id)) return;
    clippingRef.current.add(card.id);
    setClippingIds((cur) => new Set(cur).add(card.id));
    try {
      const clipped = await clipWebUrl(safeUrl);
      if (!mountedRef.current) return;
      setClippedArticles((cur) => {
        const next = new Map(cur);
        next.set(card.id, clipped);
        return next;
      });
      setOpenReaders((cur) => new Set(cur).add(card.id));
      void handleSignal(card, 'open');
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Could not load full article for that link.');
      }
    } finally {
      clippingRef.current.delete(card.id);
      if (mountedRef.current) {
        setClippingIds((cur) => {
          const next = new Set(cur);
          next.delete(card.id);
          return next;
        });
      }
    }
  };

  const handleSaveArticleToNote = async (card: NoteCard | TodoCard, article: ClippedArticleResponse) => {
    if (viewOnly || !may(card).edit || savingArticleIds.has(card.id)) return;
    setSavingArticleIds((cur) => new Set(cur).add(card.id));
    try {
      const parsed = fromMarkdown(article.markdown);
      if (!article.markdown.trim() || !plainText(parsed).trim()) {
        toast('Nothing readable to save from that article.');
        return;
      }
      const articleBlocks = parsed.content ?? [];
      // Archive expiring CDN photos first so `keptBlocks` preserves them and `patchWith` stays the latest write for Undo.
      if (safeFeedImageUrls(card).length > 0) {
        await archiveFeedImagesToDrive(card, { photos, repo }, { auto: true }).catch(() => undefined);
      }
      const action = repo.action();
      const updated = await repo.patchWith(card.id, (latest) => {
        if (latest.type !== 'note' && latest.type !== 'todo') return null;
        // Preserve any Drive-archived photo/file blocks and checklist tasks already on the entry at the top.
        const keptBlocks = (latest.content.content ?? []).filter(
          (b) => b.type === 'photo' || b.type === 'file' || b.type === 'taskList',
        );
        const nextContent: JSONNode = {
          type: 'doc',
          content: [...keptBlocks, ...articleBlocks],
        };
        const nextTitle = !latest.title.trim() && article.title ? article.title.slice(0, 200) : latest.title;
        return { title: nextTitle, content: nextContent };
      });
      if (!updated) {
        toast('Entry was deleted before the article could be saved.');
        return;
      }
      if (mountedRef.current) {
        setSavedArticleUpdatedAt((cur) => {
          const next = new Map(cur);
          next.set(card.id, updated.updatedAt);
          return next;
        });
      }
      said('Full article saved to note (searchable & offline-ready)', action);
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not save full article.');
    } finally {
      if (mountedRef.current) {
        setSavingArticleIds((cur) => {
          const next = new Set(cur);
          next.delete(card.id);
          return next;
        });
      }
    }
  };

  const writableSpaces = useMemo(() => vaults.filter((v) => canWriteIn(v, locked)), [vaults, locked]);

  const handlePromoteCard = async (card: NoteCard | TodoCard, dest: Vault) => {
    setPromoteCardId(null);
    if (viewOnly || !may(card).manage || card.archived || card.template || card.vaultId === dest.id || !canWriteIn(dest, locked)) return;
    try {
      const action = repo.action();
      await repo.moveToVault(card.id, dest.id);
      void handleSignal(card, 'save_photo');
      const hasExternalImages = safeFeedImageUrls(card).length > 0;
      if (hasExternalImages) {
        said(`Saved to ${dest.name} · archiving preview photos…`, action);
        void archiveFeedImagesToDrive(card, { photos, repo }, { targetVaultId: dest.id, auto: true })
          .then((res) => {
            if (!mountedRef.current) return;
            if (res.saved > 0) {
              toast(`Archived ${res.saved} ${res.saved === 1 ? 'photo' : 'photos'} into ${dest.name}`);
            } else if (res.fatalMsg) {
              toast(`Saved to ${dest.name}, but photo archive paused: ${res.fatalMsg}`);
            } else if (res.failed > 0) {
              toast(`Saved to ${dest.name}, but preview photos could not be archived`);
            }
          })
          .catch(() => {
            if (mountedRef.current) toast(`Saved to ${dest.name}, but preview photos could not be archived.`);
          });
      } else {
        said(`Saved to ${dest.name}`, action);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not move post to that space.');
    }
  };

  // Unread feed tracking & Mark all / older as read (aligned with `vaultSeen.ts` Calm Mode & shared-space rules).
  const feedVaultWatermarks = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of cards) {
      if (!c.feed) continue;
      const cur = map.get(c.vaultId) ?? 0;
      if (c.createdAt > cur) map.set(c.vaultId, c.createdAt);
    }
    if (vaultId && !map.has(vaultId)) map.set(vaultId, 0);
    return map;
  }, [cards, vaultId]);

  const unreadFeedCount = useMemo(() => {
    let count = 0;
    const countedVaults = new Set<string>();
    for (const c of cards) {
      if (!c.feed) continue;
      const v = vaultById.get(c.vaultId);
      if (v?.chat?.feed?.calmMode) continue;
      const seenAt = seen[c.vaultId]?.at ?? 0;
      const isShared = (v?.members ?? 1) > 1;
      if ((isShared || seenAt > 0) && c.createdAt > seenAt) {
        count++;
        countedVaults.add(c.vaultId);
      }
    }
    for (const vId of feedVaultWatermarks.keys()) {
      if (seen[vId]?.unread && !countedVaults.has(vId)) count++;
    }
    return count;
  }, [cards, vaultById, seen, feedVaultWatermarks]);

  const handleMarkRead = (olderThanMs: number | null, doneToast: string) => {
    markReadPopover.close();
    const nowMs = Date.now();
    const cutoff = olderThanMs === null ? null : nowMs - olderThanMs;
    let markedVaults = 0;
    for (const [vId, latestAt] of feedVaultWatermarks) {
      const v = vaultById.get(vId);
      const isShared = (v?.members ?? 1) > 1;
      const prevSeen = seen[vId]?.at ?? 0;
      if (cutoff !== null) {
        // Never turn a never-visited personal space from 0 unread -> N unread, and never wipe a manual unread flag on partial cutoffs.
        if (!isShared && prevSeen === 0) continue;
        if (seen[vId]?.unread) continue;
        if (cutoff <= prevSeen) continue;
      }
      const targetAt = cutoff === null ? latestAt || nowMs : cutoff;
      if (cutoff === null && targetAt <= prevSeen && !seen[vId]?.unread) continue;
      markVaultSeen(accountId, vId, targetAt);
      if (isShared) {
        void reportVaultRead(vId, targetAt).catch(() => undefined);
      }
      markedVaults++;
    }
    toast(markedVaults === 0 ? 'Already caught up' : doneToast);
  };

  const handleAsk = async (e: FormEvent) => {
    e.preventDefault();
    const q = askQuestion.trim();
    if (q.length < 2 || askLoading) return;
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

  const needsClusters = mode !== 'stream' && mode !== 'briefing';
  const highSignalOnly = mode === 'high-signal';
  const exploreMode = mode === 'explore';
  const clusters = useMemo(() => {
    if (!needsClusters) return [] as FeedStoryCluster[];
    const ranked = groupAndRankFeedCards(newsroomSourceCards, enrichments, profile, votes, nowTick, {
      filterLabel: selectedLabel || undefined,
      highSignalOnly,
      exploreMode,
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
  }, [needsClusters, newsroomSourceCards, enrichments, profile, votes, nowTick, selectedLabel, highSignalOnly, exploreMode, pttSortHot]);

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

  const triageItems = useMemo<RankedFeedItem[]>(() => {
    if (mode === 'stream' || mode === 'briefing') return [];
    if (mode === 'visual') return visualItems;
    return clusters.map((c) => c.primary);
  }, [mode, visualItems, clusters]);

  const canRemindCard = (card: NoteCard | TodoCard) =>
    !viewOnly && !card.archived && !card.template && !(card.type === 'note' && card.service);

  // Fast triage keyboard shortcuts in Newsroom card modes (capture phase so `?` wins over global shortcuts).
  const triageRef = useRef({
    triageItems,
    focusedCardId,
    promoteCardId,
    shortcutsOpen,
    canRemindCard,
    handleOpenCard,
    handlePinCard,
    handleToggleArticle,
    handleSignal,
  });
  triageRef.current = {
    triageItems,
    focusedCardId,
    promoteCardId,
    shortcutsOpen,
    canRemindCard,
    handleOpenCard,
    handlePinCard,
    handleToggleArticle,
    handleSignal,
  };

  useEffect(() => {
    if (mode === 'stream' || mode === 'briefing') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(document.activeElement)) return;
      if (document.querySelector('.dialog-backdrop, [role="menu"], [role="listbox"]')) return;
      const {
        triageItems: list,
        focusedCardId: curId,
        promoteCardId: openPromote,
        shortcutsOpen: openShortcuts,
        canRemindCard: allowRemind,
        handleOpenCard: openCard,
        handlePinCard: pinCard,
        handleToggleArticle: toggleArticle,
        handleSignal: signalCard,
      } = triageRef.current;

      if (e.key === '?') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape' && (openPromote || openShortcuts)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPromoteCardId(null);
        setShortcutsOpen(false);
        return;
      }
      if (!list.length) return;

      const curIdx = curId ? list.findIndex((it) => it.card.id === curId) : -1;
      const moveFocus = (nextIdx: number) => {
        const clamped = Math.max(0, Math.min(list.length - 1, nextIdx));
        const targetId = list[clamped].card.id;
        setFocusedCardId(targetId);
        requestAnimationFrame(() => {
          const el = document.querySelector<HTMLElement>(`[data-newsroom-card="${CSS.escape(targetId)}"]`);
          el?.focus({ preventScroll: true });
          el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
      };

      if (e.key === 'j') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveFocus(curIdx < 0 ? 0 : curIdx + 1);
        return;
      }
      if (e.key === 'k') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveFocus(curIdx < 0 ? 0 : curIdx - 1);
        return;
      }

      const activeItem = curIdx >= 0 ? list[curIdx] : null;
      if (!activeItem) return;
      const { card, vote } = activeItem;

      if (e.key === 'Enter') {
        if (e.shiftKey) return;
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && activeEl.matches(INTERACTIVE_ENTER_SELECTOR)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        openCard(card);
      } else if (e.key === 'v' || e.key === 'o') {
        const safeUrl = safeHttpUrl(card.feed?.url);
        if (safeUrl) {
          e.preventDefault();
          e.stopImmediatePropagation();
          void signalCard(card, 'open');
          window.open(safeUrl, '_blank', 'noopener,noreferrer');
        }
      } else if (e.key === 's') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void pinCard(card);
      } else if (e.key === 'f') {
        if (safeHttpUrl(card.feed?.url)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          void toggleArticle(card);
        }
      } else if (e.key === 'r') {
        if (allowRemind(card)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setRemindCard(card);
        }
      } else if (e.key === 'l') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void signalCard(card, vote === 1 ? 'vote_clear' : 'vote_up');
      } else if (e.key === 'd') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void signalCard(card, vote === -1 ? 'vote_clear' : 'vote_down');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [mode]);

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

  const getCardReadTime = (cardId: string) =>
    formatReadingTime(Math.max(cardReadMinutes.get(cardId) ?? 0, clippedReadMinutes.get(cardId) ?? 0));

  const renderCardExtras = (card: NoteCard | TodoCard, showPttSeries = false) => {
    const clipped = clippedArticles.get(card.id);
    const clipReadTime = clipped ? formatReadingTime(clippedReadMinutes.get(card.id) ?? 0) : '';
    return (
      <>
        {clipped && openReaders.has(card.id) && (
          <FeedArticleReader
            article={clipped}
            readTime={clipReadTime}
            canSave={!viewOnly && may(card).edit}
            saving={savingArticleIds.has(card.id)}
            saved={savedArticleUpdatedAt.get(card.id) === card.updatedAt}
            onSaveToNote={() => void handleSaveArticleToNote(card, clipped)}
            onClose={() => toggleSet(setOpenReaders, card.id)}
          />
        )}
        {showPttSeries && isPttArticleCard(card) && <PttSeriesNav card={card} compact />}
        {isPttArticleCard(card) && expandedPttComments.has(card.id) && (
          <PttComments card={card} compact aiAvailable={aiAvailable} onUsage={setUsage} />
        )}
      </>
    );
  };

  const renderCardActions = (item: RankedFeedItem) => {
    const { card, vote } = item;
    const safeUrl = safeHttpUrl(card.feed?.url);
    const pinned = !!(card.pinnedAt && card.pinnedAt > 0);
    const canPin = !viewOnly && may(card).pin && !card.archived && !card.template;
    const canRemind = canRemindCard(card);
    const canPromote = !viewOnly && may(card).manage && !card.archived && !card.template;
    const hasPromoteTarget = canPromote && writableSpaces.some((v) => v.id !== card.vaultId);
    const readerOpen = openReaders.has(card.id);
    const clipping = clippingIds.has(card.id);
    const promoteOpen = promoteCardId === card.id;
    const promoteTargets = promoteOpen && hasPromoteTarget ? writableSpaces.filter((v) => v.id !== card.vaultId) : [];
    return (
      <>
        <div className="newsroom-card__actions">
          <button
            type="button"
            className={`newsroom-act${vote === 1 ? ' is-on' : ''}`}
            aria-pressed={vote === 1}
            title="More like this (l)"
            onClick={() => void handleSignal(card, vote === 1 ? 'vote_clear' : 'vote_up')}
          >
            👍 More
          </button>
          <button
            type="button"
            className={`newsroom-act${vote === -1 ? ' is-on is-neg' : ''}`}
            aria-pressed={vote === -1}
            title="Less like this (d)"
            onClick={() => void handleSignal(card, vote === -1 ? 'vote_clear' : 'vote_down')}
          >
            👎 Less
          </button>
          {canPin && (
            <button
              type="button"
              className={`newsroom-act${pinned ? ' is-on' : ''}`}
              aria-pressed={pinned}
              title="Pin & archive photos to Drive (s)"
              onClick={() => void handlePinCard(card)}
            >
              {pinned ? 'Pinned' : 'Pin'}
            </button>
          )}
          {safeUrl && (
            <button
              type="button"
              className={`newsroom-act${readerOpen ? ' is-on' : ''}`}
              aria-expanded={readerOpen}
              disabled={clipping}
              title="Load readable full article inline (f)"
              onClick={() => void handleToggleArticle(card)}
            >
              {clipping ? 'Loading…' : readerOpen ? 'Hide article' : 'Read article'}
            </button>
          )}
          {canRemind && (
            <button
              type="button"
              className="newsroom-act"
              title="Set a reminder for later (r)"
              onClick={() => setRemindCard(card)}
            >
              Remind
            </button>
          )}
          {hasPromoteTarget && (
            <button
              type="button"
              className={`newsroom-act${promoteOpen ? ' is-on' : ''}`}
              aria-expanded={promoteOpen}
              title="Move post to a permanent space & archive photos"
              onClick={() => setPromoteCardId(promoteOpen ? null : card.id)}
            >
              Save to space…
            </button>
          )}
          {isPttArticleCard(card) && (
            <button
              type="button"
              className={`newsroom-act${expandedPttComments.has(card.id) ? ' is-on' : ''}`}
              aria-expanded={expandedPttComments.has(card.id)}
              onClick={() => toggleSet(setExpandedPttComments, card.id)}
            >
              {expandedPttComments.has(card.id)
                ? '收起推文'
                : typeof card.feed?.pttCommentCount === 'number' && card.feed.pttCommentCount > 0
                  ? `💬 推文 (${card.feed.pttCommentCount})`
                  : '💬 推文'}
            </button>
          )}
          <button type="button" className="newsroom-act" title="Open note (Enter)" onClick={() => handleOpenCard(card)}>
            Open note
          </button>
          {safeUrl && (
            <a
              className="newsroom-act"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open original link (v)"
              onClick={() => void handleSignal(card, 'open')}
            >
              Original ↗
            </a>
          )}
        </div>
        {promoteOpen && promoteTargets.length > 0 && (
          <div className="newsroom-promote" role="group" aria-label="Save post to space">
            <span className="prose-note">Move to:</span>
            {promoteTargets.map((dest) => (
              <button
                key={dest.id}
                type="button"
                className="newsroom-promote__btn"
                onClick={() => void handlePromoteCard(card, dest)}
              >
                {dest.name}
              </button>
            ))}
            <button type="button" className="newsroom-act" onClick={() => setPromoteCardId(null)}>
              Cancel
            </button>
          </div>
        )}
      </>
    );
  };

  const renderItemBody = (item: RankedFeedItem, isRelated = false, onHideMuted?: () => void) => {
    const { card, ai } = item;
    const platform = card.feed && isFeedPlatform(card.feed.platform) ? card.feed.platform : 'web';
    const fullBodyText = plainTextByCard.get(card.id) ?? '';
    const excerpt = fullBodyText.slice(0, isRelated ? 180 : 320);
    const readTime = getCardReadTime(card.id);
    const author = card.feed?.author || card.feed?.source || '';
    const whyOpen = expandedWhy.has(card.id);

    return (
      <div className={isRelated ? 'newsroom-related__item' : 'newsroom-card__inner'}>
        <div className="newsroom-card__meta">
          <span className={`bubble__feed-badge bubble__feed-badge--${platform}`}>{feedPlatformLabel(platform)}</span>
          {platform === 'ptt' && card.feed?.pttBoard && <span className="ptt-board-pill">{card.feed.pttBoard}</span>}
          {platform === 'ptt' && <PttPushBadge label={card.feed?.pttPushLabel} score={card.feed?.pttPushScore} />}
          {author && <span className="newsroom-card__author">{author}</span>}
          <span className="newsroom-card__age">{formatAge(card.createdAt, nowTick)}</span>
          {readTime && <span className="newsroom-readtime-pill">{readTime}</span>}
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
          <p className="newsroom-card__excerpt">{excerpt}</p>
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
          </div>
        )}

        {renderCardActions(item)}
        {renderCardExtras(card, true)}
      </div>
    );
  };

  const showLabelStrip = trends.length > 0 || !!selectedLabel;
  const visibleUnenrichedCount = visibleUnenrichedIds.length;
  const hasPttFilter = !!selectedPttTag || pttMinPushFilter > 0;
  const showMutedStubs = mode === 'for-you' && !selectedLabel && !hasPttFilter && mutedCards.length > 0;
  const unenrichedBanner =
    visibleUnenrichedCount > 0 && aiAvailable ? (
      <div className="newsroom-banner">
        <span>
          {visibleUnenrichedCount} {visibleUnenrichedCount === 1 ? 'post hasn’t' : 'posts haven’t'} been AI-labeled or grouped yet.
        </span>
        <button type="button" className="btn btn--primary" disabled={enriching} onClick={() => void handleEnrich()}>
          {enriching ? 'Digesting…' : `Digest next ${Math.min(10, visibleUnenrichedCount)} with Gemma 4`}
        </button>
      </div>
    ) : null;

  return (
    <div className="newsroom">
      <div className="newsroom-bar">
        <div className="newsroom-modes" role="tablist" aria-label="Feed view mode">
          {(
            [
              ['for-you', 'For You'],
              ['briefing', 'Briefing & Trends'],
              ['high-signal', 'High Signal'],
              ['visual', 'Visual Wall'],
              ['explore', 'Explore'],
              ['stream', 'Chronological'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              id={`newsroom-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={mode === id}
              aria-controls="newsroom-panel"
              className={`newsroom-mode${mode === id ? ' is-active' : ''}`}
              onClick={() => onModeChange(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="newsroom-bar__right">
          {aiAvailable && profile.autoDigest && (
            <span className="newsroom-auto-pill" title="New feed posts are automatically labeled and grouped in the background">
              Auto-digest on
            </span>
          )}
          {aiAvailable && (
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
          <button
            type="button"
            className={`btn btn--quiet${tasteOpen ? ' is-active' : ''}`}
            aria-expanded={tasteOpen}
            onClick={() => setTasteOpen((v) => !v)}
          >
            Tune Algo
          </button>
          {feedVaultWatermarks.size > 0 && (
            <div className="newsroom-markread-wrap" ref={markReadPopover.root}>
              <button
                type="button"
                className={`btn btn--quiet${markReadPopover.open ? ' is-active' : ''}`}
                aria-expanded={Boolean(markReadPopover.open)}
                aria-haspopup="menu"
                onClick={markReadPopover.toggle}
              >
                {unreadFeedCount > 0 ? `Mark read (${unreadFeedCount})` : 'Mark read'}
              </button>
              {markReadPopover.open && (
                <div
                  className="newsroom-markread-menu"
                  style={markReadPopover.fixedStyle(240, true)}
                  role="menu"
                  aria-label="Mark feed posts as read"
                >
                  {MARK_READ_OPTIONS.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      role="menuitem"
                      onClick={() => handleMarkRead(opt.olderThanMs, opt.toast)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {mode !== 'stream' && mode !== 'briefing' && (
            <button
              type="button"
              className={`btn btn--quiet newsroom-keys-btn${shortcutsOpen ? ' is-active' : ''}`}
              aria-expanded={shortcutsOpen}
              title="Keyboard triage shortcuts (?)"
              onClick={() => setShortcutsOpen((v) => !v)}
            >
              ?
            </button>
          )}
        </div>
      </div>

      {shortcutsOpen && mode !== 'stream' && mode !== 'briefing' && (
        <div className="newsroom-shortcuts-bar" role="region" aria-label="Keyboard triage shortcuts">
          <span><kbd>j</kbd>/<kbd>k</kbd> Next/Prev</span>
          <span><kbd>f</kbd> Full article</span>
          <span><kbd>s</kbd> Pin &amp; archive</span>
          <span><kbd>r</kbd> Remind</span>
          <span><kbd>l</kbd>/<kbd>d</kbd> More/Less</span>
          <span><kbd>v</kbd>/<kbd>o</kbd> Original</span>
          <span><kbd>Enter</kbd> Open note</span>
        </div>
      )}

      {tasteOpen && (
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
              <button type="submit" className="btn btn--primary" disabled={loading || savingTaste || savingCheckIn}>
                {savingTaste ? 'Saving…' : 'Save algorithm preferences'}
              </button>
              <button
                type="button"
                className="btn btn--quiet"
                disabled={loading || savingTaste || savingCheckIn}
                onClick={() => void handleResetLearned()}
              >
                Reset learned signals
              </button>
            </div>
          </form>

          <WeightChipGroup
            title="Content kinds (click to cycle Boost / Normal / Less)"
            items={kindItems}
            explicit={profile.kindWeights}
            learned={profile.learnedKinds}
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
          {loadError && <p className="field-error">{loadError}</p>}

          {showLabelStrip && (
            <div className="newsroom-labels-strip" role="group" aria-label="Filter by AI topic label">
              <button
                type="button"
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
                  <button
                    type="button"
                    className="btn btn--quiet"
                    disabled={briefingLoading || !aiAvailable || !hasCards}
                    onClick={() => void loadBriefing({ force: true })}
                  >
                    {briefingLoading ? 'Summarizing…' : 'Refresh summary'}
                  </button>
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
                            <PttComments card={card} compact aiAvailable={aiAvailable} onUsage={setUsage} />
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
                    AI trend briefings require Cloudflare Workers AI, which isn’t configured on this server. You can still browse and rank posts in For You or Chronological view.
                  </p>
                ) : briefingLoading ? (
                  <p className="prose-note">Synthesizing your personalized briefing with Gemma 4…</p>
                ) : briefingError ? (
                  <p className="field-error">{briefingError}</p>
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
                ) : (
                  <p className="prose-note">No posts to summarize in this window yet.</p>
                )}
              </section>

              <section className="newsroom-ask" aria-label="Ask My Feed">
                {!aiAvailable ? (
                  <p className="prose-note">Ask My Feed Q&A becomes available once Cloudflare Workers AI is configured.</p>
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
                    {askError && <p className="field-error">{askError}</p>}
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
                    const fullBodyText = plainTextByCard.get(card.id) ?? '';
                    const readTime = getCardReadTime(card.id);
                    const caption = ai?.summary || card.title || fullBodyText.slice(0, 140);
                    return (
                      <article
                        key={card.id}
                        tabIndex={-1}
                        data-newsroom-card={card.id}
                        className={`newsroom-visual-card${focusedCardId === card.id ? ' is-focused' : ''}`}
                        onClick={() => setFocusedCardId(card.id)}
                      >
                        <div className="newsroom-visual-card__media">
                          <FeedMedia card={card} />
                          <AttachedPhotos card={card} includePureMedia />
                        </div>
                        <div className="newsroom-visual-card__body">
                          <div className="newsroom-card__meta">
                            <span className={`bubble__feed-badge bubble__feed-badge--${platform}`}>{feedPlatformLabel(platform)}</span>
                            {platform === 'ptt' && card.feed?.pttBoard && <span className="ptt-board-pill">{card.feed.pttBoard}</span>}
                            {platform === 'ptt' && <PttPushBadge label={card.feed?.pttPushLabel} score={card.feed?.pttPushScore} />}
                            {author && <span className="newsroom-card__author">{author}</span>}
                            <span className="newsroom-card__age">{formatAge(card.createdAt, nowTick)}</span>
                            {readTime && <span className="newsroom-readtime-pill">{readTime}</span>}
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
                          {renderCardExtras(card)}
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

              {mode === 'for-you' && checkInSuggestions.length > 0 && (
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
                        disabled={savingCheckIn}
                        onClick={() => void handleApplyCheckIn(checkInSuggestions, true)}
                      >
                        Apply all
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet"
                        disabled={savingCheckIn}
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
                        disabled={savingCheckIn}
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
                            ? 'No feed posts yet. Open any space’s Settings → Feed sources to subscribe to RSS / RSSHub feeds or connect the browser extension.'
                            : mode === 'high-signal'
                              ? 'No high-signal (4–5/5) posts yet. Click AI Digest to score incoming posts, or switch to For You.'
                              : mode === 'explore'
                                ? 'No fresh exploratory stories match right now. Digest more posts or switch back to For You.'
                                : selectedLabel
                                  ? `No posts labeled #${selectedLabel} match your current filters.`
                                  : 'No feed posts match your current filters.'}
                  </p>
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
                <>
                  {clusters.map((cluster: FeedStoryCluster) => {
                    const isOpen = expandedClusters.has(cluster.id);
                    const headlineSuffix = cluster.headline ? ` on “${cluster.headline.slice(0, 60)}”` : '';
                    return (
                      <article
                        key={cluster.id}
                        tabIndex={-1}
                        data-newsroom-card={cluster.primary.card.id}
                        className={`newsroom-card${cluster.exploratory ? ' newsroom-card--explore' : ''}${focusedCardId === cluster.primary.card.id ? ' is-focused' : ''}`}
                        onClick={() => setFocusedCardId(cluster.primary.card.id)}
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
                </>
              )}
            </div>
          )}
        </div>
      )}

      {remindCard && (
        <ReminderDialog
          title="Remind me about this post"
          subtitle={displayTitle(remindCard) || undefined}
          onClose={() => setRemindCard(null)}
          mode="remind"
          canRemindEveryone={vaultAllowsRemindEveryone(vaultById.get(remindCard.vaultId))}
          onPick={async ({ at: remindAt, scope }) => {
            const target = remindCard;
            const remVault = vaultById.get(target.vaultId);
            await setEntryReminder({
              cardId: target.id,
              vaultId: target.vaultId,
              remindAt,
              scope,
              title: remVault?.encryption ? '' : displayTitle(target),
            });
            void handleSignal(target, 'remind');
            if (!mountedRef.current) return;
            toast(
              scope === 'everyone'
                ? `Reminder set for everyone · ${formatReminderTime(remindAt)}`
                : `Reminder set · ${formatReminderTime(remindAt)}`,
            );
            setRemindCard(null);
          }}
        />
      )}
    </div>
  );
}
