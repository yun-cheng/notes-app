import type { DcardComment, DcardGender, DcardQuotedPost, DcardSubComment } from './types';
import { isShortMediaDestructiveUrl, isShortMediaHostedUrl } from './shortMediaLink';

/**
 * Pure domain utilities for Taiwan Dcard (www.dcard.tw) forums, post URLs, engagement formatting,
 * and sanitized B1/B2 comment snapshots.
 */

export interface DcardForumPreset {
  alias: string;
  label: string;
  category: string;
  /** Baseline velocity prior (engagement / (ageHours + 2)^1.45) for board-normalized ranking. */
  priorVelocity: number;
}

export const DCARD_FORUM_PRESETS: readonly DcardForumPreset[] = [
  { alias: 'trending', label: '熱門', category: '綜合', priorVelocity: 6.5 },
  { alias: 'tech_job', label: '科技業', category: '職場', priorVelocity: 2.2 },
  { alias: 'softwareengineer', label: '軟體工程師', category: '職場', priorVelocity: 1.6 },
  { alias: 'stock', label: '股票', category: '理財', priorVelocity: 3.4 },
  { alias: 'money', label: '理財', category: '理財', priorVelocity: 2.4 },
  { alias: 'job', label: '工作', category: '職場', priorVelocity: 2.6 },
  { alias: 'house', label: '購屋', category: '生活', priorVelocity: 1.8 },
  { alias: '3c', label: '3C', category: '科技', priorVelocity: 2.0 },
  { alias: 'apple', label: 'Apple', category: '科技', priorVelocity: 2.1 },
  { alias: 'relationship', label: '感情', category: '心情', priorVelocity: 4.6 },
  { alias: 'mood', label: '心情', category: '心情', priorVelocity: 4.2 },
  { alias: 'talk', label: '閒聊', category: '綜合', priorVelocity: 3.6 },
  { alias: 'funny', label: '有趣', category: '娛樂', priorVelocity: 4.0 },
  { alias: 'food', label: '美食', category: '生活', priorVelocity: 2.5 },
  { alias: 'travel', label: '旅遊', category: '生活', priorVelocity: 2.2 },
  { alias: 'acg', label: '動漫', category: '娛樂', priorVelocity: 2.3 },
];

const DCARD_HOSTS = new Set(['dcard.tw', 'www.dcard.tw', 'm.dcard.tw']);
const DCARD_FORUM_RE = /^[a-z0-9_]{1,40}$/i;
const DCARD_POST_ID_RE = /^\d{6,15}$/;
export const MAX_DCARD_COMMENTS = 50;
export const MAX_DCARD_SUBCOMMENTS_PER_COMMENT = 15;
export const MAX_DCARD_SUBCOMMENTS_TOTAL = 120;
export const MAX_DCARD_TOPICS = 8;
export const MAX_DCARD_QUOTED_POSTS = 3;
const MAX_COMMENT_AUTHOR_CHARS = 60;
const MAX_COMMENT_BODY_CHARS = 420;
const MAX_AUTHOR_KEY_CHARS = 64;

