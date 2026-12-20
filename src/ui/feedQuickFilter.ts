import { createContext, useContext } from 'react';
import { formatFeedSourceKeyLabel } from '../domain/feedAdaptive';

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
  activeSource?: string;
  activeCategory?: FeedCategoryFilter | null;
}

export const FeedQuickFilterContext = createContext<FeedQuickFilterActions | null>(null);

export function useFeedQuickFilter(): FeedQuickFilterActions | null {
  return useContext(FeedQuickFilterContext);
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
