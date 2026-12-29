import { photoIds, plainText } from './content';
import { extractShortMediaLinksFromDocs, isShortMediaHostedUrl } from './shortMediaLink';
import {
  buildSourceVelocityBaselines,
  computeAdaptiveReadingPace,
  decayedSourceStat,
  DEFAULT_FEED_READING_BUDGET,
  extractFeedKeywords,
  feedSourceKey,
  formatFeedSourceKeyLabel,
  normalizeSourceKey,
  scoreKeywordAffinity,
  scoreSemanticAffinity,
  scoreSourceBandit,
  scoreVelocityBoost,
  updateLearnedKeywords,
  updateSourceBandit,
  type FeedReadingBudget,
  type FeedSourceStat,
} from './feedAdaptive';
import { parseDcardRssHubForum } from './dcardParser';
import { isGenericAnonymousAuthor } from './feedDisplay';
import { isFeedPlatform, safeHttpHref } from './feedParser';
import { feedPassPenalty, type FeedPass } from './feedPasses';
import { decodeEmbedding } from './photoVision';
import { normalizePttSeriesKey, parsePttBoardUrl } from './pttParser';
import { canonicalFeedLang, FEED_SUMMARY_LANG_AUTO } from './translatePieces';
import type { CardFeedSource, FeedPlatform, NoteCard, TodoCard } from './types';

export { canonicalFeedLang, FEED_SUMMARY_LANG_AUTO };

export const FEED_CONTENT_KINDS = [
  'news',
  'deep-dive',
  'opinion',
  'launch',
  'visual',
  'personal',
  'promo',
] as const;

export type FeedContentKind = (typeof FEED_CONTENT_KINDS)[number];

export const FEED_KIND_LABELS: Record<FeedContentKind, string> = {
  news: 'News',
  'deep-dive': 'Deep dive',
  opinion: 'Opinion',
  launch: 'Launch',
  visual: 'Visual',
  personal: 'Personal',
  promo: 'Promo',
};

export function isFeedContentKind(v: unknown): v is FeedContentKind {
  return typeof v === 'string' && (FEED_CONTENT_KINDS as readonly string[]).includes(v);
}

export interface FeedCardAi {
  cardId: string;
  vaultId: string;
  lang: string;
  labels: string[];
  /** Crisp 1-line TL;DR shown collapsed in the feed list. */
  summary: string;
  /** Richer multi-point / multi-sentence summary revealed when expanding the 1-line summary or inside the post. */
  detailSummary?: string;
  clusterKey: string;
  clusterTitle: string;
  kind: FeedContentKind;
  quality: number;
  entities: string[];
  updatedAt: number;
}

export interface FeedTasteProfile {
  /** Preferred language for AI labels & summaries (BCP-47 like `en`, `zh-Hant`, or `''` to follow browser). */
  lang: string;
  /** Plain-English interest steering prompt (e.g. "More deep engineering & photography; less crypto hype"). */
  interestPrompt: string;
  /** Explicit user overrides in [-3, +3] keyed by canonical lowercase label / normalized author / content kind / source key. */
  labelWeights: Record<string, number>;
  authorWeights: Record<string, number>;
  kindWeights: Record<string, number>;
  sourceWeights?: Record<string, number>;
  /** Implicit learned weights in [-2, +2] updated from pins, saves, opens, dwell, summary expands, skips, and 👍/👎 feedback. */
  learnedLabels: Record<string, number>;
  learnedAuthors: Record<string, number>;
  learnedKinds: Record<string, number>;
  /** Learned bilingual title/entity keywords in [-2, +2]. */
  learnedKeywords?: Record<string, number>;
  /** Per-source/board Beta-Bernoulli bandit stats (`ptt:soft_job`, `reddit:rust`, etc.). */
  sourceStats?: Record<string, FeedSourceStat>;
  /** L2-normalized Int8 BGE-M3 positive taste centroid (base64, ~1.36 KB). */
  posVec?: string;
  /** L2-normalized Int8 BGE-M3 negative taste centroid (base64, ~1.36 KB). */
  negVec?: string;
  /** Rolling 7-day EMA of daily feed posts read, adapting feed depth & exploration. */
  readingBudget?: FeedReadingBudget;
  /** Share of exploratory / under-read clusters mixed into For You (`0`..`0.5`, default `0.15`). */
  serendipity: number;
  /** Opt-in hands-free background Gemma 4 enrichment when new feed posts arrive. */
  autoDigest: boolean;
  /** Optional list of normalized board/source keys (`ptt:stock`, `dcard:tech_job`) for auto-digest; empty = all boards. */
  autoDigestSources?: string[];
  /** Opt-in automatic AI post summary when clicking inside a feed post (reuses shared cache at 0 quota). */
  autoSummarizePosts?: boolean;
  /** Optional list of normalized board/source keys for auto-summarizing posts on open; empty = all boards. */
  autoSummarizePostSources?: string[];
  /** Opt-in automatic comment summary when opening a PTT/Dcard post with enough comments. */
  autoSummarizeComments?: boolean;
  /** Optional list of normalized board/source keys for auto-summarizing comments; empty = all boards. */
  autoSummarizeSources?: string[];
  /** Local hour (0-23) to auto-generate daily 24h Morning Briefing, or `null` when disabled. */
  morningBriefingHour: number | null;
  /** Signed UTC offset in minutes (e.g. `+480` for UTC+8, `-420` for UTC-7), used as SQL pre-filter & fallback. */
  tzOffsetMinutes: number;
  /** Optional IANA time zone (e.g. `Asia/Taipei`, `America/Los_Angeles`) for DST-safe Morning Briefing scheduling. */
  timeZone: string;
  /** Whether to send a Web Push notification when the scheduled Morning Briefing is ready. */
  morningBriefingPush: boolean;
  /** Local YYYY-MM-DD of the most recently generated scheduled Morning Briefing. */
  lastMorningBriefingDay: string;
  /** Epoch ms when the user last dismissed/completed a Taste Check-In (7-day cooldown). */
  checkinDismissedAt: number;
  updatedAt: number;
}

export interface FeedTasteSuggestion {
  bucket: 'labelWeights' | 'authorWeights' | 'kindWeights' | 'sourceWeights';
  key: string;
  display: string;
  learned: number;
  suggestedWeight: 2 | -2;
  reason: string;
}

export type FeedFeedbackSignal =
  | 'vote_up'
  | 'vote_down'
  | 'vote_clear'
  | 'save'
  | 'unsave'
  | 'open'
  | 'dwell'
  | 'expand_summary'
  | 'skip'
  | 'pin'
  | 'save_photo'
  | 'todo'
  | 'remind'
  | 'dismiss';

export type FeedBriefingWindow = '24h' | '7d' | '30d';

export interface FeedBriefingHighlight {
  title: string;
  summary: string;
  cardIds: string[];
  labels: string[];
}

export interface FeedBriefing {
  scopeKey: string;
  windowKey: FeedBriefingWindow;
  label: string;
  lang: string;
  headline: string;
  summary: string;
  highlights: FeedBriefingHighlight[];
  contrarian: string;
  cardCount: number;
  generatedAt: number;
  cached?: boolean;
}

export interface FeedRankReason {
  text: string;
  delta: number;
}

export interface RankedFeedItem {
  card: NoteCard | TodoCard;
  ai?: FeedCardAi;
  score: number;
  reasons: FeedRankReason[];
  vote: -1 | 0 | 1;
}

export interface FeedStoryCluster {
  id: string;
  clusterKey: string;
  headline: string;
  primary: RankedFeedItem;
  related: RankedFeedItem[];
  labels: string[];
  platforms: FeedPlatform[];
  score: number;
  latestAt: number;
  exploratory?: boolean;
}

export interface FeedLabelTrend {
  label: string;
  key: string;
  recentCount: number;
  priorCount: number;
  totalCount: number;
  deltaPct: number | null;
  status: 'new' | 'spiking' | 'rising' | 'steady' | 'cooling';
  topCardIds: string[];
}

export const DEFAULT_FEED_TASTE_PROFILE: FeedTasteProfile = {
  lang: '',
  interestPrompt: '',
  labelWeights: {},
  authorWeights: {},
  kindWeights: {},
  sourceWeights: {},
  learnedLabels: {},
  learnedAuthors: {},
  learnedKinds: {},
  learnedKeywords: {},
  sourceStats: {},
  posVec: '',
  negVec: '',
  readingBudget: { ...DEFAULT_FEED_READING_BUDGET },
  serendipity: 0.15,
  autoDigest: false,
  autoDigestSources: [],
  autoSummarizePosts: false,
  autoSummarizePostSources: [],
  autoSummarizeComments: false,
  autoSummarizeSources: [],
  morningBriefingHour: null,
  tzOffsetMinutes: 0,
  timeZone: '',
  morningBriefingPush: false,
  lastMorningBriefingDay: '',
  checkinDismissedAt: 0,
  updatedAt: 0,
};