/** Sanitizes native Dcard post topic tags (max 8 unique tags, 30 chars each). */
export function sanitizeDcardTopics(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const scanLimit = Math.min(raw.length, 30);
  for (let i = 0; i < scanLimit && out.length < MAX_DCARD_TOPICS; i++) {
    const val = raw[i];
    if (typeof val !== 'string') continue;
    const clean = val.replace(/^#+/, '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Sanitizes embedded/referenced Dcard posts (max 3 per card, validated canonical `www.dcard.tw` post URLs). */
export function sanitizeDcardQuotedPosts(raw: unknown): DcardQuotedPost[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: DcardQuotedPost[] = [];
  const seenIds = new Set<string>();
  const scanLimit = Math.min(raw.length, 10);
  for (let i = 0; i < scanLimit && out.length < MAX_DCARD_QUOTED_POSTS; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const parsedUrl = typeof obj.url === 'string' ? parseDcardPostUrl(obj.url) : null;
    const rawId = typeof obj.postId === 'string' ? obj.postId.trim() : typeof obj.postId === 'number' ? String(obj.postId) : '';
    const postId = DCARD_POST_ID_RE.test(rawId) ? rawId : parsedUrl?.postId ?? '';
    if (!postId || seenIds.has(postId)) continue;
    const forum =
      (typeof obj.forum === 'string' ? normalizeDcardForumAlias(obj.forum) : null) ??
      parsedUrl?.forum ??
      undefined;
    const url = forum ? `https://www.dcard.tw/f/${forum}/p/${postId}` : `https://www.dcard.tw/p/${postId}`;
    const title =
      typeof obj.title === 'string' ? obj.title.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    const excerpt =
      typeof obj.excerpt === 'string' ? normalizeDcardCommentText(obj.excerpt).slice(0, 220) : '';
    if (!title && !excerpt) continue;
    seenIds.add(postId);
    const forumName = forum
      ? dcardForumDisplayName(forum, typeof obj.forumName === 'string' ? obj.forumName : undefined)
      : typeof obj.forumName === 'string' && obj.forumName.trim()
        ? obj.forumName.replace(/\s+/g, ' ').trim().slice(0, 40)
        : undefined;
    const author =
      typeof obj.author === 'string' && obj.author.replace(/\s+/g, ' ').trim()
        ? obj.author.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT_AUTHOR_CHARS)
        : undefined;
    const gender = normalizeDcardGender(obj.gender);
    const avatar = sanitizeDcardAvatarUrl(obj.avatar);
    const likeCount =
      typeof obj.likeCount === 'number' && Number.isFinite(obj.likeCount) && obj.likeCount > 0
        ? Math.min(1_000_000, Math.round(obj.likeCount))
        : undefined;
    const commentCount =
      typeof obj.commentCount === 'number' && Number.isFinite(obj.commentCount) && obj.commentCount > 0
        ? Math.min(100_000, Math.round(obj.commentCount))
        : undefined;
    out.push({
      postId,
      url,
      title: title || `Dcard #${postId}`,
      ...(excerpt ? { excerpt } : {}),
      ...(forum ? { forum } : {}),
      ...(forumName ? { forumName } : {}),
      ...(author ? { author } : {}),
      ...(gender ? { gender } : {}),
      ...(avatar ? { avatar } : {}),
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(commentCount !== undefined ? { commentCount } : {}),
    });
  }
  return out;
}

const PRIVATE_OR_LOCAL_HOST_RE =
  /^(?:localhost|metadata\.goog|.*\.localhost|.*\.local|.*\.localdomain|.*\.internal|.*\.lan|.*\.home|.*\.corp|.*\.private|.*\.arpa|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|0\.\d+\.\d+\.\d+|192\.0\.(?:0|2)\.\d+|198\.(?:1[89]\.\d+|51\.100)\.\d+|203\.0\.113\.\d+|(?:22[4-9]|2[34]\d|25[0-5])\.\d+\.\d+\.\d+|\[?::1?\]?|\[?f[cd][0-9a-f]{2}:.*\]?|\[?fe[89ab][0-9a-f]:.*\]?)$/i;

/** Validates a public custom HTTPS raster avatar image URL for Dcard persona/creator profiles (blocks private/local/CGNAT hosts, non-443 ports, SVGs, and short-media share/delete URLs). */
export function sanitizeDcardAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024 || !trimmed.startsWith('https://')) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.username || u.password) return undefined;
    if (u.port && u.port !== '443') return undefined;
    const host = u.hostname.replace(/\.+$/, '').toLowerCase();
    if (!host || !host.includes('.') || PRIVATE_OR_LOCAL_HOST_RE.test(host)) return undefined;
    if (/\.svgz?(?:[?#]|$)/i.test(u.pathname)) return undefined;
    if (isShortMediaDestructiveUrl(u.href) || isShortMediaHostedUrl(u.href)) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

const DCARD_IMPRESSION_PARSE_RE = /(\d+(?:[.,]\d+)?)\s*([kKmM萬億])?(\+)?/;
const DCARD_IMPRESSION_LABEL_RE =
  /^\d+(?:[.,]\d+)?\s*[kKmM萬億]?\+?\s*(?:次(?:曝光|瀏覽|觀看|閱讀)|views?|impressions?)?$/i;

/** Parses a Dcard post impression count from a number or Chinese/compact label (`"20萬+次曝光"` -> `200000`). */
export function parseDcardImpressions(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(1_000_000_000, Math.round(raw));
  }
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/,/g, '').trim();
  if (!clean) return undefined;
  const m = clean.match(DCARD_IMPRESSION_PARSE_RE);
  if (!m) return undefined;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const unit = m[2] ?? '';
  let mult = 1;
  if (unit === '萬') mult = 10_000;
  else if (unit === '億') mult = 100_000_000;
  else if (unit.toLowerCase() === 'k') mult = 1_000;
  else if (unit.toLowerCase() === 'm') mult = 1_000_000;
  return Math.min(1_000_000_000, Math.round(base * mult));
}

/** Sanitizes a Dcard impression label (e.g. `"20萬+次曝光"`, `"100萬+次曝光"`). */
export function sanitizeDcardImpressionLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/\s+/g, '').trim().slice(0, 24);
  if (!clean || !DCARD_IMPRESSION_LABEL_RE.test(clean)) return undefined;
  return clean;
}

