import { useEffect } from 'react';

/** Less than this, a change in the screen's height is the browser's own bars showing or hiding, not a keyboard. */
const KEYBOARD_MIN = 120;

/**
 * Keeps what's just above the writing box in sight as a phone's keyboard opens under it, as a chat app does: the
 * entries move up with the box instead of staying where they were, behind it. Where the keyboard shrinks the page
 * (Chrome on Android, by the viewport's `interactive-widget=resizes-content`), the page is scrolled by as much as it
 * shrank, and back as the keyboard closes. Safari on iPhone instead slides the whole page up itself, entries and all,
 * and its page's height doesn't change, so nothing is done there. Turning the phone round is left alone.
 * It acts while the focus is in a `.journal-dock` (the writing box, or a locked space's PIN box).
 *
 * @param enabled Off where another instance already lifts the page (a locked space shown inside the writing box).
 */
export function useKeyboardLift(enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let height = window.innerHeight;
    let width = window.innerWidth;
    // Where the page was scrolled to at the height it had: a keyboard closing makes the browser scroll it back first,
    // to fit, and from there it would go back too far.
    let y = window.scrollY;
    // Lifted for an open keyboard, so it's let down as that keyboard closes, even once the box has lost its focus.
    let lifted = false;
    const onScroll = () => {
      if (window.innerHeight === height) y = window.scrollY;
    };
    const onResize = () => {
      const by = height - window.innerHeight;
      const turned = window.innerWidth !== width;
      height = window.innerHeight;
      width = window.innerWidth;
      if (turned) {
        lifted = false;
        return void (y = window.scrollY);
      }
      if (Math.abs(by) < KEYBOARD_MIN) return void (y = window.scrollY);
      const writing = !!document.activeElement?.closest('.journal-dock');
      if (by > 0 && writing) lifted = true;
      else if (by < 0 && lifted) lifted = false;
      else return void (y = window.scrollY);
      window.scrollTo({ top: y + by, behavior: 'instant' });
      y = window.scrollY;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [enabled]);
}