export const TASTE_CHECKIN_COOLDOWN_MS = 7 * 86_400_000;
const TASTE_CHECKIN_THRESHOLD = 0.75;
/** Minimum comments on a post before auto-summarizing on open (avoids wasting AI on 1-2 comment threads). */
export const AUTO_SUMMARIZE_MIN_COMMENTS = 5;
/** Minimum plain-text characters on a post before auto-summarizing on open (avoids wasting AI on 1-line posts; manual click still works). */
export const AUTO_SUMMARIZE_POST_MIN_CHARS = 120;

/** How many boards can be chosen by name. The server keeps no more. */
export const MAX_CHOSEN_SOURCES = 40;

/** Sanitizes and deduplicates a list of normalized feed source/board keys (e.g. `ptt:stock`, `dcard:tech_job`). */
export function sanitizeSourceKeyList(raw: unknown, max = MAX_CHOSEN_SOURCES): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = normalizeSourceKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= max) break;
  }
  return out;
}

/** Returns true when `feed` matches the user's selected board/source list (`[]` = all boards/sources). */
export function matchesAutoSourceFilter(
  feed: CardFeedSource | undefined | null,
  selectedSources?: readonly string[] | null,
): boolean {
  if (!selectedSources || selectedSources.length === 0) return true;
  const key = feedSourceKey(feed);
  if (!key) return false;
  if (selectedSources.includes(key)) return true;
  // Bare platform keys (e.g. `ptt`, `dcard` from push bridges) match any board on that platform, mirroring SQL filtering.
  const sep = key.indexOf(':');
  return sep > 0 && selectedSources.includes(key.slice(0, sep));
}

/** Returns true when a post should automatically summarize itself on open according to user preferences. */
export function shouldAutoSummarizePost(
  profile: Pick<FeedTasteProfile, 'autoSummarizePosts' | 'autoSummarizePostSources'> | undefined | null,
  feed: CardFeedSource | undefined | null,
  textLength: number,
): boolean {
  if (!profile?.autoSummarizePosts) return false;
  if (!Number.isFinite(textLength) || textLength < AUTO_SUMMARIZE_POST_MIN_CHARS) return false;
  return matchesAutoSourceFilter(feed, profile.autoSummarizePostSources);
}

/** Returns true when a post should automatically summarize comments on open according to user preferences. */
export function shouldAutoSummarizeComments(
  profile: Pick<FeedTasteProfile, 'autoSummarizeComments' | 'autoSummarizeSources'> | undefined | null,
  feed: CardFeedSource | undefined | null,
  commentCount: number,
): boolean {
  if (!profile?.autoSummarizeComments) return false;
  if (!Number.isFinite(commentCount) || commentCount < AUTO_SUMMARIZE_MIN_COMMENTS) return false;
  return matchesAutoSourceFilter(feed, profile.autoSummarizeSources);
}

/** Returns true when a specific normalized board/source key is covered by an `(enabled, selectedSources)` automation pair. */
export function isSourceAutoSummarizeEnabled(
  enabled: boolean | undefined,
  selectedSources: readonly string[] | undefined | null,
  sourceKey: string,
): boolean {
  if (!enabled) return false;
  const norm = normalizeSourceKey(sourceKey);
  if (!norm) return false;
  if (!selectedSources || selectedSources.length === 0) return true;
  if (selectedSources.includes(norm)) return true;
  const sep = norm.indexOf(':');
  return sep > 0 && selectedSources.includes(norm.slice(0, sep));
}

/**
 * Pure toggle helper for turning a single board/source ON or OFF in an `(enabled, selectedSources)` pair
 * (where `enabled && selectedSources.length === 0` means "All boards").
 */
export function togglePerBoardAutoSummarize(
  enabled: boolean | undefined,
  selectedSources: readonly string[] | undefined | null,
  allKnownKeys: readonly string[],
  rawBoardKey: string,
  nextOn: boolean,
): { enabled: boolean; sources: string[] } {
  const boardKey = normalizeSourceKey(rawBoardKey);
  const currentSources = sanitizeSourceKeyList(selectedSources);
  if (!boardKey) return { enabled: Boolean(enabled), sources: currentSources };

  if (nextOn) {
    if (!enabled) {
      return { enabled: true, sources: [boardKey] };
    }
    // Already enabled for all boards (`[]`) — stays enabled for all boards.
    if (currentSources.length === 0) {
      return { enabled: true, sources: [] };
    }
    return { enabled: true, sources: sanitizeSourceKeyList([...currentSources, boardKey]) };
  }

  // Turning OFF:
  if (!enabled) return { enabled: false, sources: [] };
  const sep = boardKey.indexOf(':');
  const barePlatform = sep > 0 ? boardKey.slice(0, sep) : '';
  // Preserve up to 200 known keys before removing `boardKey` / bare platform wildcards so active boards aren't clipped at 40.
  const known = sanitizeSourceKeyList(allKnownKeys, 200);
  if (currentSources.length === 0) {
    // Expand "All boards" into the remaining known boards excluding `boardKey` and any bare platform wildcard covering it.
    const remaining = sanitizeSourceKeyList(
      known.filter((k) => k !== boardKey && (!barePlatform || k !== barePlatform)),
    );
    if (remaining.length === 0) return { enabled: false, sources: [] };
    return { enabled: true, sources: remaining };
  }
  const expanded: string[] = [];
  for (const key of currentSources) {
    if (key === boardKey) continue;
    if (barePlatform && key === barePlatform) {
      // Replace a bare platform wildcard (e.g. `ptt`) with its known sibling boards except `boardKey`.
      const prefix = `${barePlatform}:`;
      for (const sibling of known) {
        if (sibling.startsWith(prefix) && sibling !== boardKey) expanded.push(sibling);
      }
      continue;
    }
    expanded.push(key);
  }
  const remaining = sanitizeSourceKeyList(expanded);
  if (remaining.length === 0) return { enabled: false, sources: [] };
  return { enabled: true, sources: remaining };
}

/**
 * Turns a batch of board/source keys (e.g. all boards in one Space) ON or OFF without clobbering
 * boards in other Spaces, reusing `togglePerBoardAutoSummarize` for wildcard expansion.
 */
export function toggleBatchAutoSummarize(
  enabled: boolean | undefined,
  selectedSources: readonly string[] | undefined | null,
  allKnownKeys: readonly string[],
  rawTargetKeys: readonly string[],
  nextOn: boolean,
): { enabled: boolean; sources: string[] } {
  const targets = sanitizeSourceKeyList(rawTargetKeys, rawTargetKeys.length);
  if (nextOn) {
    // Too many to choose by name, but it's every board there is, which is kept as "all boards".
    const chosen = [...(enabled ? sanitizeSourceKeyList(selectedSources) : []), ...targets];
    if (new Set(chosen).size > MAX_CHOSEN_SOURCES && allKnownKeys.every((k) => isSourceAutoSummarizeEnabled(true, chosen, k))) {
      return { enabled: true, sources: [] };
    }
  }
  // Only so many are kept, so those turned off are left out before that: they'd take the places of boards elsewhere.
  const known = nextOn ? allKnownKeys : allKnownKeys.filter((k) => !targets.includes(normalizeSourceKey(k)));
  let state = { enabled: Boolean(enabled), sources: sanitizeSourceKeyList(selectedSources) };
  for (const key of targets) {
    state = togglePerBoardAutoSummarize(state.enabled, state.sources, known, key, nextOn);
  }
  return state;
}

/** Which boards one kind of AI summary is on for. None named is all of them. */
export function boardAi(profile: FeedTasteProfile, kind: 'digest' | 'post' | 'comments'): { enabled: boolean | undefined; sources: readonly string[] | undefined } {
  if (kind === 'digest') return { enabled: profile.autoDigest, sources: profile.autoDigestSources };
  if (kind === 'post') return { enabled: profile.autoSummarizePosts, sources: profile.autoSummarizePostSources };
  return { enabled: profile.autoSummarizeComments, sources: profile.autoSummarizeSources };
}

/** What to say when boards were turned on and nothing came of it, as no more can be chosen by name. */
export const NO_MORE_SOURCES = `Only ${MAX_CHOSEN_SOURCES} boards can be chosen. Turn some off first.`;

/** Whether turning boards on, from `before` to `after`, did nothing for want of room. */
export function noRoomForSources(
  before: { enabled: boolean | undefined; sources: readonly string[] | undefined },
  after: { enabled: boolean; sources: readonly string[] },
): boolean {
  return !!before.enabled && after.sources.length >= MAX_CHOSEN_SOURCES && after.sources.join() === (before.sources ?? []).join();
}

