import { useEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType, type Location, type NavigateFunction } from 'react-router';
import { parseFilter } from '../domain/stream';

/**
 * Back closes the top thing first, as a phone's apps do: a menu, a dialog or sheet, picking entries, a page's search,
 * a phone's home tab other than Spaces. Each registers while it's open (`useBackToClose`); while any is, the page has
 * one history entry more, at the same address and marked as this, so the browser's back (a phone's back gesture,
 * Safari's edge swipe) lands on it, and the top one is closed instead of leaving the page.
 *
 * Closed another way (its ×, a pick), the entry is taken back off. A pick that changes the page's address in its
 * place (a filter, `replace`) takes the place of the page's own entry, not the marked one, so it's no back step of its
 * own; one that goes somewhere else leaves the marked entry behind it, passed over on the way back.
 */
const MARK = 'overlay';
const stack: { close: () => void }[] = [];
let navigateTo: NavigateFunction | null = null;
/** Where to go, in the page's own entry's place, once back from the marked one. */
let thenReplace: { to: string; state: unknown } | null = null;
/** True while `useBackToClose` is popping its own marked entry after a non-Back close, so that POP never closes a newly opened overlay. */
let unwinding = false;

/** Whether a step in the history is only something opened over the page, not a step to anywhere. */
export const marked = (location: Pick<Location, 'state'>) => !!(location.state as Record<string, unknown> | null)?.[MARK];
const markedNow = () => !!(window.history.state as { usr?: Record<string, unknown> } | null)?.usr?.[MARK];
const here = () => window.location.pathname + window.location.search + window.location.hash;
const usr = () => ((window.history.state as { usr?: Record<string, unknown> } | null)?.usr ?? {}) as Record<string, unknown>;

function mark() {
  if (!markedNow()) void navigateTo?.(here(), { state: { ...usr(), [MARK]: true } });
}

/** While `active`, back calls `close` before anything else that's open under it. */
export function useBackToClose(close: () => void, active = true) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!active) return;
    const entry = { close: () => latest.current() };
    stack.push(entry);
    mark();
    return () => {
      const at = stack.indexOf(entry);
      // Gone already: back closed it.
      if (at < 0) return;
      stack.splice(at, 1);
      // Closed another way: the marked entry goes, unless the close went somewhere (seen after it, so wait a turn).
      if (!stack.length)
        setTimeout(() => {
          if (!stack.length && markedNow()) {
            unwinding = true;
            void navigateTo?.(-1);
          }
        }, 0);
    };
  }, [active]);
}

/**
 * Runs `go`, a step to another page from a menu or sheet just closed, once its marked entry is off and the page's
 * own is back: the step then comes right after the page's, and back from it returns there. Going at once leaves the
 * marked entry between them, which back passes over only as far as the page's own entry allows.
 */
export function afterClosing(go: () => void) {
  if (!markedNow()) return go();
  // The browser's back off the marked entry lands after the step is asked for, so it waits for that landing, and a
  // turn more for the router to have read it.
  const landed = () => {
    if (markedNow()) return;
    window.removeEventListener('popstate', landed);
    setTimeout(go, 0);
  };
  window.addEventListener('popstate', landed);
}

/** Whether a phone's first page is one that goes back to the list of spaces: any page of the app but the list. */
function opensOverHome(location: Location): boolean {
  if (window.matchMedia('(min-width: 860px)').matches) return false;
  if ((window.history.state as { idx?: number } | null)?.idx !== 0) return false;
  const { pathname } = location;
  if (pathname === '/' || /^\/(s|pair|oauth)\b/.test(pathname)) return false;
  if (pathname !== '/journal') return true;
  const f = parseFilter(new URLSearchParams(location.search));
  return !!(f.vaultId || f.tagId || f.status || f.template || f.reminder || f.when || f.archived);
}

/** Watches the history for `useBackToClose`. Placed after the routes, so what a page opens registers first. */
export function BackStack() {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  navigateTo = navigate;
  const last = useRef<Location | null>(null);
  useEffect(() => {
    const was = last.current;
    last.current = location;
    if (!was) {
      // Opened (or reloaded) on a marked entry with nothing open: it's the page's own.
      if (marked(location)) void navigate(here(), { replace: true, state: { ...usr(), [MARK]: undefined } });
      // A phone opened on another page (a link, a notification) has its list of spaces under it, so back goes there
      // rather than out of the app, as the page's back arrow does.
      else if (opensOverHome(location)) {
        const to = here();
        const state = location.state;
        void navigate('/journal', { replace: true });
        void navigate(to, { state });
      }
      return;
    }
    if (was.key === location.key) return;
    const on = marked(location);
    if (type === 'POP') {
      if (thenReplace && !on) {
        unwinding = false;
        const next = thenReplace;
        thenReplace = null;
        void navigate(next.to, { replace: true, state: next.state });
      } else if (unwinding && !on) {
        unwinding = false;
        if (stack.length) mark();
      } else if (!on && stack.length) {
        // Back, with something open: it closes, and the next one under it, if any, gets its entry back.
        stack.pop()?.close();
        if (stack.length) mark();
      } else if (on && !stack.length) {
        // A marked entry left behind by a pick that went somewhere: passed over.
        void navigate(-1);
      }
    } else {
      unwinding = false;
      if (type === 'REPLACE' && marked(was) && !on) {
        if (stack.length) mark();
        else {
          // A pick in place (a filter) from a menu or sheet: it takes the page's own entry's place.
          thenReplace = { to: location.pathname + location.search + location.hash, state: location.state };
          void navigate(-1);
        }
      }
    }
  }, [location, type, navigate]);
  return null;
}
