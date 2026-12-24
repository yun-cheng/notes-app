import { useEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType, type Location, type NavigateFunction } from 'react-router';
import { parseFilter } from '../domain/stream';
import { hasPendingSpaceSwitch, interceptSpacePop, syncSpaceHistoryOnCommit, syncSpaceHistoryOnPop } from './spaceHistory';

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
const stack: { close: () => void; path: string | null }[] = [];
let navigateTo: NavigateFunction | null = null;
/** Where to go, in the page's own entry's place, once back from the marked one. */
let thenReplace: { to: string; state: unknown } | null = null;
/** True while `useBackToClose` is popping its own marked entry after a non-Back close, so that POP never closes a newly opened overlay. */
let unwinding = false;
/** Key of the marked history entry pushed by `mark()` that `BackStack` has not yet committed in its location effect. */
let pendingMarkKey: string | null = null;
/** Pop already handled synchronously by `onPop` before React Router committed its location effect, to prevent double-handling. */
let handledPop: { landedKey: string; poppedMark: string } | null = null;
let settleScheduled = false;
let pendingAfterClose: (() => void)[] = [];
let waitingPopstate = false;
let spaceCardVaultResolver: ((cardId: string) => string | undefined) | undefined;
let suppressedSpacePop = false;
let earlyPopGuardInstalled = false;
let backStackMounted = false;

function onWindowPop(e: PopStateEvent) {
  if (!backStackMounted) return;
  if (hasPendingSpaceSwitch()) {
    const outcome = interceptSpacePop({
      getCardVaultId: spaceCardVaultResolver,
      isOverlayUnwinding: unwinding || markedNow(),
      navigate: navigateTo,
    });
    if (outcome !== 'allowed') {
      suppressedSpacePop = true;
      e.stopImmediatePropagation?.();
    } else {
      suppressedSpacePop = false;
    }
    return;
  }
  if (pendingMarkKey !== null && !markedNow()) {
    // Snapshot the popped mark & landed key BEFORE handleUnmarkedPop(), which may call mark() again
    // for a nested overlay still on `stack`.
    const poppedMark = pendingMarkKey;
    pendingMarkKey = null;
    handledPop = { landedKey: historyKey() ?? '__pop__', poppedMark };
    suppressedSpacePop = false;
    handleUnmarkedPop();
    return;
  }
  if (!hasStackHere() || unwinding) {
    const outcome = interceptSpacePop({
      getCardVaultId: spaceCardVaultResolver,
      isOverlayUnwinding: unwinding || markedNow(),
      navigate: navigateTo,
    });
    if (outcome !== 'allowed') {
      suppressedSpacePop = true;
      e.stopImmediatePropagation?.();
    } else {
      suppressedSpacePop = false;
    }
  }
}

/**
 * Registers the single capture-phase `popstate` guard BEFORE `<BrowserRouter>` mounts in `main.tsx`.
 * On `window` (`AT_TARGET`), listeners run in registration order, so registering before React Router
 * guarantees Space boundary checks and Space-switch unwinds intercept `popstate` before React Router
 * can mount a forbidden route or overwrite `active` space history.
 */
export function installEarlyBackStackPopGuard(): void {
  if (earlyPopGuardInstalled || typeof window === 'undefined') return;
  earlyPopGuardInstalled = true;
  window.addEventListener('popstate', onWindowPop, true);
}

/** Registers a cardId -> vaultId lookup so BackStack can identify which Space owns `/journal/:id` routes. */
export function setSpaceCardVaultResolver(fn: ((cardId: string) => string | undefined) | undefined): void {
  spaceCardVaultResolver = fn;
}

/** Whether a step in the history is only something opened over the page, not a step to anywhere. */
export const marked = (location: Pick<Location, 'state'>) => !!(location.state as Record<string, unknown> | null)?.[MARK];
const markedNow = () => !!(window.history.state as { usr?: Record<string, unknown> } | null)?.usr?.[MARK];
const historyKey = () => (window.history.state as { key?: string } | null)?.key ?? null;
const currentPath = () => window.location.pathname;
const matchesHere = (entry: { path: string | null }, path = currentPath()) => entry.path === null || entry.path === path;
const hasStackHere = () => {
  const path = currentPath();
  return stack.some((e) => matchesHere(e, path));
};
const here = () => window.location.pathname + window.location.search + window.location.hash;
const usr = () => ((window.history.state as { usr?: Record<string, unknown> } | null)?.usr ?? {}) as Record<string, unknown>;

function popHere() {
  const path = currentPath();
  for (let i = stack.length - 1; i >= 0; i--) {
    if (matchesHere(stack[i], path)) return stack.splice(i, 1)[0];
  }
  return undefined;
}

function flushAfterClose() {
  if (waitingPopstate) {
    window.removeEventListener('popstate', onAfterClosePop);
    waitingPopstate = false;
  }
  const callbacks = pendingAfterClose;
  pendingAfterClose = [];
  for (const go of callbacks) go();
}

function onAfterClosePop() {
  if (markedNow()) return;
  window.removeEventListener('popstate', onAfterClosePop);
  waitingPopstate = false;
  setTimeout(flushAfterClose, 0);
}

/** Coalesces overlay cleanups from the same commit so we unwind at most once and never flush early. */
function scheduleSettle() {
  if (settleScheduled) return;
  settleScheduled = true;
  setTimeout(() => {
    settleScheduled = false;
    if (!hasStackHere() && markedNow()) {
      if (!unwinding) {
        unwinding = true;
        void navigateTo?.(-1);
      }
    } else if (pendingAfterClose.length) {
      flushAfterClose();
    }
  }, 0);
}

