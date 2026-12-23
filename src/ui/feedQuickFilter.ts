import { createContext, useContext } from 'react';
import { plainText } from '../domain/content';
import { formatFeedSourceKeyLabel } from '../domain/feedAdaptive';
import type { NoteCard, TodoCard } from '../domain/types';

/**
 * Subgroup / category filter scoped to an optional board/source key so `Stock › 新聞`
 * is strictly distinct from `Gossiping › 新聞`.
 */
export interface FeedCategoryFilter {
  category: string;
  /** Canonical source key (e.g. `ptt:stock`); when set, only posts from that board/source match. */
  sourceKey?: string;
}

export interface FeedQuickFilterActions {
  /** Directly toggles the board / source / platform filter from a clicked breadcrumb on a feed card. */
  onPickSource?: (sourceKey: string) => void;
  /** Directly toggles the board-scoped subgroup / category filter (e.g. `Stock › 新聞`) from a clicked breadcrumb. */
  onPickCategory?: (category: string, sourceKey?: string) => void;
  /** Directly toggles a native feed `#tag` / Dcard topic filter in the Feeds page. */
  onPickTopic?: (topic: string) => void;
  activeSource?: string;
  activeCategory?: FeedCategoryFilter | null;
  activeTopic?: string;
}

export const FeedQuickFilterContext = createContext<FeedQuickFilterActions | null>(null);

export function useFeedQuickFilter(): FeedQuickFilterActions | null {
  return useContext(FeedQuickFilterContext);
}

/** Sanitizes a clicked or URL-provided Dcard `#tag` / topic name (returns empty string when invalid). */
export function normalizeFeedTopic(raw: string | null | undefined): string {
  const clean = (raw ?? '')
    .replace(/^[#＃]+/, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 40);
  if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) return '';
  return clean;
}

/** Case-insensitive match helper for active `#tag` chips. */
export function isFeedQuickTopicActive(activeTopic: string | undefined, topic: string | null | undefined): boolean {
  const a = normalizeFeedTopic(activeTopic).toLowerCase();
  const b = normalizeFeedTopic(topic).toLowerCase();
  return !!a && a === b;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Returns true when a feed post carries the active `#tag` in its native `dcardTopics` or standalone `#tag` text. */
export function matchesFeedTopicFilter(
  topic: string | null | undefined,
  card: Pick<NoteCard | TodoCard, 'title' | 'content' | 'feed'>,
): boolean {
  const clean = normalizeFeedTopic(topic);
  if (!clean) return true;
  const low = clean.toLowerCase();
  const topics = card.feed?.dcardTopics ?? [];
  if (topics.some((t) => t.trim().toLowerCase() === low)) return true;
  const hay = `${card.title} ${plainText(card.content)}`.toLowerCase();
  // Require start/whitespace before `#`/`＃` and non-word/non-CJK boundary after so `#ai` doesn't match `#airbnb` or `https://example.com/#aim`.
  const re = new RegExp(`(?:^|[\\s(\\[「『（【,，、。!！?？:：;；])[#＃]${escapeRegExp(low)}(?=$|[\\s)\\]」』）】#＃,，、。!！?？:：;；])`);
  return re.test(hay);
}

/** Matches either an exact space-level source key (`ptt:gossiping`) or a cross-space platform key (`ptt`). */
export function isFeedQuickSourceActive(activeSource: string | undefined, sourceKey: string): boolean {
  if (!activeSource || !sourceKey) return false;
  return activeSource === sourceKey || activeSource === sourceKey.split(':')[0];
}

/** Returns true when a post's `(category, sourceKey)` matches the active `FeedCategoryFilter`. */
export function matchesFeedCategoryFilter(
  filter: FeedCategoryFilter | null | undefined,
  category: string | null | undefined,
  sourceKey: string | null | undefined,
): boolean {
  if (!filter) return true;
  if (!category || category !== filter.category) return false;
  if (!filter.sourceKey) return true;
  return !!sourceKey && sourceKey === filter.sourceKey;
}

/** Highlights a category breadcrumb only when both the category AND its board/source scope match. */
export function isFeedQuickCategoryActive(
  active: FeedCategoryFilter | null | undefined,
  category: string | null | undefined,
  sourceKey?: string | null,
): boolean {
  if (!active || !category || active.category !== category) return false;
  if (!active.sourceKey) return true;
  return !!sourceKey && active.sourceKey === sourceKey;
}

/** Formats the active category filter chip label (`Stock › 新聞` in multi-board views, or `新聞` inside a single-board space). */
export function formatFeedCategoryFilterLabel(
  filter: FeedCategoryFilter,
  currentSpaceName?: string | null,
): string {
  if (!filter.sourceKey) return filter.category;
  let boardLabel = formatFeedSourceKeyLabel(filter.sourceKey) || filter.sourceKey;
  const spaceTrim = (currentSpaceName ?? '').trim();
  const spaceLow = spaceTrim.toLowerCase();
  const boardLow = boardLabel.toLowerCase();
  if (spaceLow && (spaceLow === boardLow || spaceLow === boardLow.replace(/^(?:ptt|dcard)\s+/i, ''))) {
    return filter.category;
  }
  if (boardLow.startsWith('ptt ') && spaceLow.startsWith('ptt')) {
    boardLabel = boardLabel.slice(4);
  } else if (boardLow.startsWith('dcard ') && spaceLow.startsWith('dcard')) {
    boardLabel = boardLabel.slice(6);
  }
  return boardLabel ? `${boardLabel} › ${filter.category}` : filter.category;
}

export type FeedGenderFilter = '' | 'M' | 'F' | 'other';

/** Sanitizes a URL-provided Dcard author gender filter value (`M` | `F` | `other`, or `''` for all). */
export function normalizeFeedGenderFilter(raw: string | null | undefined): FeedGenderFilter {
  const clean = (raw ?? '').trim();
  if (clean === 'M' || clean === 'm') return 'M';
  if (clean === 'F' || clean === 'f') return 'F';
  if (clean.toLowerCase() === 'other' || clean === 'D' || clean === 'd') return 'other';
  return '';
}

/** Matches a Dcard post's author gender against the active `FeedGenderFilter`. */
export function matchesFeedGenderFilter(
  filter: FeedGenderFilter,
  card: Pick<NoteCard | TodoCard, 'feed'>,
): boolean {
  if (!filter) return true;
  if (card.feed?.platform !== 'dcard') return false;
  const g = card.feed.dcardAuthorGender;
  if (filter === 'M') return g === 'M';
  if (filter === 'F') return g === 'F';
  return g === 'D' || !g;
}