/**
 * Whether the pill for all of `keys` shows as on. With no room to choose the rest by name, some on counts as all on, so
 * they can be turned off again.
 */
export function allSourcesOn(enabled: boolean | undefined, chosen: readonly string[] | undefined, keys: readonly string[]): boolean {
  const on = keys.filter((key) => isSourceAutoSummarizeEnabled(enabled, chosen, key)).length;
  return on > 0 && (on === keys.length || (chosen?.length ?? 0) >= MAX_CHOSEN_SOURCES);
}

/** Returns true when a normalized board/source key belongs to a platform with an in-app comment thread (PTT / Dcard). */
export function sourceKeySupportsComments(sourceKey: string): boolean {
  const norm = normalizeSourceKey(sourceKey);
  return norm === 'ptt' || norm.startsWith('ptt:') || norm === 'dcard' || norm.startsWith('dcard:');
}

/** Maps a subscribed Space Feed item (PTT RSS, Dcard RSSHub, generic RSS, or push bridge) to its canonical normalized source key. */
export function spaceFeedSourceKey(feed: {
  kind: 'rss' | 'push';
  platform: FeedPlatform;
  title: string;
  url?: string | null;
}): string {
  if (feed.kind === 'rss' && feed.url) {
    const parsedPtt = parsePttBoardUrl(feed.url);
    if (parsedPtt) return `ptt:${parsedPtt.board.toLowerCase()}`;
    if (feed.platform === 'dcard') {
      const forum = parseDcardRssHubForum(feed.url, feed.title);
      if (forum) return `dcard:${forum.toLowerCase()}`;
    }
    return feedSourceKey({ platform: feed.platform, source: feed.title, url: feed.url });
  }
  if (feed.platform === 'ptt') return 'ptt';
  // Dcard push bridges are multi-board and expand via `vault.chat.feed.dcardBoards`; never guess a forum from a custom bridge title.
  if (feed.platform === 'dcard') return 'dcard';
  return feedSourceKey({ platform: feed.platform, source: feed.title });
}

/** Clamps a Morning Briefing hour to an integer in `0..23`, or returns `null` when disabled/invalid. */
export function clampBriefingHour(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,2}$/.test(trimmed)) return null;
    n = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 0 || rounded > 23) return null;
  return rounded;
}

/** Clamps a signed UTC timezone offset in minutes (`-720`..`+840`, i.e. UTC-12..UTC+14). */
export function clampTzOffsetMinutes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(-720, Math.min(840, Math.round(raw)));
}

/** Validates an IANA time zone name (e.g. `Asia/Taipei`, `America/Los_Angeles`) via `Intl.DateTimeFormat`. */
export function sanitizeTimeZone(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const tz = raw.trim();
  if (!tz || tz.length > 64) return '';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return '';
  }
}

/**
 * Computes the user's local calendar date (`YYYY-MM-DD`) and hour (`0..23`).
 * Uses DST-safe `Intl.DateTimeFormat` when a valid IANA `timeZone` is provided, falling back to `tzOffsetMinutes`.
 */
export function localDateAndHour(
  utcMs: number,
  tzOffsetMinutes: number,
  timeZone?: string,
): { localDay: string; localHour: number } {
  const safeTz = timeZone ? sanitizeTimeZone(timeZone) : '';
  if (safeTz) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: safeTz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(utcMs));
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
      const y = get('year');
      const m = get('month');
      const d = get('day');
      const h = Number(get('hour'));
      if (y && m && d && Number.isFinite(h)) {
        return { localDay: `${y}-${m}-${d}`, localHour: h === 24 ? 0 : h };
      }
    } catch {
      // Fall back to static offset below.
    }
  }
  const safeOffset = clampTzOffsetMinutes(tzOffsetMinutes);
  const shifted = new Date(utcMs + safeOffset * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return { localDay: `${y}-${m}-${d}`, localHour: shifted.getUTCHours() };
}

/** Computes the signed UTC offset in minutes for an IANA time zone at `utcMs` (e.g. `+480` for `Asia/Taipei`). */
export function tzOffsetMinutesForZone(timeZone: string, utcMs: number): number {
  const safeTz = sanitizeTimeZone(timeZone);
  if (!safeTz) return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(utcMs));
    const num = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const y = num('year');
    const mo = num('month');
    const d = num('day');
    const h = num('hour');
    const mi = num('minute');
    if ([y, mo, d, h, mi].every(Number.isFinite)) {
      const localAsUtc = Date.UTC(y, mo - 1, d, h === 24 ? 0 : h, mi);
      const utcRoundedMin = Math.floor(utcMs / 60_000) * 60_000;
      return clampTzOffsetMinutes(Math.round((localAsUtc - utcRoundedMin) / 60_000));
    }
  } catch {
    // Fall back to 0 when Intl cannot resolve the zone.
  }
  return 0;
}

const DISCUSSION_TITLE_RE = /^\[(?:問卦|請益|討論|閒聊|問題|求救|發問)\]|(?:請問|請益|怎麼選|求推薦|有沒有.+卦)/;
const YOUTUBE_URL_RE = /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)/i;

/**
 * Deterministic zero-AI content kind classifier for feed cards so visual posts (photos/videos/short-media/YouTube),
 * deep dives, and discussions automatically train and benefit from `learnedKinds` even before AI Digest runs.
 */
export function inferDeterministicFeedKind(card: NoteCard | TodoCard): FeedContentKind | undefined {
  if (!card.feed) return undefined;
  const text = plainText(card.content);
  const hasVisual =
    (card.feed.images?.length ?? 0) > 0 ||
    photoIds(card.content).length > 0 ||
    extractShortMediaLinksFromDocs([card.content], 1, [card.title]).length > 0 ||
    YOUTUBE_URL_RE.test(text);
  if (hasVisual) return 'visual';
  if (text.trim().length >= 700) return 'deep-dive';
  const comments = card.feed.dcardCommentCount ?? card.feed.pttCommentCount ?? 0;
  if (comments >= 15 || DISCUSSION_TITLE_RE.test(card.title || '')) return 'opinion';
  return undefined;
}

/**
 * Deterministic zero-AI label fallback: reuses native Dcard post `#topics` so topic taste learning
 * and scoring work immediately without waiting for an LLM pass.
 */
export function inferDeterministicFeedLabels(card: NoteCard | TodoCard): string[] {
  const topics = card.feed?.dcardTopics;
  if (!Array.isArray(topics) || topics.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of topics) {
    const label = normalizeFeedLabel(t);
    const key = feedLabelKey(label);
    if (!label || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= 6) break;
  }
  return out;
}

/** Merges optional AI enrichment with deterministic zero-AI fallback kind & native labels for learning/scoring. */
export function effectiveFeedCardSignals(
  card: NoteCard | TodoCard,
  ai: Pick<FeedCardAi, 'labels' | 'kind'> & { entities?: readonly string[] } | null | undefined,
): { labels: string[]; kind?: FeedContentKind; entities?: readonly string[] } {
  const aiLabels = ai?.labels?.length ? ai.labels : [];
  const labels = aiLabels.length ? aiLabels : inferDeterministicFeedLabels(card);
  const kind = ai?.kind ?? inferDeterministicFeedKind(card);
  return {
    labels,
    ...(kind ? { kind } : {}),
    ...(ai?.entities?.length ? { entities: ai.entities } : {}),
  };
}

/** Returns true when a feed card has visual media suitable for the Visual Wall mood. */
export function hasVisualFeedMedia(card: NoteCard | TodoCard, ai?: FeedCardAi): boolean {
  if (!card.feed || card.deleted || card.archived || card.template) return false;
  if (card.feed.images?.some((u) => typeof u === 'string' && !!safeHttpHref(u) && !isShortMediaHostedUrl(u))) {
    return true;
  }
  if (photoIds(card.content).length > 0) return true;
  if (extractShortMediaLinksFromDocs([card.content], 1, [card.title]).length > 0) return true;
  return ai?.kind === 'visual';
}

const MAX_WEIGHT_ENTRIES = 80;
const HALF_LIFE_MS = 36 * 3_600_000; // 36-hour freshness half-life
const CLUSTER_WINDOW_MS = 7 * 86_400_000;

/** Canonicalizes a topic label key for case-insensitive lookup (`"  AI / ML "` -> `"ai / ml"`). */
export function feedLabelKey(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .slice(0, 32)
    .toLowerCase();
}

/** Normalizes display text for a topic label while preserving acronyms and non-Latin scripts. */
export function normalizeFeedLabel(raw: string): string {
  const cleaned = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 32);
  if (!cleaned) return '';
  if (/[^\x00-\x7f]/.test(cleaned) || /[A-Z]/.test(cleaned)) return cleaned;
  return cleaned.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** Normalizes an author or source handle for taste weight lookup (`"@NatGeo "` -> `"natgeo"`), ignoring generic anonymous placeholders. */