function mark() {
  if (!markedNow() && navigateTo) {
    void navigateTo(here(), { state: { ...usr(), [MARK]: true } });
    // React Router calls history.pushState synchronously, so historyKey() holds the pushed mark's key.
    pendingMarkKey = historyKey() ?? '__marked__';
  }
}

/** Closes every `useBackToClose` overlay registered on the current route (plus global overlays) so a route sheet can close cleanly. */
export function dismissOverlaysHere() {
  const path = currentPath();
  for (const entry of [...stack]) {
    if (matchesHere(entry, path)) entry.close();
  }
}

/** While `active`, back calls `close` before anything else that's open under it. */
export function useBackToClose(close: () => void, active = true, options?: { global?: boolean }) {
  const latest = useRef(close);
  latest.current = close;
  const global = !!options?.global;
  useEffect(() => {
    if (!active) return;
    const entry = { close: () => latest.current(), path: global ? null : currentPath() };
    stack.push(entry);
    mark();
    return () => {
      const at = stack.indexOf(entry);
      // Gone already: back closed it.
      if (at < 0) return;
      stack.splice(at, 1);
      // Closed another way: the marked entry goes, unless the close went somewhere (seen after it, so wait a turn).
      scheduleSettle();
    };
  }, [active, global]);
}

/**
 * Runs `go`, a step to another page from a menu or sheet just closed, once its marked entry is off and the page's
 * own is back: the step then comes right after the page's, and back from it returns there. Going at once leaves the
 * marked entry between them, which back passes over only as far as the page's own entry allows.
 * Returns a cancel function so unmounting callers never run stale navigations later.
 */
export function afterClosing(go: () => void): () => void {
  if (!markedNow() && !pendingAfterClose.length) {
    go();
    return () => {};
  }
  // The browser's back off the marked entry lands after the step is asked for, so it waits for that landing, and a
  // turn more for the router to have read it.
  pendingAfterClose.push(go);
  if (markedNow() && !waitingPopstate) {
    waitingPopstate = true;
    window.addEventListener('popstate', onAfterClosePop);
  }
  return () => {
    const at = pendingAfterClose.indexOf(go);
    if (at >= 0) pendingAfterClose.splice(at, 1);
    if (!pendingAfterClose.length && waitingPopstate) {
      window.removeEventListener('popstate', onAfterClosePop);
      waitingPopstate = false;
    }
  };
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

function handleUnmarkedPop() {
  if (thenReplace) {
    unwinding = false;
    const next = thenReplace;
    thenReplace = null;
    void navigateTo?.(next.to, { replace: true, state: next.state });
  } else if (unwinding) {
    unwinding = false;
    if (hasStackHere()) mark();
  } else if (hasStackHere()) {
    // Back, with something open: it closes, and the next one under it, if any, gets its entry back.
    popHere()?.close();
    if (hasStackHere()) mark();
  }
}

/** Watches the history for `useBackToClose`. Placed after the routes, so what a page opens registers first. */
export function BackStack() {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  navigateTo = navigate;
  const last = useRef<Location | null>(null);
  useEffect(() => {
    backStackMounted = true;
    if (!earlyPopGuardInstalled) {
      window.addEventListener('popstate', onWindowPop, true);
    }
    return () => {
      backStackMounted = false;
      if (!earlyPopGuardInstalled) {
        window.removeEventListener('popstate', onWindowPop, true);
      }
    };
  }, []);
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
      } else {
        syncSpaceHistoryOnCommit(location, spaceCardVaultResolver);
      }
      return;
    }
    const on = marked(location);
    if (type === 'POP') {
      if (suppressedSpacePop) {
        suppressedSpacePop = false;
        return;
      }
      // Deduplicate a POP that `onPop` already handled synchronously (e.g. PUSH -> POP navigationType
      // change, multi-step Back jump, or a late passive k1 effect followed by k0).
      if (handledPop && !on && (handledPop.landedKey === location.key || handledPop.landedKey === '__pop__')) {
        handledPop = null;
        return;
      }
      if (on && pendingMarkKey !== null && (pendingMarkKey === location.key || pendingMarkKey === '__marked__')) {
        pendingMarkKey = null;
      }
      if (was.key === location.key) return;
      if (!on) {
        handleUnmarkedPop();
        syncSpaceHistoryOnPop(location, spaceCardVaultResolver);
      } else if (!hasStackHere()) {
        // A marked entry left behind by a pick that went somewhere: passed over.
        void navigate(-1);
      }
    } else {
      suppressedSpacePop = false;
      // Preserve `handledPop` only if this PUSH is the stale late passive effect of the mark `onPop`
      // just popped; any newer navigation clears it so a later slow Back to the same key still works.
      const isStalePoppedMark = !!handledPop && on && (location.key === handledPop.poppedMark || handledPop.poppedMark === '__marked__');
      if (!isStalePoppedMark) handledPop = null;
      // Only clear pendingMarkKey if this PUSH/REPLACE matches the pending mark (or leaves to an
      // unmarked route), never clobbering a newer pendingMarkKey created by a re-mark in `onPop`.
      if (pendingMarkKey !== null && (!on || pendingMarkKey === location.key || pendingMarkKey === '__marked__')) {
        pendingMarkKey = null;
      }
      if (!on) {
        syncSpaceHistoryOnCommit(location, spaceCardVaultResolver);
      }
      if (was.key === location.key) return;
      unwinding = false;
      if (type === 'REPLACE' && marked(was) && !on) {
        if (hasStackHere()) mark();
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
