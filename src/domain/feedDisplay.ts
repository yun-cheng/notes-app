import { splitLinks } from './content';
import { dcardForumDisplayName, parseDcardPostUrl } from './dcardParser';
import { feedPlatformLabel, isFeedPlatform, safeHttpHref } from './feedParser';
import { extractPttAuthorId, normalizePttImageUrl } from './pttParser';
import type { CardFeedSource, JSONNode, NoteCard, TodoCard } from './types';

/**
 * Unified, source-agnostic display formatting for Feed-Linked entries across the stream, Newsroom, and EntrySheet.
 * Produces a clean Threads-style header (`author › Source`), hides redundant source context when already viewing a
 * dedicated single-source Space, and keeps metadata minimal across PTT, Instagram, Threads, X, Facebook, Reddit,
 * YouTube, and RSS/Web.
 */

export interface FeedHeaderDisplay {
  /** Primary display name (clean author handle/ID, or clean source name when no author exists). */
  primary: string;
  /** Full raw author string for hover tooltips when shortened (e.g. PTT `id (Nickname)`). */
  primaryTitle?: string;
  /** Optional Threads-style destination/source shown after `›` (omitted when redundant with the current Space). */
  destination: string | null;
  /** True when the post has no author so `primary` itself represents the source/board (clickable when not redundant). */
  primaryIsSource?: boolean;
  /** Optional subgroup / category label parsed from post title (e.g. PTT `[問卦]` -> `問卦`, Dcard `#請益` -> `請益`). */
  category: string | null;
  /** Clean canonical source label (always computed, even when `destination` is hidden inside a matching Space). */
  sourceLabel: string;
}

const GENERIC_ANON_AUTHORS = new Set(['匿名', '匿名用戶', 'anonymous', 'dcard', 'dcard卡友', '卡友']);

/** True when a feed author string is a generic anonymous placeholder that must never be muted or learned as a person. */
export function isGenericAnonymousAuthor(raw: string | undefined | null): boolean {
  if (!raw) return true;
  const norm = raw.trim().replace(/^@+/, '').replace(/\s+/g, '').toLowerCase();
  return !norm || GENERIC_ANON_AUTHORS.has(norm);
}

const PTT_FILTER_SUFFIX_RE = /\s*\((?:爆|≥\d+推)\)\s*$/u;
const PTT_TITLE_CATEGORY_RE = /^((?:(?:Re|Fw)\s*:\s*)*)(?:\[([^\]\r\n]{1,12})\]|［([^］\r\n]{1,12})］)\s*(.*)$/iu;
const DCARD_HASH_CATEGORY_RE = /^[#＃]([^\s#＃/\r\n]{1,12})\s+(.+)$/u;
const DCARD_BRACKET_CATEGORY_RE = /^(?:\[([^\]\r\n]{1,12})\]|［([^］\r\n]{1,12})］)\s*(.+)$/u;
const PURE_NUMERIC_TAG_RE = /^[\d,/\-.:]+(?:st|nd|rd|th)?$/i;
const HAS_LETTER_RE = /\p{L}/u;

/**
 * Extracts a platform subgroup/category tag from a feed post title:
 * - PTT: `[問卦] 標題` -> category `問卦`, displayTitle `標題` (`Re: [請益] 標題` -> `請益`, `Re: 標題`)
 * - Dcard: `#請益 標題` or `[分享] 標題` -> category `請益` / `分享`, displayTitle `標題`
 */
export function parseFeedTitle(
  feed: CardFeedSource | undefined | null,
  rawTitle: string | undefined | null,
): { category: string | null; displayTitle: string } {
  const original = (rawTitle ?? '').trim();
  if (!original || !feed) {
    return { category: null, displayTitle: original };
  }
  if (feed.platform === 'ptt') {
    const match = original.match(PTT_TITLE_CATEGORY_RE);
    if (!match) return { category: null, displayTitle: original };
    const rawPrefix = (match[1] ?? '').trim();
    const category = (match[2] ?? match[3] ?? '').trim();
    const rest = (match[4] ?? '').trim();
    if (!category || !rest || PURE_NUMERIC_TAG_RE.test(category)) {
      return { category: null, displayTitle: original };
    }
    const prefix = rawPrefix.replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim();
    return {
      category,
      displayTitle: prefix ? `${prefix} ${rest}` : rest,
    };
  }
  if (feed.platform === 'dcard') {
    const hashMatch = original.match(DCARD_HASH_CATEGORY_RE);
    const bracketMatch = hashMatch ? null : original.match(DCARD_BRACKET_CATEGORY_RE);
    const category = (hashMatch?.[1] ?? bracketMatch?.[1] ?? bracketMatch?.[2] ?? '').trim();
    const rest = (hashMatch?.[2] ?? bracketMatch?.[3] ?? '').trim();
    if (!category || !rest || PURE_NUMERIC_TAG_RE.test(category) || !HAS_LETTER_RE.test(category)) {
      return { category: null, displayTitle: original };
    }
    return {
      category,
      displayTitle: rest,
    };
  }
  return { category: null, displayTitle: original };
}

