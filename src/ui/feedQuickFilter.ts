import { createContext, useContext } from 'react';
import { normalizeFeedTopic, type FeedCategoryFilter } from '../domain/feedFilters';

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

/** Case-insensitive match helper for active `#tag` chips. */
export function isFeedQuickTopicActive(activeTopic: string | undefined, topic: string | null | undefined): boolean {
  const a = normalizeFeedTopic(activeTopic).toLowerCase();
  const b = normalizeFeedTopic(topic).toLowerCase();
  return !!a && a === b;
}

/** Matches either an exact space-level source key (`ptt:gossiping`) or a cross-space platform key (`ptt`). */
export function isFeedQuickSourceActive(activeSource: string | undefined, sourceKey: string): boolean {
  if (!activeSource || !sourceKey) return false;
  return activeSource === sourceKey || activeSource === sourceKey.split(':')[0];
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
