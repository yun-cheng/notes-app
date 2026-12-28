import { decodeEmbedding, cosineSimilarity, quantizeEmbedding } from './photoVision';
import { DCARD_FORUM_PRESETS, dcardForumDisplayName, normalizeDcardForumAlias, parseDcardPostUrl } from './dcardParser';
import { isFeedPlatform } from './feedParser';
import type { CardFeedSource, NoteCard, TodoCard } from './types';

/**
 * Adaptive Personal Feed Engine domain math (pure, zero-dependency, deterministic):
 * - Board/source-normalized engagement velocity (time-decayed gravity normalized per board/source)
 * - Beta-Bernoulli Thompson/UCB board & source bandit with smooth exponential decay
 * - Bilingual (CJK + English) title/entity keyword extraction & online weight updates
 * - Int8 BGE-M3 semantic centroid blending & cosine affinity scoring
 * - Rolling daily reading-budget tracker & pace adaptation
 * - Unfollowed-board discovery matching learned keywords/labels & public post embeddings
 * - Adaptive backend cron polling interval computation
 */

export interface FeedSourceStat {
  /** Positive pseudo-count (reads, likes, pins, saves, dwell). Prior = 2. */
  a: number;
  /** Negative pseudo-count (skips, downvotes, dismisses). Prior = 2. */
  b: number;
  /** Epoch ms of most recent update (for smooth time decay). */
  seenAt: number;
}

export interface FeedReadingBudget {
  /** Rolling 7-day EMA of feed posts opened/read per local day. */
  emaDailyReads: number;
  /** Most recent local calendar day (`YYYY-MM-DD`). */
  todayDay: string;
  /** Posts opened/read so far on `todayDay`. */
  todayReads: number;
}

export interface FeedPublicPreviewItem {
  urlHash: string;
  platform: string;
  sourceKey: string;
  title: string;
  url: string;
  author: string;
  pushLabel: string;
  pushScore: number | null;
  commentCount: number | null;
  publishedAt: number;
  embedding?: string;
}

export interface FeedBoardDiscovery {
  board: string;
  sourceKey: string;
  label: string;
  reason: string;
  score: number;
  samplePosts: { title: string; url: string; author: string; pushLabel: string; publishedAt: number }[];
}

export const DEFAULT_FEED_READING_BUDGET: FeedReadingBudget = {
  emaDailyReads: 0,
  todayDay: '',
  todayReads: 0,
};

const BANDIT_PRIOR_A = 2;
const BANDIT_PRIOR_B = 2;
const MAX_SOURCE_STATS = 60;
const MAX_LEARNED_KEYWORDS = 100;
const DAY_MS = 86_400_000;

/** Canonical lowercase source/board key (`ptt:soft_job`, `reddit:rust`, `rss:stratechery.com`, `instagram`). */
export function feedSourceKey(feed: CardFeedSource | undefined | null): string {
  if (!feed) return '';
  const platform = isFeedPlatform(feed.platform) ? feed.platform : 'web';
  if (platform === 'ptt') {
    const board = (feed.pttBoard ?? '').trim().toLowerCase();
    if (board) return `ptt:${board}`;
    const m = (feed.url ?? '').match(/\/bbs\/([A-Za-z0-9_.-]+)\//i);
    if (m?.[1]) return `ptt:${m[1].toLowerCase()}`;
    return 'ptt';
  }
  if (platform === 'dcard') {
    const forum = normalizeDcardForumAlias(feed.dcardForum) ?? parseDcardPostUrl(feed.url)?.forum;
    if (forum) return `dcard:${forum}`;
    return 'dcard';
  }
  if (platform === 'reddit') {
    const raw = (feed.source ?? '').trim();
    const mSrc = raw.match(/^r\/([A-Za-z0-9_]+)$/i);
    if (mSrc?.[1]) return `reddit:${mSrc[1].toLowerCase()}`;
    const mUrl = (feed.url ?? '').match(/\/r\/([A-Za-z0-9_]+)/i);
    if (mUrl?.[1]) return `reddit:${mUrl[1].toLowerCase()}`;
    return 'reddit';
  }
  if (platform === 'instagram' || platform === 'threads' || platform === 'x' || platform === 'facebook') {
    return platform;
  }
  if (feed.url) {
    try {
      const host = new URL(feed.url).hostname.replace(/^www\./i, '').toLowerCase();
      if (host) return `${platform}:${host.slice(0, 48)}`;
    } catch {
      // Fall through to source/platform.
    }
  }
  const src = (feed.source ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 48);
  return src ? `${platform}:${src}` : platform;
}

/** Formats a canonical sourceKey into a concise user-facing label (`ptt:soft_job` -> `PTT Soft_Job`). */
export function formatFeedSourceKeyLabel(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.startsWith('ptt:')) {
    const board = k.slice(4);
    const known = PTT_BOARD_TOPIC_PROFILES.find((p) => p.board.toLowerCase() === board);
    return `PTT ${known ? known.board : board}`;
  }
  if (k.startsWith('dcard:')) {
    const alias = k.slice(6);
    return `Dcard ${dcardForumDisplayName(alias) || alias}`;
  }
  if (k === 'dcard') return 'Dcard';
  if (k.startsWith('reddit:')) return `r/${k.slice(7)}`;
  if (k.startsWith('rss:') || k.startsWith('web:')) return k.slice(k.indexOf(':') + 1);
  if (k.startsWith('youtube:')) return `YouTube · ${k.slice(8)}`;
  if (k === 'x') return 'X';
  if (k === 'ptt') return 'PTT';
  return k.charAt(0).toUpperCase() + k.slice(1);
}