/** Normalizes a Space name or source label for redundancy matching (`PTT Gossiping` vs `Gossiping`, `r/rust` vs `rust`). */
function normalizeMatchKey(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .replace(PTT_FILTER_SUFFIX_RE, '')
    .replace(/^r\//i, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
}

/** Extracts a concise author handle suitable for a single-line Threads-style feed header. */
export function formatFeedAuthor(feed: CardFeedSource): { label: string; full?: string } {
  const raw = (feed.author ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { label: '' };
  if (feed.platform === 'ptt') {
    const id = extractPttAuthorId(raw);
    if (id && id !== raw) return { label: id, full: raw };
  }
  return { label: raw };
}

/** Produces a clean, non-redundant source label for any feed platform (e.g. `PTT Gossiping`, `r/LocalLLaMA`, `Instagram`). */
export function formatFeedSourceLabel(feed: CardFeedSource): string {
  const platform = isFeedPlatform(feed.platform) ? feed.platform : 'web';
  if (platform === 'ptt') {
    if (feed.pttBoard?.trim()) return `PTT ${feed.pttBoard.trim()}`;
    const cleaned = (feed.source ?? '').replace(PTT_FILTER_SUFFIX_RE, '').trim();
    if (cleaned) return cleaned;
    return 'PTT';
  }
  if (platform === 'dcard') {
    const forum = feed.dcardForum?.trim() || parseDcardPostUrl(feed.url)?.forum;
    const forumLabel = dcardForumDisplayName(forum, feed.dcardForumName);
    if (forumLabel) return `Dcard ${forumLabel}`;
    const raw = (feed.source ?? '').replace(/\s+/g, ' ').trim();
    if (raw && !/(?:push|browser) bridge$/i.test(raw)) return raw;
    return 'Dcard';
  }
  const rawSource = (feed.source ?? '').replace(/\s+/g, ' ').trim();
  if (platform === 'reddit') {
    if (rawSource) return rawSource;
    if (feed.url) {
      const m = feed.url.match(/\/r\/([A-Za-z0-9_]+)/i);
      if (m) return `r/${m[1]}`;
    }
    return 'Reddit';
  }
  if (platform === 'instagram' || platform === 'threads' || platform === 'x' || platform === 'facebook') {
    return feedPlatformLabel(platform);
  }
  if (rawSource) return rawSource;
  if (platform === 'rss' || platform === 'web') {
    if (feed.url) {
      try {
        return new URL(feed.url).hostname.replace(/^www\./i, '');
      } catch {
        // Fall through to platform label.
      }
    }
  }
  return feedPlatformLabel(platform);
}

const MULTI_SOURCE_SPACE_RE = /[&+/|,、]/;

/**
 * Returns true when the feed's destination/source label is already communicated by the Space the user is currently in
 * (e.g., viewing a post from `PTT Gossiping` inside a Space named `PTT Gossiping` or `Gossiping`).
 */
export function isFeedSourceRedundant(feed: CardFeedSource, currentSpaceName?: string | null): boolean {
  const spaceKey = normalizeMatchKey(currentSpaceName);
  if (!spaceKey) return false;
  const sourceLabel = formatFeedSourceLabel(feed);
  const sourceKey = normalizeMatchKey(sourceLabel);
  const isCompositeSpace = MULTI_SOURCE_SPACE_RE.test(currentSpaceName ?? '');
  if (sourceKey && (spaceKey === sourceKey || (!isCompositeSpace && spaceKey.startsWith(`${sourceKey} `)))) return true;
  if (feed.platform === 'ptt' && feed.pttBoard) {
    const boardKey = normalizeMatchKey(feed.pttBoard);
    if (
      boardKey &&
      (spaceKey === boardKey ||
        spaceKey === `ptt ${boardKey}` ||
        (!isCompositeSpace && spaceKey.endsWith(` ${boardKey}`)))
    ) {
      return true;
    }
  }
  if (feed.platform === 'dcard') {
    const forumAlias = feed.dcardForum?.trim() || parseDcardPostUrl(feed.url)?.forum;
    const forumLabel = dcardForumDisplayName(forumAlias, feed.dcardForumName);
    for (const candidate of [forumAlias, forumLabel]) {
      const k = normalizeMatchKey(candidate);
      if (
        k &&
        (spaceKey === k ||
          spaceKey === `dcard ${k}` ||
          (!isCompositeSpace && spaceKey.endsWith(` ${k}`)))
      ) {
        return true;
      }
    }
  }
  const platKey = normalizeMatchKey(feedPlatformLabel(isFeedPlatform(feed.platform) ? feed.platform : 'web'));
  if (platKey && spaceKey === platKey && sourceKey === platKey) {
    return true;
  }
  return false;
}

/** Strips a redundant platform prefix when viewing a multi-subsource platform space (e.g. `PTT Soft_Job` inside `PTT` / `PTT 看板` -> `Soft_Job`). */
function trimSpacePrefix(sourceLabel: string, currentSpaceName?: string | null): string {
  const spaceKey = normalizeMatchKey(currentSpaceName);
  if (!spaceKey) return sourceLabel;
  const trimmed = sourceLabel.trim();
  const spaceWords = spaceKey.split(' ').filter(Boolean);
  const lead = spaceWords[0];
  const isCompositeSpace = MULTI_SOURCE_SPACE_RE.test(currentSpaceName ?? '');
  if (spaceWords.length === 1 || (!isCompositeSpace && (lead === 'ptt' || lead === 'dcard'))) {
    const prefixRe = new RegExp(`^${lead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(.+)$`, 'i');
    const m = trimmed.match(prefixRe);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return trimmed;
}

/** Formats the Threads-style feed entry header (`primary › destination › category`). */
export function formatFeedHeader(
  feed: CardFeedSource,
  opts: { currentSpaceName?: string | null; alwaysShowSource?: boolean; title?: string | null } = {},
): FeedHeaderDisplay {
  const author = formatFeedAuthor(feed);
  const sourceLabel = formatFeedSourceLabel(feed);
  const redundant = !opts.alwaysShowSource && isFeedSourceRedundant(feed, opts.currentSpaceName);
  const displayDest = opts.alwaysShowSource ? sourceLabel : trimSpacePrefix(sourceLabel, opts.currentSpaceName);
  const parsedCategory = parseFeedTitle(feed, opts.title).category;

  const dedupCategory = (primary: string, destination: string | null): string | null => {
    if (!parsedCategory) return null;
    const catKey = normalizeMatchKey(parsedCategory);
    if (!catKey) return null;
    if (catKey === normalizeMatchKey(primary) || (destination && catKey === normalizeMatchKey(destination))) {
      return null;
    }
    return parsedCategory;
  };

  if (author.label) {
    const authorSameAsSource = normalizeMatchKey(author.label) === normalizeMatchKey(sourceLabel);
    const destination = redundant || authorSameAsSource ? null : displayDest;
    return {
      primary: author.label,
      primaryTitle: author.full,
      destination,
      category: dedupCategory(author.label, destination),
      sourceLabel,
    };
  }

  return {
    primary: displayDest,
    destination: null,
    ...(!redundant ? { primaryIsSource: true } : {}),
    category: dedupCategory(displayDest, null),
    sourceLabel,
  };
}

const EXTRA_IMAGE_HOST_RE = /^https:\/\/(?:(?:megapx-assets|megapx|imgur|sticker-assets)\.dcard\.tw|pbs\.twimg\.com\/media)\//i;
const BARE_URL_RE = /https?:\/\/[^\s<>"'\]）」。，、]+/gi;

/** Resolves a raw link/URL into a safe HTTPS image URL if it points to a direct image, Imgur/meee page, or known feed image. */
export function resolveInlineImageUrl(raw: string, feedImageSet?: ReadonlySet<string>): string | null {
  const trimmed = raw.trim().replace(/[.,;:!?)】」）。，、]+$/, '');
  if (!trimmed) return null;
  const pttImg = normalizePttImageUrl(trimmed);
  if (pttImg) return pttImg;
  const safe = safeHttpHref(trimmed);
  if (!safe || !safe.startsWith('https://')) return null;
  if (feedImageSet?.has(safe) || EXTRA_IMAGE_HOST_RE.test(safe)) return safe;
  return null;
}

/** Strips raw image URLs from feed card preview excerpts so cards show clean prose above their thumbnail strip. */
export function stripImageUrlsFromExcerpt(text: string, feedImages?: readonly string[]): string {
  if (!text) return '';
  const imgSet = feedImages?.length ? new Set(feedImages) : undefined;
  return text
    .replace(BARE_URL_RE, (match) => (resolveInlineImageUrl(match, imgSet) ? '' : match))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Normalizes any feed image or inline URL to its canonical safe HTTPS image URL (or null if unsafe/not an image). */
export function canonicalFeedImageUrl(raw: string, feedImageSet?: ReadonlySet<string>): string | null {
  if (typeof raw !== 'string') return null;
  const resolved = resolveInlineImageUrl(raw, feedImageSet);
  if (resolved) return resolved;
  const safe = safeHttpHref(raw);
  return safe?.startsWith('https://') ? safe : null;
}

/**
 * Collects every safe HTTPS photo URL belonging to a feed entry in document order:
 * inline image URLs inside `card.content` first, followed by any remaining `card.feed.images` enclosures (deduplicated),
 * excluding any URLs already archived to Google Drive (`card.feed.archivedImages`).
 */
export function collectFeedEntryPhotoUrls(card: Pick<NoteCard | TodoCard, 'content' | 'feed'>): string[] {
  const rawFeedImages = card.feed?.images ?? [];
  const feedImageSet = new Set(
    rawFeedImages.map((u) => normalizePttImageUrl(u) ?? u).filter((u): u is string => typeof u === 'string' && u.length > 0),
  );
  const archivedSet = new Set<string>();
  for (const raw of card.feed?.archivedImages ?? []) {
    if (typeof raw !== 'string' || !raw) continue;
    archivedSet.add(raw);
    const norm = canonicalFeedImageUrl(raw, feedImageSet);
    if (norm) archivedSet.add(norm);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (url: string | null) => {
    if (!url || !url.startsWith('https://') || seen.has(url) || archivedSet.has(url)) return;
    seen.add(url);
    out.push(url);
  };

  const walk = (node: JSONNode | undefined) => {
    if (!node) return;
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      add(canonicalFeedImageUrl(node.attrs.src, feedImageSet));
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        add(resolveInlineImageUrl(String(linkMark.attrs?.href ?? ''), feedImageSet));
      } else {
        for (const part of splitLinks(node.text)) {
          if (part.href) add(resolveInlineImageUrl(part.href, feedImageSet));
        }
      }
    }
    if (node.content?.length) {
      for (const child of node.content) walk(child);
    }
  };
  walk(card.content);

  for (const raw of rawFeedImages) {
    if (typeof raw !== 'string') continue;
    add(canonicalFeedImageUrl(raw, feedImageSet));
  }
  return out;
}

/**
 * Computes the best available comment count for a feed post, falling back cleanly from live-fetched counts to stored
 * `pttCommentCount` / `dcardCommentCount` and, for PTT index-only refreshes, `|pttPushScore|` (or 100 for `爆`).
 */
export function effectiveFeedCommentCount(feed: CardFeedSource | undefined | null, liveCount?: number | null): number {
  if (!feed) return 0;
  if (typeof liveCount === 'number' && Number.isFinite(liveCount) && liveCount > 0) {
    return Math.round(liveCount);
  }
  if (feed.platform === 'ptt') {
    const stored = typeof feed.pttCommentCount === 'number' && feed.pttCommentCount > 0 ? feed.pttCommentCount : 0;
    const scoreFloor = typeof feed.pttPushScore === 'number' && Number.isFinite(feed.pttPushScore)
      ? Math.abs(Math.round(feed.pttPushScore))
      : 0;
    const boomFloor = feed.pttPushLabel?.trim() === '爆' ? 100 : 0;
    return Math.max(stored, scoreFloor, boomFloor);
  }
  if (feed.platform === 'dcard') {
    const stored = typeof feed.dcardCommentCount === 'number' && feed.dcardCommentCount > 0 ? feed.dcardCommentCount : 0;
    const embedded = Array.isArray(feed.dcardComments) ? feed.dcardComments.length : 0;
    return Math.max(stored, embedded);
  }
  return 0;
}
