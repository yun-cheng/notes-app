import { dcardForumDisplayName, parseDcardPostUrl } from './dcardParser';
import { feedPlatformLabel, isFeedPlatform } from './feedParser';
import { extractPttAuthorId } from './pttParser';
import type { CardFeedSource } from './types';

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
  /** Clean canonical source label (always computed, even when `destination` is hidden inside a matching Space). */
  sourceLabel: string;
}

const PTT_FILTER_SUFFIX_RE = /\s*\((?:爆|≥\d+推)\)\s*$/u;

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

/** Strips a redundant platform prefix when viewing a multi-subsource platform space (e.g. `PTT Soft_Job` inside `PTT` -> `Soft_Job`). */
function trimSpacePrefix(sourceLabel: string, currentSpaceName?: string | null): string {
  const spaceKey = normalizeMatchKey(currentSpaceName);
  if (!spaceKey) return sourceLabel;
  const trimmed = sourceLabel.trim();
  const spaceWords = spaceKey.split(' ').filter(Boolean);
  if (spaceWords.length === 1) {
    const prefixRe = new RegExp(`^${spaceWords[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(.+)$`, 'i');
    const m = trimmed.match(prefixRe);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return trimmed;
}

/** Formats the Threads-style feed entry header (`primary` + optional `› destination`). */
export function formatFeedHeader(
  feed: CardFeedSource,
  opts: { currentSpaceName?: string | null; alwaysShowSource?: boolean } = {},
): FeedHeaderDisplay {
  const author = formatFeedAuthor(feed);
  const sourceLabel = formatFeedSourceLabel(feed);
  const redundant = !opts.alwaysShowSource && isFeedSourceRedundant(feed, opts.currentSpaceName);
  const displayDest = opts.alwaysShowSource ? sourceLabel : trimSpacePrefix(sourceLabel, opts.currentSpaceName);

  if (author.label) {
    const authorSameAsSource = normalizeMatchKey(author.label) === normalizeMatchKey(sourceLabel);
    const destination = redundant || authorSameAsSource ? null : displayDest;
    return {
      primary: author.label,
      primaryTitle: author.full,
      destination,
      sourceLabel,
    };
  }

  return {
    primary: displayDest,
    destination: null,
    sourceLabel,
  };
}