/** Sanitizes a `sourceKey` for weight/stat maps. */
export function normalizeSourceKey(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 64);
  if (!clean) return '';
  return clean;
}

/** Sanitizes persisted per-source Beta-Bernoulli bandit stats. */
export function sanitizeSourceStats(raw: unknown): Record<string, FeedSourceStat> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: [string, FeedSourceStat][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = normalizeSourceKey(k);
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const a = typeof obj.a === 'number' && Number.isFinite(obj.a) ? Math.max(0.5, Math.min(200, Math.round(obj.a * 100) / 100)) : BANDIT_PRIOR_A;
    const b = typeof obj.b === 'number' && Number.isFinite(obj.b) ? Math.max(0.5, Math.min(200, Math.round(obj.b * 100) / 100)) : BANDIT_PRIOR_B;
    const seenAt = typeof obj.seenAt === 'number' && Number.isFinite(obj.seenAt) && obj.seenAt > 0 ? Math.floor(obj.seenAt) : 0;
    entries.push([key, { a, b, seenAt }]);
  }
  entries.sort((x, y) => y[1].seenAt - x[1].seenAt || y[1].a + y[1].b - (x[1].a + x[1].b) || x[0].localeCompare(y[0]));
  return Object.fromEntries(entries.slice(0, MAX_SOURCE_STATS));
}

/** Sanitizes persisted `FeedReadingBudget`. */
export function sanitizeReadingBudget(raw: unknown): FeedReadingBudget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_FEED_READING_BUDGET };
  const obj = raw as Record<string, unknown>;
  const ema =
    typeof obj.emaDailyReads === 'number' && Number.isFinite(obj.emaDailyReads)
      ? Math.max(0, Math.min(500, Math.round(obj.emaDailyReads * 10) / 10))
      : 0;
  const todayDay = typeof obj.todayDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.todayDay) ? obj.todayDay : '';
  const todayReads =
    typeof obj.todayReads === 'number' && Number.isFinite(obj.todayReads)
      ? Math.max(0, Math.min(1000, Math.floor(obj.todayReads)))
      : 0;
  return { emaDailyReads: ema, todayDay, todayReads };
}

// ── 1. Board/source-normalized engagement velocity ───────────────────────────

/** Fallback median velocity priors (engagement / (ageHours + 2)^1.45) for popular boards before pool has >= 3 posts. */
const SOURCE_VELOCITY_PRIORS: Record<string, number> = {
  'ptt:gossiping': 4.8,
  'ptt:stock': 3.6,
  'ptt:baseball': 3.8,
  'ptt:nba': 3.4,
  'ptt:c_chat': 2.6,
  'ptt:beauty': 2.4,
  'ptt:lifeismoney': 2.2,
  'ptt:mobilecomm': 1.8,
  'ptt:soft_job': 1.4,
  'ptt:tech_job': 1.6,
  'ptt:japan_travel': 1.3,
  'ptt:home-sale': 1.5,
  ...Object.fromEntries(DCARD_FORUM_PRESETS.map((p) => [`dcard:${p.alias}`, p.priorVelocity])),
};

/** Extracts a comparable engagement count from feed metadata, or `null` if the source does not report engagement. */
export function computeRawEngagement(feed: CardFeedSource | undefined | null): number | null {
  if (!feed) return null;
  if (feed.platform === 'dcard') {
    const hasLikes = typeof feed.dcardLikeCount === 'number' && Number.isFinite(feed.dcardLikeCount);
    const hasComments = typeof feed.dcardCommentCount === 'number' && Number.isFinite(feed.dcardCommentCount);
    const hasCollections = typeof feed.dcardCollectionCount === 'number' && Number.isFinite(feed.dcardCollectionCount);
    const hasImpressions =
      typeof feed.dcardImpressions === 'number' && Number.isFinite(feed.dcardImpressions) && feed.dcardImpressions >= 5_000;
    if (!hasLikes && !hasComments && !hasCollections && !hasImpressions) return null;
    const likes = hasLikes ? Math.max(0, feed.dcardLikeCount!) : 0;
    const comments = hasComments ? Math.max(0, feed.dcardCommentCount!) : 0;
    const collections = hasCollections ? Math.max(0, feed.dcardCollectionCount!) : 0;
    // Smooth continuous log-scale reach contribution starting at 0 for 5k views (100k -> +42, 1M -> +74),
    // so viral reach contributes without discontinuous cliffs or drowning out explicit likes/comments/saves.
    const impressionBonus = hasImpressions
      ? Math.min(95, Math.max(0, Math.log10(feed.dcardImpressions! / 5_000) * 32))
      : 0;
    // Dcard likes are more abundant than PTT pushes; weight comments and bookmarks (收藏) higher for active/high-value signal.
    return Math.max(0, likes * 0.6 + comments * 0.9 + collections * 1.1 + impressionBonus);
  }
  const hasPush = typeof feed.pttPushScore === 'number' && Number.isFinite(feed.pttPushScore);
  const hasComments = typeof feed.pttCommentCount === 'number' && Number.isFinite(feed.pttCommentCount);
  const label = (feed.pttPushLabel ?? '').trim();
  if (!hasPush && !hasComments && !label) return null;

  let push = hasPush ? feed.pttPushScore! : 0;
  if (!hasPush && label) {
    if (label === '爆') push = 100;
    else if (/^\d+$/.test(label)) push = Number(label);
    else if (/^X(\d|X)$/i.test(label)) push = label.toUpperCase() === 'XX' ? -100 : -Number(label[1]) * 10;
    else if (!hasComments) return null;
  }
  const comments = hasComments ? Math.max(0, feed.pttCommentCount!) : Math.max(0, push);
  // Heavily booed posts (net push <= -10) stay negative so velocity never promotes flamebait.
  if (push <= -10) return push;
  // Blend net pushes and total discussion volume (comments capture active debates even with arrows).
  return Math.max(0, push * 0.75 + comments * 0.45);
}