export function feedAuthorKey(raw: string | undefined | null): string {
  if (!raw || isGenericAnonymousAuthor(raw)) return '';
  return raw.trim().replace(/^@+/, '').replace(/\s+/g, ' ').slice(0, 80).toLowerCase();
}

/** Normalizes a cluster slug (`"Apple M5 Launch!"` -> `"apple-m5-launch"`). */
export function normalizeClusterKey(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Clamps and caps a weight map so user profiles remain compact and well-bounded. */
export function sanitizeWeightMap(
  raw: unknown,
  min: number,
  max: number,
  keyFn: (k: string) => string = feedLabelKey,
): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: [string, number][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = keyFn(k);
    if (!key || typeof v !== 'number' || !Number.isFinite(v)) continue;
    const clamped = Math.round(Math.max(min, Math.min(max, v)) * 100) / 100;
    if (Math.abs(clamped) < 0.05) continue;
    entries.push([key, clamped]);
  }
  entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, MAX_WEIGHT_ENTRIES));
}

export function clampSerendipity(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_FEED_TASTE_PROFILE.serendipity;
  return Math.round(Math.max(0, Math.min(0.5, v)) * 100) / 100;
}

const PROMPT_STOPWORDS = new Set([
  'more', 'less', 'no', 'not', 'without', 'mute', 'downrank', 'avoid', 'hide', 'skip', "don't", 'dont',
  'about', 'with', 'from', 'that', 'this', 'like', 'want', 'read', 'posts', 'post', 'articles', 'news',
  'updates', 'show', 'only', 'prefer', 'focus', 'and', 'the', 'for', 'into', 'over', 'than', 'very',
  'good', 'high', 'signal', '少看', '不要', '避免', '隱藏', '過濾', '多看', '喜歡',
]);