/**
 * Formats Dcard's post impression / reach indicator (e.g. `20萬+次曝光`, and `>= 100萬` purple viral `紫爆`)
 * into a compact card label, full post label, and `isViral` flag.
 */
export function formatDcardImpressionsDisplay(
  count?: number | null,
  rawLabel?: string | null,
): { compact: string; full: string; isViral: boolean } | null {
  const cleanLabel = sanitizeDcardImpressionLabel(rawLabel);
  const labelCount = parseDcardImpressions(cleanLabel);
  const numericCount =
    typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.round(count) : undefined;
  const effectiveCount =
    numericCount !== undefined && labelCount !== undefined
      ? Math.max(numericCount, labelCount)
      : (numericCount ?? labelCount);
  if (!effectiveCount && !cleanLabel) return null;
  const isViral = (effectiveCount ?? 0) >= 1_000_000;
  // Only reuse `cleanLabel` when numeric `count` has not outgrown it (prevents stale `"20萬+"` styled as purple 紫爆).
  if (cleanLabel && (numericCount === undefined || (labelCount !== undefined && labelCount >= numericCount))) {
    const compact =
      cleanLabel.replace(/次(?:曝光|瀏覽|觀看|閱讀)$/u, '').replace(/(?:views?|impressions?)$/i, '').trim() || cleanLabel;
    const full = /次(?:曝光|瀏覽|觀看|閱讀)|views?|impressions?/i.test(cleanLabel) ? cleanLabel : `${compact}次曝光`;
    return { compact, full, isViral };
  }
  const formatted = formatDcardCountLabel(effectiveCount);
  if (!formatted) return null;
  return {
    compact: formatted,
    full: `${formatted}次曝光`,
    isViral,
  };
}

/** Normalizes a Dcard gender indicator (`'M'`, `'F'`, `'D'`). */
export function normalizeDcardGender(raw: unknown): DcardGender | undefined {
  if (typeof raw !== 'string') return undefined;
  const g = raw.trim().toUpperCase();
  if (g === 'M' || g === 'F' || g === 'D') return g;
  return undefined;
}

/** Normalizes a verified unique Dcard commenter identity key (`'op'` or `'persona:<handle>'`). */
export function normalizeDcardAuthorKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase().slice(0, MAX_AUTHOR_KEY_CHARS);
  if (clean === 'op') return 'op';
  if (/^persona:[a-z0-9_.-]{1,50}$/.test(clean)) return clean;
  return undefined;
}

/** Preserves intentional line breaks inside Dcard comments while collapsing excessive blank lines and horizontal spaces. */
export function normalizeDcardCommentText(raw: string): string {
  return raw
    .replace(/\r\n|\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const PRESET_BY_ALIAS = new Map(DCARD_FORUM_PRESETS.map((p) => [p.alias.toLowerCase(), p]));
const PRESET_BY_LABEL = new Map(DCARD_FORUM_PRESETS.map((p) => [p.label.toLowerCase(), p]));

/** True when a URL targets `dcard.tw` or any `*.dcard.tw` subdomain (including trailing-dot FQDNs). */
export function isDirectDcardHost(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const host = new URL(rawUrl.trim()).hostname.replace(/\.+$/, '').toLowerCase();
    return host === 'dcard.tw' || host.endsWith('.dcard.tw');
  } catch {
    return false;
  }
}

export interface ParsedDcardPostUrl {
  forum?: string;
  postId: string;
  canonicalUrl: string;
}

/** Parses a public `www.dcard.tw` post permalink (`/f/<forum>/p/<id>` or `/p/<id>`). */
export function parseDcardPostUrl(raw: string | null | undefined): ParsedDcardPostUrl | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
    if (!DCARD_HOSTS.has(u.hostname.toLowerCase())) return null;
    const withForum = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})\/p\/(\d{6,15})(?:[-/]|$)/i);
    if (withForum) {
      const forum = withForum[1].toLowerCase();
      const postId = withForum[2];
      return {
        forum,
        postId,
        canonicalUrl: `https://www.dcard.tw/f/${forum}/p/${postId}`,
      };
    }
    const bare = u.pathname.match(/^\/p\/(\d{6,15})(?:[-/]|$)/i);
    if (bare) {
      const postId = bare[1];
      return {
        postId,
        canonicalUrl: `https://www.dcard.tw/p/${postId}`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Normalizes a Dcard forum alias from a bare alias (`tech_job`), Chinese label (`科技業`), `/f/tech_job`, or full URL. */
export function normalizeDcardForumAlias(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const byLabel = PRESET_BY_LABEL.get(trimmed.toLowerCase());
  if (byLabel) return byLabel.alias;

  const fPrefix = trimmed.match(/^\/?f\/([a-z0-9_]{1,40})(?:\/.*)?$/i);
  if (fPrefix?.[1] && !trimmed.includes('://') && !trimmed.includes('.')) {
    return fPrefix[1].toLowerCase();
  }
  const bare = trimmed.replace(/\/+$/, '').trim();
  if (DCARD_FORUM_RE.test(bare) && !trimmed.includes('://') && !trimmed.includes('.')) {
    return bare.toLowerCase();
  }

  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
    if (!DCARD_HOSTS.has(u.hostname.toLowerCase())) return null;
    const m = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})(?:\/|$)/i);
    if (m?.[1]) return m[1].toLowerCase();
    if (u.pathname === '/f' || u.pathname === '/f/') return 'trending';
    return null;
  } catch {
    return null;
  }
}