/** Hacker-News-style time-decayed engagement velocity: 30 comments in 5 min >> 30 comments in 5 days. */
export function computePostVelocity(engagement: number, ageMs: number): number {
  if (!Number.isFinite(engagement) || !Number.isFinite(ageMs)) return 0;
  const ageHours = Math.max(0, ageMs) / 3_600_000;
  const denom = Math.pow(ageHours + 2, 1.45);
  if (engagement < 0) return engagement / denom;
  return (engagement + 1) / denom;
}

/** Builds per-source baseline velocities (median of positive-engagement posts in the pool, falling back to board priors). */
export function buildSourceVelocityBaselines(cards: readonly (NoteCard | TodoCard)[], now: number): Map<string, number> {
  const buckets = new Map<string, number[]>();
  for (const card of cards) {
    if (!card.feed || card.deleted || card.archived || card.template) continue;
    const eng = computeRawEngagement(card.feed);
    if (eng === null || eng < 0) continue;
    const key = feedSourceKey(card.feed);
    if (!key) continue;
    const ageMs = Math.max(0, now - (Number.isFinite(card.createdAt) ? card.createdAt : now));
    const v = computePostVelocity(eng, ageMs);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(v);
  }
  const baselines = new Map<string, number>();
  for (const [key, list] of buckets) {
    const prior = SOURCE_VELOCITY_PRIORS[key] ?? 2.0;
    if (list.length < 3) {
      baselines.set(key, prior);
      continue;
    }
    list.sort((a, b) => a - b);
    const mid = list[Math.floor(list.length / 2)];
    // Blend pool median with board prior smoothly so small pools stay well-calibrated.
    const weight = Math.min(0.8, list.length / 10);
    baselines.set(key, Math.max(0.35, mid * weight + prior * (1 - weight)));
  }
  return baselines;
}

/** Scores how fast a post is gaining engagement relative to its own board/source baseline (`-8`..`+20`). */
export function scoreVelocityBoost(
  card: NoteCard | TodoCard,
  baselines: ReadonlyMap<string, number> | undefined,
  now: number,
): { delta: number; reason: string | null } {
  const eng = computeRawEngagement(card.feed);
  if (eng === null) return { delta: 0, reason: null };
  const ageMs = Math.max(0, now - (Number.isFinite(card.createdAt) ? card.createdAt : now));
  const v = computePostVelocity(eng, ageMs);
  if (eng <= -10) {
    const penalty = Math.max(-8, Math.round(eng / 10));
    return { delta: penalty, reason: penalty <= -3 ? 'Heavily downvoted on source' : null };
  }
  const key = feedSourceKey(card.feed);
  const baseline = baselines?.get(key) ?? SOURCE_VELOCITY_PRIORS[key] ?? 2.0;
  const ratio = v / Math.max(0.25, baseline);
  // log2(ratio): 1x baseline -> 0, 2x -> +7.5, 4x -> +15, 8x -> +20 (capped).
  const rawDelta = Math.log2(Math.max(0.25, ratio)) * 7.5;
  const delta = Math.round(Math.max(-3, Math.min(20, rawDelta)));
  if (delta >= 7) {
    const board =
      card.feed?.pttBoard?.trim() ||
      (card.feed?.platform === 'dcard'
        ? dcardForumDisplayName(card.feed.dcardForum, card.feed.dcardForumName)
        : '');
    return {
      delta,
      reason: board ? `Fast rising in ${board}` : 'Fast rising',
    };
  }
  if (delta >= 3) {
    return { delta, reason: 'Heating up' };
  }
  return { delta, reason: null };
}

// ── 2. Per-user Beta-Bernoulli Board & Source Bandit ────────────────────────

/** Decays a bandit stat smoothly toward the neutral `(2, 2)` prior based on elapsed days (30-day half-life). */
export function decayedSourceStat(stat: FeedSourceStat, now: number): { a: number; b: number } {
  const elapsedDays = stat.seenAt > 0 ? Math.max(0, (now - stat.seenAt) / DAY_MS) : 0;
  const decay = elapsedDays > 0 ? Math.pow(0.5, elapsedDays / 30) : 1;
  return {
    a: BANDIT_PRIOR_A + (stat.a - BANDIT_PRIOR_A) * decay,
    b: BANDIT_PRIOR_B + (stat.b - BANDIT_PRIOR_B) * decay,
  };
}

/** What was learned about each board, from -2 to 2, as Feed algorithm's chips show it. Those that say too little are left out. */
export function learnedSourceScores(stats: Record<string, FeedSourceStat>, now: number): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const [key, stat] of Object.entries(stats)) {
    const { a, b } = decayedSourceStat(stat, now);
    if (a + b <= 4.2) continue;
    const score = Math.round((a / (a + b) - 0.5) * 4 * 100) / 100;
    if (Math.abs(score) >= 0.08) scores[key] = score;
  }
  return scores;
}