const NEG_CLAUSE_RE = /\b(?:less|no|avoid|hide|skip|mute|downrank|without|don'?t|not)\b|(?:少看|不要|避免|隱藏|過濾)/i;
const CLAUSE_SPLIT_RE = /[;\n]+|,\s*(?=(?:less|no|avoid|hide|skip|mute|downrank|without|not|don'?t)\b|(?:少看|不要|避免|隱藏|過濾))|\b(?:but|except)\b/i;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface CompiledPromptTerms {
  positive: { term: string; re: RegExp | null }[];
  negative: { term: string; re: RegExp | null }[];
}

function compileTerm(term: string): { term: string; re: RegExp | null } {
  // Use word boundaries for ASCII/Latin tokens so "ai" never matches "main"/"said" and "no" never matches "now".
  const isAscii = /^[\x00-\x7f]+$/.test(term);
  return { term, re: isAscii ? new RegExp(`\\b${escapeRegex(term)}\\b`, 'i') : null };
}

function matchesTerm(hay: string, entry: { term: string; re: RegExp | null }): boolean {
  return entry.re ? entry.re.test(hay) : hay.includes(entry.term);
}

/**
 * Splits a plain-English (or CJK) interest prompt into positive and negative topic terms so
 * editing the prompt immediately shifts local ranking even before the next Gemma 4 run.
 */
export function parseInterestPromptTerms(prompt: string): { positive: string[]; negative: string[] } {
  const cleaned = prompt.trim().toLowerCase();
  if (!cleaned) return { positive: [], negative: [] };
  const positive: string[] = [];
  const negative: string[] = [];
  const clauses = cleaned.split(CLAUSE_SPLIT_RE);
  for (const clause of clauses) {
    const isNeg = NEG_CLAUSE_RE.test(clause);
    const tokens = clause
      .split(/[,，、/|]+|\s+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}@#]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((t) => t.length >= 2 && !PROMPT_STOPWORDS.has(t));
    for (const tok of tokens) {
      const target = isNeg ? negative : positive;
      if (!target.includes(tok) && target.length < 24) target.push(tok);
    }
  }
  return { positive, negative };
}

export function compileInterestPromptTerms(prompt: string): CompiledPromptTerms {
  const { positive, negative } = parseInterestPromptTerms(prompt);
  return {
    positive: positive.map(compileTerm),
    negative: negative.map(compileTerm),
  };
}

export interface ScoreFeedCardOptions {
  velocityBaselines?: ReadonlyMap<string, number>;
  cardVec?: Int8Array | null;
  posVec?: Int8Array | null;
  negVec?: Int8Array | null;
}

/**
 * Transparently scores a single feed card against the user's explicit + learned taste profile,
 * board-normalized engagement velocity, Beta-Bernoulli source bandit, learned keywords, and BGE-M3 semantic centroids.
 * Returns the numeric score and the top contributing reasons ("Why am I seeing this?").
 */
export function scoreFeedCard(
  card: NoteCard | TodoCard,
  ai: FeedCardAi | undefined,
  profile: FeedTasteProfile,
  vote: -1 | 0 | 1,
  now: number,
  compiledTerms?: CompiledPromptTerms,
  adaptiveOpts?: ScoreFeedCardOptions,
): RankedFeedItem {
  const reasons: FeedRankReason[] = [];
  const quality = Math.max(1, Math.min(5, ai?.quality ?? 3));
  let score = quality * 14; // 14..70 base
  if (ai) {
    if (quality >= 4) reasons.push({ text: `High signal (${quality}/5)`, delta: (quality - 3) * 14 });
    else if (quality <= 2) reasons.push({ text: `Low signal (${quality}/5)`, delta: (quality - 3) * 14 });
  }

  // Freshness boost (exponential decay, up to +28).
  const createdAt = Number.isFinite(card.createdAt) ? card.createdAt : now;
  const ageMs = Math.max(0, now - createdAt);
  const freshness = 28 * Math.pow(0.5, ageMs / HALF_LIFE_MS);
  score += freshness;
  if (ageMs <= 6 * 3_600_000) reasons.push({ text: 'Fresh', delta: Math.round(freshness) });

  // Content kind adjustment (explicit override + learned + gentle defaults; falls back to zero-AI structural kind).
  const inferredSignals = effectiveFeedCardSignals(card, ai);
  const kind = inferredSignals.kind;
  if (kind) {
    const expKind = profile.kindWeights[kind] ?? 0;
    const lrnKind = profile.learnedKinds[kind] ?? 0;
    const defaultKind = expKind === 0 ? (kind === 'promo' ? -12 : kind === 'deep-dive' ? 4 : 0) : 0;
    const kindDelta = expKind * 11 + lrnKind * 6 + defaultKind;
    if (Math.abs(kindDelta) >= 2) {
      score += kindDelta;
      reasons.push({ text: FEED_KIND_LABELS[kind], delta: Math.round(kindDelta) });
    }
  }

  // Label taste weights (explicit + learned), using AI labels or native Dcard `#topics` fallback.
  if (inferredSignals.labels.length) {
    let bestLabelDelta = 0;
    let bestLabelName = '';
    let labelSum = 0;
    const seenKeys = new Set<string>();
    for (const lbl of inferredSignals.labels) {
      const k = feedLabelKey(lbl);
      if (!k || seenKeys.has(k)) continue;
      seenKeys.add(k);
      const exp = profile.labelWeights[k] ?? 0;
      const lrn = profile.learnedLabels[k] ?? 0;
      const d = exp * 13 + lrn * 8;
      labelSum += d;
      if (Math.abs(d) > Math.abs(bestLabelDelta)) {
        bestLabelDelta = d;
        bestLabelName = lbl;
      }
    }
    const cappedLabelSum = Math.max(-45, Math.min(45, labelSum));
    score += cappedLabelSum;
    if (
      bestLabelName &&
      Math.abs(cappedLabelSum) >= 2 &&
      Math.sign(bestLabelDelta) === Math.sign(cappedLabelSum)
    ) {
      reasons.push({ text: `#${bestLabelName}`, delta: Math.round(bestLabelDelta) });
    }
  }

  // Author / source taste weights.
  const authorKey = feedAuthorKey(card.feed?.author || card.feed?.source);
  if (authorKey) {
    const expA = profile.authorWeights[authorKey] ?? 0;
    const lrnA = profile.learnedAuthors[authorKey] ?? 0;
    const authorDelta = expA * 12 + lrnA * 7;
    if (Math.abs(authorDelta) >= 2) {
      score += authorDelta;
      const display = card.feed?.author || card.feed?.source || authorKey;
      reasons.push({ text: display, delta: Math.round(authorDelta) });
    }
  }

  // Plain-English interest prompt matching (word-boundary safe for Latin terms).
  const terms = compiledTerms ?? compileInterestPromptTerms(profile.interestPrompt);
  if (terms.positive.length || terms.negative.length) {
    const hay = [
      card.title,
      ai?.summary ?? '',
      ...inferredSignals.labels,
      ...(ai?.entities ?? []),
      card.feed?.author ?? '',
      plainText(card.content).slice(0, 400),
    ]
      .join(' ')
      .toLowerCase();
    let posHit = '';
    let negHit = '';
    for (const entry of terms.positive) {
      if (matchesTerm(hay, entry)) {
        posHit = entry.term;
        break;
      }
    }
    for (const entry of terms.negative) {
      if (matchesTerm(hay, entry)) {
        negHit = entry.term;
        break;
      }
    }
    if (posHit) {
      score += 14;
      reasons.push({ text: `Matches "${posHit}"`, delta: 14 });
    }
    if (negHit) {
      score -= 18;
      reasons.push({ text: `Avoids "${negHit}"`, delta: -18 });
    }
  }

  // Direct card vote / pinned boost.
  if (vote === 1) {
    score += 18;
    reasons.push({ text: 'Liked', delta: 18 });
  } else if (vote === -1) {
    score -= 38;
    reasons.push({ text: 'Downvoted', delta: -38 });
  }
  if (card.pinnedAt && card.pinnedAt > 0) {
    score += 10;
    reasons.push({ text: 'Pinned', delta: 10 });
  }

  // Board/source-normalized engagement velocity (time-decayed gravity relative to this source's baseline).
  const vel = scoreVelocityBoost(card, adaptiveOpts?.velocityBaselines, now);
  if (vel.delta !== 0) {
    score += vel.delta;
    if (vel.reason) reasons.push({ text: vel.reason, delta: vel.delta });
  }

  // Per-user Beta-Bernoulli board/source bandit + explicit source overrides.
  const srcKey = feedSourceKey(card.feed);
  if (srcKey) {
    const bandit = scoreSourceBandit(srcKey, profile.sourceStats ?? {}, profile.sourceWeights ?? {}, now);
    if (bandit.delta !== 0) {
      score += bandit.delta;
      if (bandit.reason) reasons.push({ text: bandit.reason, delta: bandit.delta });
    }
  }

  // Per-user learned bilingual title/entity keywords (including native Dcard #topics when AI hasn't run).
  if (profile.learnedKeywords && Object.keys(profile.learnedKeywords).length > 0) {
    const kw = scoreKeywordAffinity(card.title, ai?.entities ?? [], inferredSignals.labels, profile.learnedKeywords);
    if (kw.delta !== 0) {
      score += kw.delta;
      if (kw.reason) reasons.push({ text: kw.reason, delta: kw.delta });
    }
  }

  // Per-user BGE-M3 semantic centroid affinity.
  if (adaptiveOpts?.cardVec && (adaptiveOpts.posVec || adaptiveOpts.negVec)) {
    const sem = scoreSemanticAffinity(adaptiveOpts.cardVec, adaptiveOpts.posVec, adaptiveOpts.negVec);
    if (sem.delta !== 0) {
      score += sem.delta;
      if (sem.reason) reasons.push({ text: sem.reason, delta: sem.delta });
    }
  }

  reasons.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.text.localeCompare(b.text));
  return {
    card,
    ai,
    score: Math.round(score),
    reasons: reasons.slice(0, 4),
    vote,
  };
}

/**
 * Groups feed cards into Story Clusters (merging posts with matching `clusterKey` within 7 days),
 * ranks them by personalized score + multi-source consensus bonus, and mixes in exploratory
 * serendipity picks according to `profile.serendipity`.
 */
export function groupAndRankFeedCards(
  cards: readonly (NoteCard | TodoCard)[],
  aiByCard: ReadonlyMap<string, FeedCardAi>,
  profile: FeedTasteProfile,
  votes: ReadonlyMap<string, -1 | 0 | 1>,
  now: number,
  opts: {
    filterLabel?: string;
    highSignalOnly?: boolean;
    exploreMode?: boolean;
    embeddingsByCard?: ReadonlyMap<string, Int8Array>;
    /** Posts scrolled past unopened, which go lower. Left out by the views that don't lower them. */
    passes?: ReadonlyMap<string, FeedPass>;
  } = {},
): FeedStoryCluster[] {
  const compiledTerms = compileInterestPromptTerms(profile.interestPrompt);
  const labelFilterKey = opts.filterLabel ? feedLabelKey(opts.filterLabel) : '';
  const velocityBaselines = buildSourceVelocityBaselines(cards, now);
  const posVec = opts.exploreMode ? null : decodeEmbedding(profile.posVec);
  const negVec = decodeEmbedding(profile.negVec);
  // In Explore mode, score against a neutral taste profile (keeping only negative overrides) so already-boosted topics don't drown out fresh perspectives.
  const scoringProfile: FeedTasteProfile = opts.exploreMode
    ? {
        ...DEFAULT_FEED_TASTE_PROFILE,
        labelWeights: Object.fromEntries(Object.entries(profile.labelWeights).filter(([, v]) => v < 0)),
        authorWeights: Object.fromEntries(Object.entries(profile.authorWeights).filter(([, v]) => v < 0)),
        kindWeights: Object.fromEntries(Object.entries(profile.kindWeights).filter(([, v]) => v < 0)),
        sourceWeights: Object.fromEntries(Object.entries(profile.sourceWeights ?? {}).filter(([, v]) => v < 0)),
      }
    : profile;
  const scoringTerms = opts.exploreMode ? { positive: [], negative: compiledTerms.negative } : compiledTerms;

  const scored: RankedFeedItem[] = [];
  for (const card of cards) {
    if (!card.feed || card.deleted || card.archived || card.template) continue;
    const ai = aiByCard.get(card.id);
    if (labelFilterKey) {
      const hasLabel = ai?.labels.some((l) => feedLabelKey(l) === labelFilterKey);
      if (!hasLabel) continue;
    }
    if (opts.highSignalOnly && (ai ? ai.quality < 4 : true)) continue;
    const vote = votes.get(card.id) ?? 0;
    if (opts.exploreMode) {
      if (vote === -1) continue;
      if (ai && (ai.quality < 3 || ai.kind === 'promo')) continue;
      const authorKey = feedAuthorKey(card.feed.author || card.feed.source);
      if (authorKey && ((profile.authorWeights[authorKey] ?? 0) < 0 || (profile.learnedAuthors[authorKey] ?? 0) < -0.2)) continue;
      const srcKey = feedSourceKey(card.feed);
      if (srcKey && (profile.sourceWeights?.[srcKey] ?? 0) < 0) continue;
      if (ai?.kind && (profile.kindWeights[ai.kind] ?? 0) < 0) continue;
      if (
        ai?.labels.some((l) => {
          const k = feedLabelKey(l);
          return (profile.labelWeights[k] ?? 0) < 0 || (profile.learnedLabels[k] ?? 0) < -0.2;
        })
      ) {
        continue;
      }
      if (compiledTerms.negative.length > 0) {
        const hay = `${card.title} ${ai?.summary ?? ''} ${(ai?.labels ?? []).join(' ')} ${plainText(card.content).slice(0, 300)}`.toLowerCase();
        if (compiledTerms.negative.some((t) => matchesTerm(hay, t))) continue;
      }
    }
    const baseItem = scoreFeedCard(card, ai, scoringProfile, opts.exploreMode ? 0 : vote, now, scoringTerms, {
      velocityBaselines,
      cardVec: opts.embeddingsByCard?.get(card.id) ?? null,
      posVec,
      negVec,
    });
    if (opts.exploreMode) {
      const authorKey = feedAuthorKey(card.feed.author || card.feed.source);
      const alreadyBoostedLabel = ai?.labels.some((l) => (profile.labelWeights[feedLabelKey(l)] ?? 0) > 0) ?? false;
      const alreadyBoostedAuthor = !!(authorKey && (profile.authorWeights[authorKey] ?? 0) > 0);
      const alreadyLearnedHigh =
        (ai?.labels.some((l) => (profile.learnedLabels[feedLabelKey(l)] ?? 0) >= 0.6) ?? false) ||
        !!(authorKey && (profile.learnedAuthors[authorKey] ?? 0) >= 0.6);
      let exploreDelta = 0;
      const reasons = [...baseItem.reasons];
      if (!ai) {
        // Keep unenriched cards eligible as a fallback, but never give them a discovery boost over enriched high-signal stories.
        exploreDelta = 0;
      } else if (!alreadyBoostedLabel && !alreadyBoostedAuthor) {
        exploreDelta = alreadyLearnedHigh ? 8 : 22;
        reasons.unshift({
          text: alreadyLearnedHigh ? 'Under-explored angle' : 'Fresh perspective · outside your usual topics',
          delta: exploreDelta,
        });
      } else {
        exploreDelta = -18;
        reasons.unshift({ text: 'Already in your usual boosted topics', delta: -18 });
      }
      scored.push({
        ...baseItem,
        vote,
        score: Math.round(baseItem.score + exploreDelta),
        reasons: reasons.slice(0, 4),
      });
    } else {
      scored.push(baseItem);
    }
  }

  // Group posts sharing a non-empty `clusterKey` within CLUSTER_WINDOW_MS (deterministic newest-first + ID tie-breaker).
  const clusterBuckets = new Map<string, RankedFeedItem[][]>();
  const standalones: RankedFeedItem[] = [];
  scored.sort((a, b) => b.card.createdAt - a.card.createdAt || a.card.id.localeCompare(b.card.id));

  for (const item of scored) {
    const pttSeries =
      item.card.feed?.platform === 'ptt'
        ? normalizePttSeriesKey(item.card.feed.pttBoard, item.card.title)
        : null;
    const pttTitleSlug = pttSeries
      ? normalizeClusterKey(pttSeries.baseTitle.replace(/^\[[^\[\]]{1,16}\]\s*/, ''))
      : '';
    const pttClusterKey =
      pttSeries && pttTitleSlug.length >= 2
        ? `ptt:${normalizeClusterKey(item.card.feed?.pttBoard)}:${pttTitleSlug}`
        : '';
    const key = normalizeClusterKey(item.ai?.clusterKey) || pttClusterKey;
    if (!key) {
      standalones.push(item);
      continue;
    }
    let groups = clusterBuckets.get(key);
    if (!groups) {
      groups = [];
      clusterBuckets.set(key, groups);
    }
    const fit = groups.find((g) => Math.abs(g[0].card.createdAt - item.card.createdAt) <= CLUSTER_WINDOW_MS);
    if (fit) fit.push(item);
    else groups.push([item]);
  }

  const passPenalty = (item: RankedFeedItem) =>
    item.vote === 1 || item.card.pinnedAt ? null : feedPassPenalty(opts.passes?.get(item.card.id), item.card.feed);

  const clusters: FeedStoryCluster[] = [];
  const buildCluster = (items: RankedFeedItem[], clusterKey: string): FeedStoryCluster => {
    const ordered = [...items].sort(
      (a, b) => b.score - a.score || b.card.createdAt - a.card.createdAt || a.card.id.localeCompare(b.card.id),
    );
    // The whole story goes lower, not only the post shown for it: otherwise another post of it would take its place.
    const penalty = passPenalty(ordered[0]);
    const primary = penalty
      ? {
          ...ordered[0],
          score: ordered[0].score + penalty.delta,
          reasons: [penalty, ...ordered[0].reasons.slice(0, 3)].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)),
        }
      : ordered[0];
    const related = ordered.slice(1);
    const labelMap = new Map<string, string>();
    const platformSet = new Set<FeedPlatform>();
    const sourceSet = new Set<string>();
    let latestAt = primary.card.createdAt;
    for (const it of ordered) {
      if (it.card.createdAt > latestAt) latestAt = it.card.createdAt;
      const plat = it.card.feed && isFeedPlatform(it.card.feed.platform) ? it.card.feed.platform : 'web';
      platformSet.add(plat);
      const src = feedAuthorKey(it.card.feed?.author || it.card.feed?.source || plat);
      if (src) sourceSet.add(`${plat}:${src}`);
      for (const lbl of it.ai?.labels ?? []) {
        const k = feedLabelKey(lbl);
        if (k && !labelMap.has(k)) labelMap.set(k, lbl);
      }
    }
    const multiSourceBonus = Math.min(12, Math.max(0, sourceSet.size - 1) * 4);
    const headline =
      ordered.find((it) => it.ai?.clusterTitle)?.ai?.clusterTitle ||
      primary.card.title ||
      primary.ai?.summary ||
      '';
    return {
      id: clusterKey ? `cluster:${clusterKey}:${primary.card.id}` : `card:${primary.card.id}`,
      clusterKey,
      headline,
      primary,
      related,
      labels: [...labelMap.values()].slice(0, 5),
      platforms: [...platformSet],
      score: primary.score + multiSourceBonus,
      latestAt,
    };
  };

  for (const [key, groups] of clusterBuckets) {
    for (const g of groups) clusters.push(buildCluster(g, g.length > 1 ? key : ''));
  }
  for (const s of standalones) {
    clusters.push(buildCluster([s], ''));
  }

  clusters.sort((a, b) => b.score - a.score || b.latestAt - a.latestAt || a.id.localeCompare(b.id));

  if (opts.exploreMode) {
    return clusters.map((c) => {
      if (!c.primary.ai) return c;
      const authorKey = feedAuthorKey(c.primary.card.feed?.author || c.primary.card.feed?.source);
      const isFresh =
        !c.labels.some((l) => (profile.labelWeights[feedLabelKey(l)] ?? 0) > 0) &&
        !(authorKey && (profile.authorWeights[authorKey] ?? 0) > 0);
      return isFresh ? { ...c, exploratory: true } : c;
    });
  }

  // Mix exploratory serendipity items (high-quality, neutral-label, non-promo stories from outside top boosted topics).
  const pace = profile.readingBudget ? computeAdaptiveReadingPace(profile.readingBudget) : null;
  const rawSerendipity =
    profile.serendipity === DEFAULT_FEED_TASTE_PROFILE.serendipity && pace && pace.dailyReads > 0
      ? pace.recommendedSerendipity
      : profile.serendipity;
  const serendipity = clampSerendipity(rawSerendipity);
  // Picks are taken from, and spread over, the posts not scrolled past. Those passed are mostly at the end, where they'd leave
  // nothing else to pick from, and a pick spaced out over them would end up below what's been seen.
  const unpassed = opts.passes?.size ? clusters.filter((c) => !passPenalty(c.primary)) : clusters;
  if (serendipity > 0 && unpassed.length >= 6 && !labelFilterKey) {
    const targetExplore = Math.max(1, Math.min(4, Math.floor(unpassed.length * serendipity)));
    const mainCount = Math.min(unpassed.length, Math.max(4, Math.floor(unpassed.length * (1 - serendipity))));
    const tail = unpassed.slice(mainCount);
    const exploreCandidates = tail.filter((c) => {
      if (c.primary.vote === -1) return false;
      const ai = c.primary.ai;
      if (ai && (ai.quality < 3 || ai.kind === 'promo')) return false;
      const authorKey = feedAuthorKey(c.primary.card.feed?.author || c.primary.card.feed?.source);
      if (authorKey && (profile.authorWeights[authorKey] ?? 0) < 0) return false;
      const srcKey = feedSourceKey(c.primary.card.feed);
      if (srcKey && (profile.sourceWeights?.[srcKey] ?? 0) < 0) return false;
      if (ai?.kind && (profile.kindWeights[ai.kind] ?? 0) < 0) return false;
      // Only pick stories outside already-boosted or explicitly downweighted labels.
      const hasExplicitLabelWeight = c.labels.some((l) => (profile.labelWeights[feedLabelKey(l)] ?? 0) !== 0);
      if (hasExplicitLabelWeight) return false;
      const hasNegLearned = c.labels.some((l) => (profile.learnedLabels[feedLabelKey(l)] ?? 0) < -0.2);
      return !hasNegLearned;
    });
    const picked = exploreCandidates.slice(0, targetExplore);
    if (picked.length > 0) {
      const pickedIds = new Set(picked.map((p) => p.id));
      const base = clusters.filter((c) => !pickedIds.has(c.id));
      const desiredStep = Math.max(2, Math.floor(1 / Math.max(0.1, serendipity)));
      const step = Math.min(desiredStep, Math.max(2, Math.floor((unpassed.length - picked.length) / (picked.length + 1))));
      const lastUnpassed = unpassed.findLast((c) => !pickedIds.has(c.id));
      const merged: FeedStoryCluster[] = [];
      let pIdx = 0;
      for (let i = 0; i < base.length; i++) {
        merged.push(base[i]);
        if ((i + 1) % step === 0 && pIdx < picked.length) {
          merged.push({ ...picked[pIdx++], exploratory: true });
        }
        if (base[i] === lastUnpassed) while (pIdx < picked.length) merged.push({ ...picked[pIdx++], exploratory: true });
      }
      return merged;
    }
  }

  return clusters;
}