/** Returns the human-readable Chinese label for a Dcard forum alias (falling back to the explicit label or alias). */
export function dcardForumDisplayName(alias: string | null | undefined, explicitName?: string | null): string {
  const cleanExplicit = (explicitName ?? '').replace(/\s+/g, ' ').trim();
  if (cleanExplicit) return cleanExplicit.slice(0, 40);
  const norm = normalizeDcardForumAlias(alias);
  if (!norm) return '';
  return PRESET_BY_ALIAS.get(norm)?.label ?? norm;
}

/** Builds the canonical public URL for a Dcard forum board. */
export function dcardForumUrl(alias: string): string {
  const norm = normalizeDcardForumAlias(alias);
  if (!norm || norm === 'trending') return 'https://www.dcard.tw/f';
  return `https://www.dcard.tw/f/${encodeURIComponent(norm)}`;
}

/**
 * Canonical deduplication ID shared between Chrome Extension pushes (`/p/<id>` and `/f/<forum>/p/<id>`)
 * and RSSHub Dcard feeds. Dcard numeric post IDs are globally unique across all forums.
 */
export function canonicalDcardExternalId(postId: string, _forum?: string | null): string {
  const cleanId = postId.trim();
  if (!DCARD_POST_ID_RE.test(cleanId)) return '';
  return `dcard:${cleanId}`;
}

