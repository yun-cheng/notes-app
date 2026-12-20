import { useCallback, useSyncExternalStore } from 'react';

/** Matches `spec/tokens.json` `breakpoints.web.phoneMaxPx` and `breakpoints.web.wideMinPx`. */
export const PHONE_QUERY = '(max-width: 859px)';
export const WIDE_QUERY = '(min-width: 860px)';

/**
 * Whether a CSS media query matches now, redrawn as it starts or stops matching. `fallback` is the answer where
 * there's no window to ask (prerendering and tests without one).
 */
export function useMediaQuery(query: string, fallback = false): boolean {
  // Kept the same across renders, or React would unsubscribe and subscribe again on every one.
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined') return () => {};
      const media = window.matchMedia(query);
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => (typeof window === 'undefined' ? fallback : window.matchMedia(query).matches),
    () => fallback,
  );
}
