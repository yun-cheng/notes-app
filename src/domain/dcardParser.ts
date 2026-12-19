import type { DcardComment } from './types';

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
const MAX_DCARD_COMMENTS = 25;
const MAX_COMMENT_AUTHOR_CHARS = 60;
const MAX_COMMENT_BODY_CHARS = 240;

const PRESET_BY_ALIAS = new Map(DCARD_FORUM_PRESETS.map((p) => [p.alias.toLowerCase(), p]));
const PRESET_BY_LABEL = new Map(DCARD_FORUM_PRESETS.map((p) => [p.label.toLowerCase(), p]));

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
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    if (!DCARD_HOSTS.has(u.hostname.toLowerCase())) return null;
    const withForum = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})\/p\/(\d{6,15})(?:\/|$)/i);
    if (withForum) {
      const forum = withForum[1].toLowerCase();
      const postId = withForum[2];
      return {
        forum,
        postId,
        canonicalUrl: `https://www.dcard.tw/f/${forum}/p/${postId}`,
      };
    }
    const bare = u.pathname.match(/^\/p\/(\d{6,15})(?:\/|$)/i);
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
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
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

/** Compact heart count display (`1.2k`, `342`, or `''` for zero). */
export function formatDcardLikeLabel(likes: number | null | undefined): string {
  if (typeof likes !== 'number' || !Number.isFinite(likes) || likes <= 0) return '';
  const n = Math.round(likes);
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}萬`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** Validates and caps a Dcard `B1`/`B2` comments snapshot (max 25 comments × 240 chars, bounded raw scan). */
export function sanitizeDcardComments(raw: unknown): DcardComment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: DcardComment[] = [];
  const seenFloor = new Set<number>();
  const scanLimit = Math.min(raw.length, 200);
  for (let i = 0; i < scanLimit; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawFloor = typeof obj.floor === 'number' && Number.isFinite(obj.floor) ? Math.floor(obj.floor) : out.length + 1;
    const floor = Math.max(1, Math.min(100_000, rawFloor));
    if (seenFloor.has(floor)) continue;
    const content = typeof obj.content === 'string' ? obj.content.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT_BODY_CHARS) : '';
    if (!content) continue;
    seenFloor.add(floor);
    const author =
      typeof obj.author === 'string' && obj.author.replace(/\s+/g, ' ').trim()
        ? obj.author.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT_AUTHOR_CHARS)
        : '匿名';
    const likeCount =
      typeof obj.likeCount === 'number' && Number.isFinite(obj.likeCount) && obj.likeCount >= 0
        ? Math.min(100_000, Math.round(obj.likeCount))
        : undefined;
    const isHost = obj.isHost === true ? true : undefined;
    const createdAt =
      typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
        ? Math.round(obj.createdAt)
        : undefined;
    out.push({
      floor,
      author,
      content,
      ...(likeCount !== undefined && likeCount > 0 ? { likeCount } : {}),
      ...(isHost ? { isHost } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
    if (out.length >= MAX_DCARD_COMMENTS) break;
  }
  return out;
}