/** Compact count display for Dcard likes, comments, and saves (`1.2k`, `1.5萬`, `342`, or `''` for zero). */
export function formatDcardCountLabel(count: number | null | undefined): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return '';
  const n = Math.round(count);
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}萬`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** Compact heart count display (`1.2k`, `342`, or `''` for zero). */
export function formatDcardLikeLabel(likes: number | null | undefined): string {
  return formatDcardCountLabel(likes);
}

export const MAX_DCARD_BOARDS = 8;

/** Normalizes and deduplicates a list of Dcard forum aliases (e.g. `['tech_job', 'stock']`). */
export function normalizeDcardBoardList(rawList: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    const alias = normalizeDcardForumAlias(raw);
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    out.push(alias);
    if (out.length >= MAX_DCARD_BOARDS) break;
  }
  return out;
}

/** Shared engagement heat tone for Dcard like counts (matches `.bubble__feed-heat--*` across stream & Newsroom). */
export function dcardLikeTone(likes: number | null | undefined): 'boom' | 'hot' | 'warm' | 'neutral' {
  if (typeof likes !== 'number' || !Number.isFinite(likes) || likes <= 0) return 'neutral';
  if (likes >= 500) return 'boom';
  if (likes >= 100) return 'hot';
  return 'warm';
}

const NON_FORUM_RSSHUB_SEGMENTS = new Set(['section', 'topics', 'popular', 'latest', 'all', 'posts']);
const NON_FORUM_TITLE_WORDS = new Set(['dcard', 'rsshub', 'rss', 'feed', 'bridge', 'browser', 'push', 'popular', 'latest']);

/** Extracts a Dcard forum alias from an RSSHub Dcard URL (e.g. `/dcard/forum/tech_job/popular`) or feed title (`Dcard 科技業`). */
export function parseDcardRssHubForum(url?: string | null, title?: string | null): string | null {
  if (url) {
    try {
      const u = new URL(url);
      const m = u.pathname.match(/\/dcard\/(?:forum\/)?([a-z0-9_]{1,40})(?:\/|$)/i);
      if (m?.[1]) {
        const candidate = m[1].toLowerCase();
        if (!NON_FORUM_RSSHUB_SEGMENTS.has(candidate)) {
          const norm = normalizeDcardForumAlias(candidate);
          if (norm) return norm;
        }
      }
    } catch {
      // Fall through to title parsing.
    }
  }
  if (title) {
    const stripped = title.replace(/^dcard(?:\s+|$)/i, '').trim();
    if (stripped) {
      const low = stripped.toLowerCase();
      if (PRESET_BY_LABEL.has(low)) return PRESET_BY_LABEL.get(low)!.alias;
      if (PRESET_BY_ALIAS.has(low)) return PRESET_BY_ALIAS.get(low)!.alias;
      if (!NON_FORUM_TITLE_WORDS.has(low)) {
        const norm = normalizeDcardForumAlias(stripped);
        if (norm && !NON_FORUM_TITLE_WORDS.has(norm)) return norm;
      }
    }
  }
  return null;
}

/** Truncates comment text to `maxChars` without splitting UTF-16 surrogate pairs or slicing inside an `https?://` URL (including CJK-adjacent URLs). */
export function truncatePreservingUrls(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  const sliced = text.slice(0, end);
  // Scan URLs in the original string to catch any URL (including CJK-adjacent `看這個https://...`) cut across `end`.
  const urlRe = /https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(text)) !== null) {
    const start = m.index;
    const cleanUrl = m[0].replace(/[.,;:!?)\]｝}）】」』》"'”’>…]+$/, '');
    const stop = start + cleanUrl.length;
    if (start >= end) break;
    if (stop > end) {
      if (start > 0) return sliced.slice(0, start).trimEnd();
      break;
    }
  }
  return sliced.trimEnd();
}

