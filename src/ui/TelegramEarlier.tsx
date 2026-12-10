import { useEffect, useRef } from 'react';
import { useServices } from '../state/CardsContext';
import { SCROLL_PAGE, askForEarlier, useScrollState } from '../telegram/scroll';

/**
 * At the top of a chat linked to Telegram "as I scroll" (`scroll.ts`): its earlier messages are asked for well before
 * they're reached, as Telegram's own apps do, so scrolling up doesn't stop to wait: once fewer than a page of what's
 * in is left above what's drawn, and the top is within a few screens. They come in above what's drawn, which the
 * stream then draws as it's scrolled to, keeping the place being read (`useShownItems`). Nothing shows unless the
 * very top is reached before they're in, and then only a spinner. Nothing for any other space, or once the chat's
 * first message is in.
 */
export function TelegramEarlier({ vaultId, hiddenAbove }: { vaultId: string; hiddenAbove: number }) {
  const { accountId } = useServices();
  const state = useScrollState(accountId, vaultId);
  const el = useRef<HTMLDivElement>(null);
  const wanted = !!state && !state.complete && !state.loading && hiddenAbove < SCROLL_PAGE;

  // Looked at again each time it might be wanted: observing calls back at once with where it is.
  useEffect(() => {
    const target = el.current;
    if (!target || !wanted) return;
    const watch = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && askForEarlier(accountId, vaultId), { rootMargin: '3000px 0px' });
    watch.observe(target);
    return () => watch.disconnect();
  }, [wanted, vaultId, accountId]);

  if (!state || state.complete) return null;
  return (
    <div ref={el} className="telegram-earlier" aria-busy={state.loading}>
      {state.loading && !hiddenAbove && <span className="telegram-earlier__spinner" role="status" aria-label="Getting earlier messages" />}
    </div>
  );
}