/**
 * Computes label trends by comparing post counts in the recent window `[now - windowMs, now]`
 * against the immediately preceding window `[now - 2*windowMs, now - windowMs]`.
 */
export function computeLabelTrends(
  cards: readonly (NoteCard | TodoCard)[],
  aiByCard: ReadonlyMap<string, FeedCardAi>,
  now: number,
  windowMs: number,
): FeedLabelTrend[] {
  if (!Number.isFinite(windowMs) || windowMs <= 0) return [];
  const recentStart = now - windowMs;
  const priorStart = now - windowMs * 2;
  const stats = new Map<
    string,
    {
      label: string;
      recent: number;
      prior: number;
      total: number;
      recentCards: { id: string; at: number }[];
      priorCards: { id: string; at: number }[];
    }
  >();

  for (const card of cards) {
    if (!card.feed || card.deleted || card.archived || card.template) continue;
    // Allow small forward clock skew (+5m) so newly synced & digested posts appear immediately before `nowTick` advances.
    if (!Number.isFinite(card.createdAt) || card.createdAt > now + 5 * 60_000) continue;
    const ai = aiByCard.get(card.id);
    if (!ai?.labels.length) continue;
    const inRecent = card.createdAt >= recentStart;
    const inPrior = !inRecent && card.createdAt >= priorStart;
    const seenCardKeys = new Set<string>();
    for (const rawLabel of ai.labels) {
      const key = feedLabelKey(rawLabel);
      if (!key || seenCardKeys.has(key)) continue;
      seenCardKeys.add(key);
      let entry = stats.get(key);
      if (!entry) {
        entry = { label: rawLabel, recent: 0, prior: 0, total: 0, recentCards: [], priorCards: [] };
        stats.set(key, entry);
      }
      entry.total++;
      if (inRecent) {
        entry.recent++;
        entry.recentCards.push({ id: card.id, at: card.createdAt });
      } else if (inPrior) {
        entry.prior++;
        entry.priorCards.push({ id: card.id, at: card.createdAt });
      }
    }
  }

  const out: FeedLabelTrend[] = [];
  for (const [key, s] of stats) {
    if (s.recent === 0 && s.prior === 0) continue;
    let status: FeedLabelTrend['status'] = 'steady';
    let deltaPct: number | null = null;
    if (s.prior === 0 && s.recent >= 1) {
      status = s.recent >= 2 ? 'new' : 'steady';
      deltaPct = null;
    } else if (s.prior > 0) {
      deltaPct = Math.round(((s.recent - s.prior) / s.prior) * 100);
      if (deltaPct >= 60 && s.recent >= 2) status = 'spiking';
      else if (deltaPct >= 20) status = 'rising';
      else if (deltaPct <= -25) status = 'cooling';
    }
    const sample = s.recentCards.length ? s.recentCards : s.priorCards;
    sample.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    out.push({
      label: s.label,
      key,
      recentCount: s.recent,
      priorCount: s.prior,
      totalCount: s.total,
      deltaPct,
      status,
      topCardIds: sample.slice(0, 5).map((x) => x.id),
    });
  }

  out.sort((a, b) => b.recentCount - a.recentCount || b.totalCount - a.totalCount || a.label.localeCompare(b.label));
  return out;
}