export function sanitizeDcardSubComments(
  raw: unknown,
  budget: { remaining: number } = { remaining: 30 },
  maxPerComment = MAX_DCARD_SUBCOMMENTS_PER_COMMENT,
): DcardSubComment[] {
  if (!Array.isArray(raw) || raw.length === 0 || budget.remaining <= 0) return [];
  const out: DcardSubComment[] = [];
  const seenSubFloor = new Set<number>();
  const scanLimit = Math.min(raw.length, Math.max(40, maxPerComment * 2));
  for (let i = 0; i < scanLimit && out.length < maxPerComment && budget.remaining > 0; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawSubFloor =
      typeof obj.subFloor === 'number' && Number.isFinite(obj.subFloor)
        ? Math.floor(obj.subFloor)
        : out.length + 1;
    const subFloor = Math.max(1, Math.min(10_000, rawSubFloor));
    if (seenSubFloor.has(subFloor)) continue;
    const content =
      typeof obj.content === 'string'
        ? truncatePreservingUrls(normalizeDcardCommentText(obj.content), MAX_COMMENT_BODY_CHARS)
        : '';
    if (!content) continue;
    seenSubFloor.add(subFloor);
    const rawAuthor = typeof obj.author === 'string' ? obj.author.replace(/\s+/g, ' ').trim() : '';
    const author =
      rawAuthor && !/^\[object\s+\w+\]$/i.test(rawAuthor)
        ? rawAuthor.slice(0, MAX_COMMENT_AUTHOR_CHARS)
        : '匿名';
    const likeCount =
      typeof obj.likeCount === 'number' && Number.isFinite(obj.likeCount) && obj.likeCount > 0
        ? Math.min(100_000, Math.round(obj.likeCount))
        : undefined;
    const isHost = obj.isHost === true ? true : undefined;
    const gender = normalizeDcardGender(obj.gender);
    const avatar = sanitizeDcardAvatarUrl(obj.avatar);
    const authorKey = normalizeDcardAuthorKey(obj.authorKey) ?? (isHost ? 'op' : undefined);
    const createdAt =
      typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
        ? Math.round(obj.createdAt)
        : undefined;
    out.push({
      subFloor,
      author,
      content,
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(isHost ? { isHost } : {}),
      ...(gender ? { gender } : {}),
      ...(avatar ? { avatar } : {}),
      ...(authorKey ? { authorKey } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
    budget.remaining--;
  }
  return out;
}

/** Which of a post's comments to keep when there are too many: pinned, popular, then the best liked, then the earliest. */
export function compareDcardCommentWorth(a: DcardComment, b: DcardComment): number {
  const rank = (c: DcardComment) => (c.isPinned ? 2 : c.isPopular ? 1 : 0);
  return rank(b) - rank(a) || (b.likeCount ?? 0) - (a.likeCount ?? 0) || a.floor - b.floor;
}

/** Validates and caps a Dcard `B1`/`B2` comments snapshot (max 50 comments × 420 chars, prioritizing OP-pinned & popular comments even >B50, preserved line breaks, subcomments, gender & unique authorKey). */
export function sanitizeDcardComments(raw: unknown): DcardComment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const parsed: { comment: DcardComment; rawSubs: unknown }[] = [];
  const seenFloor = new Set<number>();
  const scanLimit = Math.min(raw.length, 200);
  for (let i = 0; i < scanLimit; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawFloor =
      typeof obj.floor === 'number' && Number.isFinite(obj.floor) ? Math.floor(obj.floor) : parsed.length + 1;
    const floor = Math.max(1, Math.min(100_000, rawFloor));
    if (seenFloor.has(floor)) continue;
    const content =
      typeof obj.content === 'string'
        ? truncatePreservingUrls(normalizeDcardCommentText(obj.content), MAX_COMMENT_BODY_CHARS)
        : '';
    if (!content) continue;
    seenFloor.add(floor);
    const rawAuthor = typeof obj.author === 'string' ? obj.author.replace(/\s+/g, ' ').trim() : '';
    const author =
      rawAuthor && !/^\[object\s+\w+\]$/i.test(rawAuthor)
        ? rawAuthor.slice(0, MAX_COMMENT_AUTHOR_CHARS)
        : '匿名';
    const likeCount =
      typeof obj.likeCount === 'number' && Number.isFinite(obj.likeCount) && obj.likeCount >= 0
        ? Math.min(100_000, Math.round(obj.likeCount))
        : undefined;
    const isHost = obj.isHost === true ? true : undefined;
    const isPinned = obj.isPinned === true ? true : undefined;
    const isPopular = obj.isPopular === true ? true : undefined;
    const gender = normalizeDcardGender(obj.gender);
    const avatar = sanitizeDcardAvatarUrl(obj.avatar);
    const authorKey = normalizeDcardAuthorKey(obj.authorKey) ?? (isHost ? 'op' : undefined);
    const createdAt =
      typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
        ? Math.round(obj.createdAt)
        : undefined;
    const rawSubCount =
      typeof obj.subCommentCount === 'number' && Number.isFinite(obj.subCommentCount) && obj.subCommentCount > 0
        ? Math.min(10_000, Math.round(obj.subCommentCount))
        : undefined;
    const rawCommentId = typeof obj.commentId === 'string' ? obj.commentId.trim() : '';
    const commentId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawCommentId) ? rawCommentId : undefined;
    parsed.push({
      comment: {
        floor,
        ...(commentId ? { commentId } : {}),
        author,
        content,
        ...(likeCount !== undefined && likeCount > 0 ? { likeCount } : {}),
        ...(isHost ? { isHost } : {}),
        ...(isPinned ? { isPinned } : {}),
        ...(isPopular ? { isPopular } : {}),
        ...(gender ? { gender } : {}),
        ...(avatar ? { avatar } : {}),
        ...(authorKey ? { authorKey } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(rawSubCount !== undefined ? { subCommentCount: rawSubCount } : {}),
      },
      rawSubs: obj.subComments,
    });
  }

  const selected =
    parsed.length > MAX_DCARD_COMMENTS
      ? [...parsed]
          .sort((a, b) => compareDcardCommentWorth(a.comment, b.comment))
          .slice(0, MAX_DCARD_COMMENTS)
          .sort((a, b) => a.comment.floor - b.comment.floor)
      : parsed;

  const subBudget = { remaining: MAX_DCARD_SUBCOMMENTS_TOTAL };
  return selected.map(({ comment, rawSubs }) => {
    const subComments = sanitizeDcardSubComments(rawSubs, subBudget);
    const subCommentCount =
      comment.subCommentCount !== undefined || subComments.length > 0
        ? Math.max(comment.subCommentCount ?? 0, subComments.length)
        : undefined;
    return {
      ...comment,
      ...(subCommentCount !== undefined ? { subCommentCount } : {}),
      ...(subComments.length ? { subComments } : {}),
    };
  });
}