/** Updates a user's per-source Beta-Bernoulli bandit stats after a positive (`delta > 0`) or negative (`delta < 0`) signal. */
export function updateSourceBandit(
  stats: Record<string, FeedSourceStat>,
  sourceKey: string,
  delta: number,
  now: number,
  opts: { reverse?: boolean } = {},
): Record<string, FeedSourceStat> {
  const key = normalizeSourceKey(sourceKey);
  if (!key || !Number.isFinite(delta) || Math.abs(delta) < 0.01) return stats;
  const prev = stats[key] ?? { a: BANDIT_PRIOR_A, b: BANDIT_PRIOR_B, seenAt: now };
  const dec = opts.reverse ? { a: prev.a, b: prev.b } : decayedSourceStat(prev, now);
  // Cap total pseudo-count around 60 so long-time users can still shift preferences rapidly.
  const total = dec.a + dec.b;
  const shrink = total > 60 ? 60 / total : 1;
  let a = BANDIT_PRIOR_A + (dec.a - BANDIT_PRIOR_A) * shrink;
  let b = BANDIT_PRIOR_B + (dec.b - BANDIT_PRIOR_B) * shrink;

  if (opts.reverse) {
    // Undoing a prior vote subtracts from the side that was previously bumped, never penalizing the opposite side.
    if (delta < 0) a = Math.max(BANDIT_PRIOR_A, a - Math.min(2.0, Math.abs(delta) * 2.2));
    else b = Math.max(BANDIT_PRIOR_B, b - Math.min(2.0, delta * 2.0));
  } else if (delta > 0) {
    a += Math.min(2.0, delta * 2.2);
  } else {
    b += Math.min(2.0, Math.abs(delta) * 2.0);
  }
  const next: Record<string, FeedSourceStat> = {
    ...stats,
    [key]: {
      a: Math.round(Math.max(0.5, Math.min(200, a)) * 100) / 100,
      b: Math.round(Math.max(0.5, Math.min(200, b)) * 100) / 100,
      seenAt: now,
    },
  };
  return sanitizeSourceStats(next);
}

/**
 * Scores a post's source/board using explicit override + Beta-Bernoulli posterior mean + bounded UCB exploration bonus.
 * Positive engagement lifts a board quickly; repeated skips gently cool it down; rarely seen boards get a mild exploration lift.
 */
export function scoreSourceBandit(
  sourceKey: string,
  stats: Record<string, FeedSourceStat>,
  explicitWeights: Record<string, number>,
  now: number,
): { delta: number; reason: string | null } {
  const key = normalizeSourceKey(sourceKey);
  if (!key) return { delta: 0, reason: null };

  const explicit = explicitWeights[key] ?? 0;
  const explicitDelta = explicit * 12;

  const stat = stats[key];
  let banditDelta = 0;
  let affinity = 0;
  if (stat) {
    const { a, b } = decayedSourceStat(stat, now);
    const total = a + b;
    const mean = a / total; // 0..1, 0.5 is neutral
    // Posterior affinity centered at 0.5 -> [-13, +13].
    affinity = (mean - 0.5) * 26;
    // Mild UCB-style exploration bonus for boards with sparse observations when not explicitly muted.
    const ucb = explicit < 0 ? 0 : Math.min(4, Math.sqrt(1.5 / Math.max(4, total)) * 3.0) * (mean >= 0.45 ? 1 : 0);
    banditDelta = Math.max(-13, Math.min(15, affinity + ucb));
  }

  const totalDelta = Math.round(Math.max(-36, Math.min(36, explicitDelta + banditDelta)));
  if (Math.abs(totalDelta) < 2) return { delta: 0, reason: null };
  const label = formatFeedSourceKeyLabel(key);
  if (explicit !== 0) {
    return { delta: totalDelta, reason: explicit > 0 ? `Boosted ${label}` : `Dialed down ${label}` };
  }
  if (totalDelta > 0) {
    return { delta: totalDelta, reason: affinity >= 2 ? `You often read ${label}` : `Exploring ${label}` };
  }
  return { delta: totalDelta, reason: `Less engaged with ${label}` };
}

// ── 3. Bilingual CJK + English keyword extraction & learning ────────────────

const KEYWORD_STOPWORDS = new Set([
  // English (2+ letter common words)
  'in', 'on', 'to', 'of', 'is', 'it', 'at', 'by', 'as', 'an', 'be', 'do', 'we', 'he', 'my', 'so',
  'up', 'no', 'or', 'if', 'us', 'am', 'me', 'go', 'hi', 'ok',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'has', 'had', 'are', 'was', 'were',
  'will', 'would', 'could', 'should', 'about', 'into', 'over', 'after', 'before', 'what', 'when',
  'where', 'which', 'who', 'why', 'how', 'your', 'our', 'their', 'they', 'them', 'you', 'not',
  'but', 'out', 'all', 'any', 'can', 'just', 'new', 'more', 'most', 'some', 'very', 'than', 'then',
  'now', 'here', 'there', 'also', 'only', 'like', 'make', 'made', 'get', 'got', 'one', 'two', 'first',
  'https', 'http', 'www', 'com', 'html', 're', 'fw', 'fwd', 'ptt', 'dcard',
  // Traditional Chinese common fillers / PTT & Dcard boilerplate
  '請問', '大家', '可以', '什麼', '怎麼', '為什麼', '這樣', '這個', '那個', '不是', '沒有', '真的',
  '現在', '今天', '昨天', '明天', '一下', '一個', '一樣', '覺得', '應該', '還是', '因為', '所以',
  '但是', '如果', '已經', '開始', '出來', '問題', '分享', '心得', '新聞', '問卦', '請益', '情報',
  '討論', '閒聊', '公告', '爆卦', '求助', '推薦', '八卦', '台灣', '台北', '網友', '鄉民', '是不是',
  '低卡', '卡友', '原po', '微西斯', '黑特', '發問', '二更', '三更',
]);

