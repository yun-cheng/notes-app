import { useEffect, useRef, type RefObject } from 'react';
import { PAGE_HEAD, RAIL_AT } from './ScrollRail';

/** Within this of the foot counts as at it. */
const AT_FOOT = 40;

/**
 * Keeps what's being read in a chat where it is on screen while the stream changes around it, as chat apps do: earlier
 * messages coming in above (a Telegram chat brought in as it's scrolled, `TelegramEarlier`), a photo or link preview
 * above filling in, an entry above growing or going. The first entry on screen is noted at each scroll and put back
 * where it was whenever the stream's height changes. At the newest end (`atNewest`, nothing more to draw below),
 * the foot is kept instead, so what's newest stays in view as it grows. The browser's own scroll anchoring is off
 * for the stream (styles.css): it doesn't know what's drawn later, and Safari has none.
 */
export function useHoldPlace(root: RefObject<HTMLElement | null>, on: boolean, atNewest: boolean) {
  const newest = useRef(atNewest);
  newest.current = atNewest;
  useEffect(() => {
    const stream = root.current;
    if (!on || !stream) return;
    const doc = document.documentElement;
    // The entry held, by how far down the page it is: that changes only when what's above it does, never by scrolling,
    // so a scroll and a change landing together can't be taken for each other. Or the foot, and how tall the page was.
    let held: { id: string; at: number } | null = null;
    let foot: number | null = null;
    let head = document.querySelector<HTMLElement>(PAGE_HEAD);
    let y = window.scrollY;
    const note = () => {
      y = window.scrollY;
      held = null;
      foot = null;
      if (newest.current && doc.scrollHeight - window.scrollY - window.innerHeight < AT_FOOT) return void (foot = doc.scrollHeight);
      if (!head?.isConnected) head = document.querySelector<HTMLElement>(PAGE_HEAD);
      const headBottom = Math.max(0, head?.getBoundingClientRect().bottom ?? 0);
      for (const el of stream.querySelectorAll<HTMLElement>(`[${RAIL_AT}]`)) {
        const box = el.getBoundingClientRect();
        if (box.bottom <= headBottom) continue;
        const id = el.getAttribute('data-entry-id');
        if (id) held = { id, at: box.top + window.scrollY };
        return;
      }
    };
    const hold = () => {
      if (foot !== null) {
        if (doc.scrollHeight !== foot) window.scrollTo({ top: doc.scrollHeight, behavior: 'instant' });
      } else if (held) {
        const el = stream.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(held.id)}"]`);
        const by = el ? el.getBoundingClientRect().top + window.scrollY - held.at : 0;
        if (Math.abs(by) >= 1) window.scrollTo({ top: window.scrollY + by, behavior: 'instant' });
      }
      note();
    };
    // More than a screen at once is a jump (to an entry, to the newest, to where it was left): gone to, not held against.
    const scrolled = () => (Math.abs(window.scrollY - y) > window.innerHeight ? note() : hold());
    hold();
    window.addEventListener('scroll', scrolled, { passive: true });
    const watch = new ResizeObserver(hold);
    watch.observe(stream);
    return () => {
      window.removeEventListener('scroll', scrolled);
      watch.disconnect();
    };
  }, [root, on]);
}