/** How a topic is doing, beside its name. */
export function feedTrendBadge(t: FeedLabelTrend): string {
  if (t.status === 'new') return 'NEW';
  if (t.status === 'spiking' && t.deltaPct !== null) return `↑ +${t.deltaPct}%`;
  if (t.status === 'rising' && t.deltaPct !== null) return `↗ +${t.deltaPct}%`;
  if (t.status === 'cooling' && t.deltaPct !== null) return `↘ ${t.deltaPct}%`;
  return `${t.recentCount}`;
}

export const VOTE_WEIGHT = {
  1: 0.45,
  0: 0,
  '-1': -0.55,
} as const;

const SIGNAL_DELTA: Record<FeedFeedbackSignal, number> = {
  vote_up: VOTE_WEIGHT[1],
  vote_down: VOTE_WEIGHT['-1'],
  vote_clear: 0,
  save: 0,
  unsave: 0,
  pin: 0.35,
  save_photo: 0.3,
  todo: 0.35,
  remind: 0.25,
  dwell: 0.22,
  open: 0.15,
  expand_summary: 0.1,
  skip: -0.08,
  dismiss: -0.35,
};

/**
 * Applies a numeric taste delta directly to learned label, author, kind, keyword, and source-bandit weights.
 * Supports net vote transitions (`voteWeight(next) - voteWeight(prev)`) with optional decay skip for undo.
 */
export function applyTasteDelta(
  profile: FeedTasteProfile,
  ai: { labels: readonly string[]; kind?: FeedContentKind; entities?: readonly string[] } | null | undefined,
  authorOrSource: string | undefined | null,
  delta: number,
  now: number,
  opts: { skipDecay?: boolean; reverseBandit?: boolean; sourceKey?: string; title?: string } = {},
): FeedTasteProfile {
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.001) return profile;

  const nudge = (map: Record<string, number>, keys: string[], mult = 1): Record<string, number> => {
    if (!keys.length) return map;
    const next: Record<string, number> = {};
    const factor = opts.skipDecay ? 1 : 0.98;
    for (const [k, v] of Object.entries(map)) {
      const decayed = Math.round(v * factor * 100) / 100;
      if (Math.abs(decayed) >= 0.05) next[k] = decayed;
    }
    for (const key of keys) {
      if (!key) continue;
      const cur = next[key] ?? 0;
      const updated = Math.round(Math.max(-2, Math.min(2, cur + delta * mult)) * 100) / 100;
      if (Math.abs(updated) >= 0.05) next[key] = updated;
      else delete next[key];
    }
    return sanitizeWeightMap(next, -2, 2, (k) => k);
  };

  const labelKeys = [...new Set((ai?.labels ?? []).map(feedLabelKey).filter(Boolean))];
  const authorKey = feedAuthorKey(authorOrSource);
  const kindKeys = ai?.kind ? [ai.kind] : [];
  const extractedKeywords = extractFeedKeywords(opts.title, ai?.entities ?? [], ai?.labels ?? []);
  const nextSourceStats = opts.sourceKey
    ? updateSourceBandit(profile.sourceStats ?? {}, opts.sourceKey, delta, now, { reverse: opts.reverseBandit ?? opts.skipDecay })
    : (profile.sourceStats ?? {});
  const nextLearnedKeywords = extractedKeywords.length
    ? updateLearnedKeywords(profile.learnedKeywords ?? {}, extractedKeywords, delta, { skipDecay: opts.skipDecay })
    : (profile.learnedKeywords ?? {});

  return {
    ...profile,
    learnedLabels: nudge(profile.learnedLabels, labelKeys, 1),
    learnedAuthors: nudge(profile.learnedAuthors, authorKey ? [authorKey] : [], 0.9),
    learnedKinds: nudge(profile.learnedKinds, kindKeys, 0.5),
    learnedKeywords: nextLearnedKeywords,
    sourceStats: nextSourceStats,
    updatedAt: now,
  };
}

/** Pure taste update for a single signal (for vote reversals, prefer `applyTasteDelta` with net vote delta). */
export function applyTasteSignal(
  profile: FeedTasteProfile,
  ai: { labels: readonly string[]; kind?: FeedContentKind; entities?: readonly string[] } | null | undefined,
  authorOrSource: string | undefined | null,
  signal: FeedFeedbackSignal,
  now: number,
  opts: { sourceKey?: string; title?: string } = {},
): FeedTasteProfile {
  const delta = SIGNAL_DELTA[signal] ?? 0;
  return applyTasteDelta(profile, ai, authorOrSource, delta, now, opts);
}

/**
 * Surfaces up to 4 Taste Check-In suggestions when implicit learning (`learnedLabels`, `learnedAuthors`, `learnedKinds`)
 * shows strong preferences (`>= 0.75` or `<= -0.75`) that the user hasn't explicitly pinned in their weights yet.
 * Respects a 7-day cooldown after the user dismisses or completes a check-in.
 */