const SHORT_ASCII_ALLOWLIST = new Set([
  'ai', 'ml', 'js', 'ts', 'ui', 'ux', 'db', 'os', 'vr', 'ar', '3d', '5g', 'ev', 'c#', 'ci', 'cd', 'qa', 'ip', 'pr',
]);

const PTT_TITLE_BRACKET_RE = /^(?:\[[^\[\]]{1,12}\]\s*)+/;
const URL_RE = /https?:\/\/\S+/gi;
const ENGLISH_TOKEN_RE = /(?:[a-z][a-z0-9_+#.-]{1,23}|\d+[a-z][a-z0-9_-]{0,12})/gi;
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
const HAS_CJK_RE = /[\u4e00-\u9fff]/;

/** Normalizes a learned keyword key (`" TSMC "` -> `"tsmc"`, `"台積電"` -> `"台積電"`). */
export function normalizeFeedKeyword(raw: string): string {
  const clean = raw.trim().replace(/^[#@]+/, '').replace(/\s+/g, ' ').toLowerCase().slice(0, 28);
  if (!clean || clean.length < 2) return '';
  if (/^\d+$/.test(clean) || KEYWORD_STOPWORDS.has(clean)) return '';
  // Require length >= 3 for plain ASCII tokens unless in our explicit tech acronym allowlist.
  if (/^[\x00-\x7f]+$/.test(clean) && clean.length === 2 && !SHORT_ASCII_ALLOWLIST.has(clean)) return '';
  return clean;
}

/**
 * Extracts up to 10 high-signal bilingual keywords from a post's title, AI entities, and AI labels.
 * Works 100% locally even before Gemma 4 enrichment or BGE-M3 embeddings run.
 */
export function extractFeedKeywords(
  title: string | undefined | null,
  entities: readonly string[] = [],
  labels: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const k = normalizeFeedKeyword(raw);
    if (!k || seen.has(k) || out.length >= 10) return;
    seen.add(k);
    out.push(k);
  };

  // Prioritize structured entities and labels first when available.
  for (const ent of entities) add(ent);
  for (const lbl of labels) add(lbl);

  const cleanTitle = (title ?? '')
    .trim()
    .replace(/^(?:(?:Re|Fw|Fwd):\s*)+/i, '')
    .replace(PTT_TITLE_BRACKET_RE, '')
    .replace(URL_RE, ' ')
    .trim();
  if (!cleanTitle) return out;

  for (const m of cleanTitle.matchAll(ENGLISH_TOKEN_RE)) {
    const tok = m[0].replace(/[._-]+$/, '');
    if (tok.length >= 2) add(tok);
  }

  for (const m of cleanTitle.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length <= 4) {
      add(run);
    } else {
      // For longer Chinese title phrases without spaces, extract leading 2-char and 3-char terms plus trailing 2-char noun.
      add(run.slice(0, 3));
      add(run.slice(0, 2));
      add(run.slice(-2));
    }
  }

  return out;
}

/** Updates a user's `learnedKeywords` map in `[-2, +2]` with smooth decay and cap at 100 terms. */
export function updateLearnedKeywords(
  current: Record<string, number>,
  keywords: readonly string[],
  delta: number,
  opts: { skipDecay?: boolean } = {},
): Record<string, number> {
  if (!keywords.length || !Number.isFinite(delta) || Math.abs(delta) < 0.001) return current;
  const next: Record<string, number> = {};
  const decay = opts.skipDecay ? 1 : 0.985;
  for (const [k, v] of Object.entries(current)) {
    const decayed = Math.round(v * decay * 100) / 100;
    if (Math.abs(decayed) >= 0.05) next[k] = decayed;
  }
  const seen = new Set<string>();
  for (const raw of keywords) {
    const key = normalizeFeedKeyword(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const cur = next[key] ?? 0;
    const updated = Math.round(Math.max(-2, Math.min(2, cur + delta * 0.65)) * 100) / 100;
    if (Math.abs(updated) >= 0.05) next[key] = updated;
    else delete next[key];
  }
  const entries = Object.entries(next).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, MAX_LEARNED_KEYWORDS));
}

/** Scores a post against a user's learned title/entity keywords (`-14`..`+18`). */
export function scoreKeywordAffinity(
  title: string,
  entities: readonly string[],
  labels: readonly string[],
  learnedKeywords: Record<string, number>,
): { delta: number; reason: string | null } {
  if (!learnedKeywords || !Object.keys(learnedKeywords).length) return { delta: 0, reason: null };
  const extracted = extractFeedKeywords(title, entities, labels);
  if (!extracted.length) return { delta: 0, reason: null };

  let sum = 0;
  let bestDelta = 0;
  let bestWord = '';
  for (const kw of extracted) {
    const w = learnedKeywords[kw];
    if (!w) continue;
    const d = w * 9;
    sum += d;
    if (Math.abs(d) > Math.abs(bestDelta)) {
      bestDelta = d;
      bestWord = kw;
    }
  }
  const delta = Math.round(Math.max(-14, Math.min(18, sum)));
  if (Math.abs(delta) < 2 || !bestWord) return { delta: 0, reason: null };
  return {
    delta,
    reason: delta > 0 ? `Matches "${bestWord}" you read` : `Often skipped "${bestWord}"`,
  };
}

// ── 4. BGE-M3 Semantic Centroid Blending & Affinity ─────────────────────────

/**
 * Updates a user's L2-normalized Int8 taste centroid (`posVec` or `negVec`) via exponential moving average.
 * Returns the new compact base64 Int8 vector (~1.36 KB for 1024-dim BGE-M3).
 */
export function blendTasteCentroid(
  currentB64: string | undefined | null,
  itemB64: string | undefined | null,
  learningRate = 0.22,
): string {
  const item = decodeEmbedding(itemB64);
  if (!item) return currentB64 ?? '';
  const cur = decodeEmbedding(currentB64);
  if (!cur || cur.length !== item.length) {
    return itemB64 ?? '';
  }

  const safeLr = Number.isFinite(learningRate) ? learningRate : 0.22;
  const lr = Math.max(0.05, Math.min(0.6, safeLr));
  const keep = 1 - lr;
  // Normalize both Int8 vectors to unit length before blending so differing quantization scales stay balanced.
  let normCur = 0;
  let normItem = 0;
  for (let i = 0; i < cur.length; i++) {
    normCur += cur[i] * cur[i];
    normItem += item[i] * item[i];
  }
  const invCur = normCur > 0 ? 1 / Math.sqrt(normCur) : 0;
  const invItem = normItem > 0 ? 1 / Math.sqrt(normItem) : 0;
  if (invItem === 0) return currentB64 ?? '';
  if (invCur === 0) return itemB64 ?? '';

  const blended = new Array<number>(cur.length);
  for (let i = 0; i < cur.length; i++) {
    blended[i] = keep * (cur[i] * invCur) + lr * (item[i] * invItem);
  }
  return quantizeEmbedding(blended) ?? (currentB64 ?? '');
}

/**
 * Scores a post's semantic similarity against the user's positive and negative BGE-M3 taste centroids (`-16`..`+20`).
 * BGE-M3 cosine similarity for unrelated multilingual texts typically sits around ~0.35–0.44;
 * related posts sit at ~0.55–0.78.
 */
export function scoreSemanticAffinity(
  cardVec: Int8Array | null | undefined,
  posVec: Int8Array | null | undefined,
  negVec: Int8Array | null | undefined,
): { delta: number; reason: string | null } {
  if (!cardVec || (!posVec && !negVec)) return { delta: 0, reason: null };
  const simPos = posVec && posVec.length === cardVec.length ? cosineSimilarity(cardVec, posVec) : null;
  const simNeg = negVec && negVec.length === cardVec.length ? cosineSimilarity(cardVec, negVec) : null;

  let raw = 0;
  if (simPos !== null && simNeg !== null) {
    // Contrastive signal: how much closer to liked topics than disliked topics.
    raw = (simPos - simNeg) * 58 + (simPos - 0.48) * 18;
  } else if (simPos !== null) {
    raw = (simPos - 0.46) * 55;
  } else if (simNeg !== null) {
    raw = -(simNeg - 0.46) * 52;
  }

  const delta = Math.round(Math.max(-16, Math.min(20, raw)));
  if (Math.abs(delta) < 3) return { delta: 0, reason: null };
  return {
    delta,
    reason: delta > 0 ? 'Semantically similar to posts you read' : 'Similar to posts you skipped',
  };
}

// ── 5. Daily Reading Budget & Pace Adaptation ───────────────────────────────

/** Updates the user's rolling 7-day EMA daily reading count when they open/read a feed post. */
export function recordDailyRead(budget: FeedReadingBudget, localDay: string): FeedReadingBudget {
  if (!localDay || !/^\d{4}-\d{2}-\d{2}$/.test(localDay)) return budget;
  if (!budget.todayDay) {
    return { emaDailyReads: 0, todayDay: localDay, todayReads: 1 };
  }
  const prevMs = Date.parse(`${budget.todayDay}T00:00:00Z`);
  const nextMs = Date.parse(`${localDay}T00:00:00Z`);
  // Same day or backward timezone shift: increment today's counter without double-folding EMA.
  if (budget.todayDay === localDay || (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs <= prevMs)) {
    return {
      emaDailyReads: budget.emaDailyReads,
      todayDay: budget.todayDay,
      todayReads: Math.min(1000, budget.todayReads + 1),
    };
  }
  // Forward day rollover: fold previous day's total into the 7-day EMA once (accounting for idle gaps smoothly).
  const dayGap = Number.isFinite(prevMs) && Number.isFinite(nextMs) ? Math.max(1, Math.min(14, Math.round((nextMs - prevMs) / DAY_MS))) : 1;
  let ema = budget.emaDailyReads > 0 ? budget.emaDailyReads * 0.75 + budget.todayReads * 0.25 : budget.todayReads;
  for (let i = 1; i < dayGap; i++) {
    ema *= 0.82;
  }
  return {
    emaDailyReads: Math.max(0.5, Math.round(ema * 10) / 10),
    todayDay: localDay,
    todayReads: 1,
  };
}

export interface AdaptiveReadingPace {
  pace: 'light' | 'steady' | 'avid';
  dailyReads: number;
  recommendedSerendipity: number;
}

/** Translates a user's daily reading budget into digest exploration share. */
export function computeAdaptiveReadingPace(budget: FeedReadingBudget): AdaptiveReadingPace {
  const effective =
    budget.emaDailyReads > 0
      ? Math.max(budget.emaDailyReads, budget.emaDailyReads * 0.75 + budget.todayReads * 0.25)
      : budget.todayReads;
  const daily = Math.round(effective);
  if (daily <= 10) {
    return { pace: 'light', dailyReads: daily, recommendedSerendipity: 0.12 };
  }
  if (daily <= 30) {
    return { pace: 'steady', dailyReads: daily, recommendedSerendipity: 0.16 };
  }
  return { pace: 'avid', dailyReads: daily, recommendedSerendipity: 0.22 };
}

// ── 6. Curated PTT Board Topic Profiles & Unfollowed-Board Discovery ────────

export interface PttBoardTopicProfile {
  board: string;
  label: string;
  keywords: readonly string[];
}

export const PTT_BOARD_TOPIC_PROFILES: readonly PttBoardTopicProfile[] = [
  {
    board: 'Stock',
    label: 'Stock 股板',
    keywords: ['台積電', 'tsmc', 'etf', '股票', '股市', '台股', '美股', '輝達', 'nvda', '聯準會', 'fed', '財報', '法說會', '利率', '大盤', '晶片', '半導體', 'ai', 'stock', 'investing', 'finance', 'economy'],
  },
  {
    board: 'Soft_Job',
    label: 'Soft_Job 軟體工作',
    keywords: ['軟體', '工程師', '面試', '薪水', '外商', '轉職', '履歷', '後端', '前端', '演算法', '系統設計', '遠端', 'programming', 'software', 'engineering', 'coding', 'developer', 'career', 'typescript', 'rust', 'python'],
  },
  {
    board: 'Tech_Job',
    label: 'Tech_Job 科技業',
    keywords: ['科技業', '竹科', '半導體', 'ic設計', '聯發科', '台積電', '研替', '分紅', '年薪', '硬體', '韌體', '製程', 'semiconductor', 'hardware', 'chip', 'tsmc'],
  },
  {
    board: 'C_Chat',
    label: 'C_Chat 西洽 ACG',
    keywords: ['動畫', '漫畫', '遊戲', '任天堂', 'switch', 'steam', 'vtuber', 'hololive', '鋼彈', '原神', 'anime', 'manga', 'gaming', 'game', 'rpg'],
  },
  {
    board: 'Lifeismoney',
    label: 'Lifeismoney 省錢',
    keywords: ['優惠', '折扣', '免費', '特價', '回饋', '信用卡', '點數', '省錢', '限時', '買一送一', 'deals', 'discount'],
  },
  {
    board: 'MobileComm',
    label: 'MobileComm 手機通訊',
    keywords: ['iphone', 'android', 'pixel', 'samsung', '三星', '蘋果', '手機', '通訊', '電信', '資費', '相機', '旗艦', '折疊', 'mobile', 'smartphone', 'apple', 'ios'],
  },
  {
    board: 'NBA',
    label: 'NBA',
    keywords: ['nba', '籃球', '季後賽', '湖人', '勇士', '塞爾提克', 'curry', 'lebron', 'jokic', 'basketball'],
  },
  {
    board: 'Baseball',
    label: 'Baseball 棒球',
    keywords: ['棒球', '中職', 'mlb', '大谷', '翔平', '道奇', '經典賽', '投手', '全壘打', 'baseball', 'ohtani'],
  },
  {
    board: 'Japan_Travel',
    label: 'Japan_Travel 日旅',
    keywords: ['日本', '東京', '大阪', '京都', '北海道', '沖繩', '機票', '日幣', '匯率', '飯店', '新幹線', '旅遊', 'japan', 'tokyo', 'travel'],
  },
  {
    board: 'home-sale',
    label: 'home-sale 房板',
    keywords: ['買房', '房價', '房貸', '重劃區', '預售屋', '租屋', '裝潢', '新青安', '建案', '房市', 'real estate', 'housing'],
  },
  {
    board: 'Gossiping',
    label: 'Gossiping 八卦',
    keywords: ['時事', '生活', '社會', '八卦', '天氣', '交通', '捷運', '美食', '宵夜'],
  },
  {
    board: 'Beauty',
    label: 'Beauty 表特',
    keywords: ['寫真', '攝影', '穿搭', '正妹', '模特兒', 'photography', 'portrait'],
  },
];

/**
 * Recommends up to 3 unfollowed PTT boards whose topics or cached public posts match the user's learned interests.
 * Combines keyword/label overlap AND BGE-M3 semantic similarity when cached public embeddings are available.
 */
export function suggestUnfollowedPttBoards(opts: {
  subscribedBoards: ReadonlySet<string>;
  learnedKeywords: Record<string, number>;
  learnedLabels: Record<string, number>;
  labelWeights: Record<string, number>;
  sourceWeights: Record<string, number>;
  posVec?: Int8Array | null;
  publicItems?: readonly FeedPublicPreviewItem[];
  maxResults?: number;
  /** False while a private space is locked: a topic may have been learned there. */
  nameTopics?: boolean;
}): FeedBoardDiscovery[] {
  const maxResults = opts.maxResults ?? 3;
  const subscribedLower = new Set([...opts.subscribedBoards].map((b) => b.trim().toLowerCase()).filter(Boolean));
  const itemsBySource = new Map<string, FeedPublicPreviewItem[]>();
  for (const item of opts.publicItems ?? []) {
    const key = normalizeSourceKey(item.sourceKey);
    if (!key) continue;
    let list = itemsBySource.get(key);
    if (!list) {
      list = [];
      itemsBySource.set(key, list);
    }
    list.push(item);
  }

  // Merge user's positive keyword & topic signals.
  const positiveInterests = new Map<string, number>();
  for (const [k, v] of Object.entries(opts.learnedKeywords)) {
    if (v > 0.1) positiveInterests.set(k.toLowerCase(), Math.max(positiveInterests.get(k.toLowerCase()) ?? 0, v));
  }
  for (const [k, v] of Object.entries(opts.learnedLabels)) {
    if (v > 0.1) positiveInterests.set(k.toLowerCase(), Math.max(positiveInterests.get(k.toLowerCase()) ?? 0, v));
  }
  for (const [k, v] of Object.entries(opts.labelWeights)) {
    if (v > 0) positiveInterests.set(k.toLowerCase(), Math.max(positiveInterests.get(k.toLowerCase()) ?? 0, v));
  }

  const candidates: FeedBoardDiscovery[] = [];
  for (const profile of PTT_BOARD_TOPIC_PROFILES) {
    const boardLower = profile.board.toLowerCase();
    if (subscribedLower.has(boardLower)) continue;
    const sourceKey = `ptt:${boardLower}`;
    if ((opts.sourceWeights[sourceKey] ?? 0) < 0) continue;

    // 1. Keyword / label overlap score.
    let kwScore = 0;
    const matchedTerms: string[] = [];
    for (const kw of profile.keywords) {
      const w = positiveInterests.get(kw);
      if (w && w > 0) {
        kwScore += w * 10;
        if (matchedTerms.length < 3) matchedTerms.push(kw);
        continue;
      }
      // Substring match ONLY for CJK compound labels/keywords (e.g. "台積電" inside "台積電法說"); never substring-match Latin tokens like "ai" in "daily".
      if (HAS_CJK_RE.test(kw)) {
        for (const [userTerm, userW] of positiveInterests) {
          if (HAS_CJK_RE.test(userTerm) && userTerm.length >= 2 && kw.length >= 2 && (userTerm.includes(kw) || kw.includes(userTerm))) {
            kwScore += userW * 7;
            if (matchedTerms.length < 3 && !matchedTerms.includes(userTerm)) matchedTerms.push(userTerm);
            break;
          }
        }
      }
    }

    // 2. Semantic similarity against cached public posts from this board (if available).
    const boardItems = itemsBySource.get(sourceKey) ?? [];
    let bestSim = 0;
    const rankedSamples = [...boardItems]
      .map((item) => {
        const vec = decodeEmbedding(item.embedding);
        const sim = vec && opts.posVec && vec.length === opts.posVec.length ? cosineSimilarity(vec, opts.posVec) : 0;
        if (sim > bestSim) bestSim = sim;
        return { item, rank: sim * 40 + (item.pushScore ?? 0) * 0.2 };
      })
      .sort((a, b) => b.rank - a.rank || b.item.publishedAt - a.item.publishedAt);

    const semScore = bestSim > 0.48 ? (bestSim - 0.48) * 65 : 0;
    const totalScore = Math.round(kwScore + semScore);
    if (totalScore < 4) continue;

    const reason =
      matchedTerms.length > 0 && opts.nameTopics !== false
        ? `Matches topics you read (${matchedTerms.slice(0, 2).join(', ')})`
        : 'Posts similar to what you read';

    candidates.push({
      board: profile.board,
      sourceKey,
      label: profile.label,
      reason,
      score: totalScore,
      samplePosts: rankedSamples.slice(0, 2).map(({ item }) => ({
        title: item.title,
        url: item.url,
        author: item.author,
        pushLabel: item.pushLabel,
        publishedAt: item.publishedAt,
      })),
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.board.localeCompare(b.board));
  return candidates.slice(0, maxResults);
}

// ── 7. Adaptive Backend Cron Polling ────────────────────────────────────────

/**
 * Computes the adaptive next-poll interval (in minutes) for a feed based on:
 * - User's Beta-Bernoulli engagement with this source/board (high-affinity -> faster polling, down to 15m)
 * - How recently the user opened/read any feed post (idle user -> slower polling, up to max(240m, baseMinutes))
 * - Upstream freshness (`lastImported === 0` -> gentle backoff)
 */
export function computeAdaptivePollMinutes(opts: {
  baseMinutes: number;
  sourceStat?: FeedSourceStat;
  explicitWeight?: number;
  lastImported?: number;
  readingBudget?: FeedReadingBudget;
  now: number;
}): number {
  const base = Math.max(15, Math.min(24 * 60, Math.round(opts.baseMinutes || 30)));
  let multiplier = 1;

  if (typeof opts.explicitWeight === 'number' && opts.explicitWeight !== 0) {
    if (opts.explicitWeight >= 2) multiplier *= 0.65;
    else if (opts.explicitWeight <= -2) multiplier *= 2.0;
  } else if (opts.sourceStat) {
    const { a, b } = decayedSourceStat(opts.sourceStat, opts.now);
    const total = a + b;
    if (total >= 5) {
      const mean = a / total;
      if (mean >= 0.68) multiplier *= 0.65; // User consistently reads this board -> fresher polls
      else if (mean <= 0.32) multiplier *= 1.85; // User mostly skips this board -> back off
    }
  }

  // If the user hasn't opened a feed post in 5+ days, poll less aggressively to save CPU & upstream requests.
  if (opts.readingBudget?.todayDay) {
    const lastDayMs = Date.parse(`${opts.readingBudget.todayDay}T00:00:00Z`);
    if (Number.isFinite(lastDayMs)) {
      const idleDays = (opts.now - lastDayMs) / DAY_MS;
      if (idleDays >= 7) multiplier *= 2.5;
      else if (idleDays >= 4) multiplier *= 1.5;
    }
  }

  if (opts.lastImported === 0) {
    multiplier *= 1.25;
  }

  const ceiling = Math.min(24 * 60, Math.max(240, base));
  return Math.max(15, Math.min(ceiling, Math.round(base * multiplier)));
}
