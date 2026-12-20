import { createContext, useContext } from 'react';

export interface FeedQuickFilterActions {
  /** Directly toggles the board / source / platform filter from a clicked breadcrumb on a feed card. */
  onPickSource?: (sourceKey: string) => void;
  /** Directly toggles the PTT subgroup / category filter (e.g. `新聞`, `問卦`) from a clicked breadcrumb on a feed card. */
  onPickCategory?: (category: string) => void;
  activeSource?: string;
  activeCategory?: string;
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