export function computeTasteCheckInSuggestions(
  profile: FeedTasteProfile,
  labelDisplayByKey: ReadonlyMap<string, string>,
  now: number,
  /** `allow`: which may be named, before the strongest are picked. */
  opts: { ignoreCooldown?: boolean; allow?: (s: FeedTasteSuggestion) => boolean } = {},
): FeedTasteSuggestion[] {
  if (!opts.ignoreCooldown && profile.checkinDismissedAt > 0 && now - profile.checkinDismissedAt < TASTE_CHECKIN_COOLDOWN_MS) {
    return [];
  }

  const out: FeedTasteSuggestion[] = [];
  const collect = (
    bucket: FeedTasteSuggestion['bucket'],
    learnedMap: Record<string, number>,
    explicitMap: Record<string, number>,
    formatDisplay: (key: string) => string,
  ) => {
    for (const [key, rawVal] of Object.entries(learnedMap)) {
      if (!key || Math.abs(rawVal) < TASTE_CHECKIN_THRESHOLD) continue;
      if ((explicitMap[key] ?? 0) !== 0) continue;
      const positive = rawVal > 0;
      const display = formatDisplay(key);
      out.push({
        bucket,
        key,
        display,
        learned: rawVal,
        suggestedWeight: positive ? 2 : -2,
        reason: positive
          ? `You've consistently engaged with ${display}`
          : `You've been dialing down ${display}`,
      });
    }
  };

  collect('labelWeights', profile.learnedLabels, profile.labelWeights, (k) => `#${labelDisplayByKey.get(k) ?? k}`);
  collect('authorWeights', profile.learnedAuthors, profile.authorWeights, (k) =>
    k.startsWith('@') || /\s/.test(k) ? k : `@${k}`,
  );
  for (const [key, rawVal] of Object.entries(profile.learnedKinds)) {
    if (!isFeedContentKind(key) || Math.abs(rawVal) < TASTE_CHECKIN_THRESHOLD) continue;
    if ((profile.kindWeights[key] ?? 0) !== 0) continue;
    const positive = rawVal > 0;
    const display = FEED_KIND_LABELS[key];
    out.push({
      bucket: 'kindWeights',
      key,
      display,
      learned: rawVal,
      suggestedWeight: positive ? 2 : -2,
      reason: positive ? `You've consistently engaged with ${display}` : `You've been dialing down ${display}`,
    });
  }

  for (const [srcKey, stat] of Object.entries(profile.sourceStats ?? {})) {
    if (!srcKey || (profile.sourceWeights?.[srcKey] ?? 0) !== 0) continue;
    const { a, b } = decayedSourceStat(stat, now);
    if (a + b < 7) continue;
    const mean = a / (a + b);
    if (mean < 0.72 && mean > 0.28) continue;
    const positive = mean >= 0.72;
    const display = formatFeedSourceKeyLabel(srcKey);
    const learned = Math.round((mean - 0.5) * 4 * 100) / 100;
    out.push({
      bucket: 'sourceWeights',
      key: srcKey,
      display,
      learned,
      suggestedWeight: positive ? 2 : -2,
      reason: positive ? `You frequently read ${display}` : `You usually skip ${display}`,
    });
  }

  out.sort((a, b) => Math.abs(b.learned) - Math.abs(a.learned) || a.bucket.localeCompare(b.bucket) || a.key.localeCompare(b.key));
  return (opts.allow ? out.filter(opts.allow) : out).slice(0, 4);
}

// Strictly exclusive high-frequency Traditional vs Simplified distinguishing Hanzi sets.
const TRADITIONAL_ONLY_HAN = new Set(
  '這為說時會來國學對點體經發現車門開問關無與從實進還後裡給讓應當網電廣臺灣機過動買賣話讀寫記聽見長萬兩書專區討論報聞標題圖連結評覆網轉關薦遊電樂資價漲業個們麼沒產數據設計華軟樣種場總認變聯際運億錢',
);
const SIMPLIFIED_ONLY_HAN = new Set(
  '这为说时会来国学对点体经发现车门开问关无与从实进还后里给让应当网电广台湾机过动买卖话读写记听见长万两书专区讨论报闻标题图连结评复转荐游乐资价涨业个们么没产数据设计华软样种场总认变联际运亿钱',
);
const STRIP_URL_RE = /https?:\/\/\S+/gi;

/**
 * Lightweight deterministic script/platform detector for auto-matching a feed post's summary language.
 * Returns a canonical BCP-47 code (`'zh-Hant'`, `'zh-Hans'`, `'ja'`, `'ko'`) for CJK/platform-native posts,
 * or `null` for Latin/other posts so callers fall back to browser/account language.
 */
export function detectFeedPostLang(input: {
  platform?: string | null;
  title?: string | null;
  text?: string | null;
  url?: string | null;
  browserLang?: string | null;
}): string | null {
  const platform = (input.platform ?? '').toLowerCase();
  if (platform === 'ptt' || platform === 'dcard') return 'zh-Hant';

  const sample = `${input.title ?? ''} ${(input.text ?? '').slice(0, 600)}`.replace(STRIP_URL_RE, ' ');
  let kana = 0;
  let hangul = 0;
  let han = 0;
  let trad = 0;
  let simp = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if ((code >= 0x3040 && code <= 0x309f) || (code >= 0x30a0 && code <= 0x30ff)) {
      kana++;
    } else if (code >= 0xac00 && code <= 0xd7af) {
      hangul++;
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      han++;
      const ch = sample[i]!;
      const isT = TRADITIONAL_ONLY_HAN.has(ch);
      const isS = SIMPLIFIED_ONLY_HAN.has(ch);
      if (isT && !isS) trad++;
      else if (isS && !isT) simp++;
    }
  }
  if (kana >= 3) return 'ja';
  if (hangul >= 3) return 'ko';
  if (han >= 4) {
    if (simp > trad) return 'zh-Hans';
    if (trad > simp) return 'zh-Hant';
    if (input.url) {
      try {
        const host = new URL(input.url).hostname.toLowerCase();
        if (host.endsWith('.cn')) return 'zh-Hans';
        if (host.endsWith('.tw') || host.endsWith('.hk') || host.endsWith('.mo')) return 'zh-Hant';
      } catch {
        // Ignore malformed URLs.
      }
    }
    const browser = canonicalFeedLang(input.browserLang);
    if (browser === 'zh-Hans') return 'zh-Hans';
    return 'zh-Hant';
  }
  return null;
}

/**
 * Resolves the canonical BCP-47 target language for summarizing a single feed post:
 * 1. Explicit per-Space `summaryLang` (`'zh-Hant'`, `'en'`, `'ja'`, ...) always wins.
 * 2. Per-Space `summaryLang === 'auto'` matches the post's own language/script (overriding `profileLang`).
 * 3. Account-level `profileLang` applies when the Space didn't override.
 * 4. Smart auto fallback: PTT/Dcard -> `'zh-Hant'`, CJK script detection -> `'zh-Hant'`/`'zh-Hans'`/`'ja'`/`'ko'`,
 *    otherwise `browserLang` or `fallback` (`'en'`).
 */
export function resolveFeedCardSummaryLang(opts: {
  spaceSummaryLang?: string | null;
  profileLang?: string | null;
  browserLang?: string | null;
  platform?: string | null;
  title?: string | null;
  text?: string | null;
  url?: string | null;
  fallback?: string;
}): string {
  const fallback = canonicalFeedLang(opts.fallback) || 'en';
  const spaceLang = canonicalFeedLang(opts.spaceSummaryLang);
  if (spaceLang && spaceLang !== FEED_SUMMARY_LANG_AUTO) return spaceLang;

  const browser = canonicalFeedLang(opts.browserLang);
  const browserExplicit = browser && browser !== FEED_SUMMARY_LANG_AUTO ? browser : '';

  if (spaceLang === FEED_SUMMARY_LANG_AUTO) {
    return (
      detectFeedPostLang({
        platform: opts.platform,
        title: opts.title,
        text: opts.text,
        url: opts.url,
        browserLang: browserExplicit,
      }) ||
      browserExplicit ||
      fallback
    );
  }

  const profileLang = canonicalFeedLang(opts.profileLang);
  if (profileLang && profileLang !== FEED_SUMMARY_LANG_AUTO) return profileLang;

  return (
    detectFeedPostLang({
      platform: opts.platform,
      title: opts.title,
      text: opts.text,
      url: opts.url,
      browserLang: browserExplicit,
    }) ||
    browserExplicit ||
    fallback
  );
}

/**
 * Resolves a Feed Space's default summary language (used for Space-level briefings, Ask My Feed, cache keying,
 * and displaying the effective language in Space Settings).
 */
export function resolveFeedSpaceDefaultLang(opts: {
  spaceSummaryLang?: string | null;
  profileLang?: string | null;
  browserLang?: string | null;
  platforms?: readonly (string | null | undefined)[];
  fallback?: string;
}): string {
  const fallback = canonicalFeedLang(opts.fallback) || 'en';
  const spaceLang = canonicalFeedLang(opts.spaceSummaryLang);
  if (spaceLang && spaceLang !== FEED_SUMMARY_LANG_AUTO) return spaceLang;

  if (spaceLang !== FEED_SUMMARY_LANG_AUTO) {
    const profileLang = canonicalFeedLang(opts.profileLang);
    if (profileLang && profileLang !== FEED_SUMMARY_LANG_AUTO) return profileLang;
  }

  const platforms = (opts.platforms ?? []).map((p) => (p ?? '').toLowerCase()).filter(Boolean);
  if (platforms.length > 0 && platforms.every((p) => p === 'ptt' || p === 'dcard')) {
    return 'zh-Hant';
  }
  const browser = canonicalFeedLang(opts.browserLang);
  if (browser && browser !== FEED_SUMMARY_LANG_AUTO) return browser;
  return fallback;
}
