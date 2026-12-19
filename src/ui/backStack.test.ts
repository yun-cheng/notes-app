import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectCleanup = (() => void) | void;

let currentLocation = { pathname: '/journal', search: '', hash: '', state: null as unknown, key: 'k0' };
let currentNavType: 'POP' | 'PUSH' | 'REPLACE' = 'POP';
let lastEffectCleanup: EffectCleanup;
let historyEntries: { path: string; state: unknown; key: string }[] = [];
let historyIdx = 0;
let nextKey = 1;
let popListeners = new Set<() => void>();
let navigateCalls: Array<number | { to: string; opts?: { replace?: boolean; state?: unknown } }> = [];
let backStackLastRef: { current: unknown } | null = null;
let renderingBackStack = false;

function syncWindowHistory() {
  const entry = historyEntries[historyIdx];
  const url = new URL(entry.path, 'http://localhost');
  currentLocation = { pathname: url.pathname, search: url.search, hash: url.hash, state: entry.state, key: entry.key };
  (window as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
  (window as unknown as { history: { state: unknown } }).history = {
    state: { usr: entry.state, key: entry.key, idx: historyIdx },
  };
}

function mockNavigate(to: string | number, opts?: { replace?: boolean; state?: unknown }) {
  if (typeof to === 'number') {
    navigateCalls.push(to);
    // Browser history.go(-1) updates history + fires popstate asynchronously.
    queueMicrotask(() => {
      historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + to));
      currentNavType = 'POP';
      syncWindowHistory();
      for (const fn of [...popListeners]) fn();
    });
    return;
  }
  navigateCalls.push({ to, opts });
  const entry = { path: to, state: opts?.state ?? null, key: `k${nextKey++}` };
  if (opts?.replace) {
    historyEntries[historyIdx] = entry;
    currentNavType = 'REPLACE';
  } else {
    historyEntries = historyEntries.slice(0, historyIdx + 1);
    historyEntries.push(entry);
    historyIdx = historyEntries.length - 1;
    currentNavType = 'PUSH';
  }
  syncWindowHistory();
}

let backStackMounted = false;
vi.mock('react', () => ({
  useRef: <T,>(initial: T) => {
    if (renderingBackStack) {
      if (!backStackLastRef) backStackLastRef = { current: initial };
      return backStackLastRef as { current: T };
    }
    return { current: initial };
  },
  useEffect: (fn: () => EffectCleanup, deps?: unknown[]) => {
    // Only run empty-deps mount effects once per BackStack mount, matching React semantics.
    if (renderingBackStack && Array.isArray(deps) && deps.length === 0) {
      if (backStackMounted) return;
      backStackMounted = true;
    }
    lastEffectCleanup = fn();
  },
}));

vi.mock('react-router', () => ({
  useLocation: () => currentLocation,
  useNavigationType: () => currentNavType,
  useNavigate: () => mockNavigate,
}));

let mod: typeof import('./backStack');

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  historyEntries = [{ path: '/journal', state: null, key: 'k0' }];
  historyIdx = 0;
  nextKey = 1;
  navigateCalls = [];
  popListeners = new Set();
  lastEffectCleanup = undefined;
  backStackLastRef = null;
  renderingBackStack = false;
  backStackMounted = false;

  vi.stubGlobal('window', {
    location: { pathname: '/journal', search: '', hash: '' },
    history: { state: { usr: null, idx: 0 } },
    matchMedia: () => ({ matches: true }),
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'popstate') popListeners.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      if (type === 'popstate') popListeners.delete(fn);
    },
  });
  syncWindowHistory();

  mod = await import('./backStack');
  // Mount BackStack once so navigateTo is bound.
  renderBackStack();
});

function renderBackStack() {
  renderingBackStack = true;
  try {
    mod.BackStack();
  } finally {
    renderingBackStack = false;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mountOverlay(close: () => void, options?: { global?: boolean }): () => void {
  lastEffectCleanup = undefined;
  mod.useBackToClose(close, true, options);
  const cleanup = lastEffectCleanup as EffectCleanup;
  return () => {
    if (typeof cleanup === 'function') cleanup();
  };
}

describe('backStack', () => {
  it('coalesces simultaneous overlay cleanups without flushing afterClosing early or double-unwinding', async () => {
    const unmountOuter = mountOverlay(() => {});
    const unmountInner = mountOverlay(() => {});
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    const ran: string[] = [];
    mod.afterClosing(() => {
      ran.push(`marked=${Boolean((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay)}`);
    });

    // Both overlays clean up in the same React commit.
    unmountOuter();
    unmountInner();
    expect(ran).toEqual([]);

    // Trigger coalesced settle timeout -> exactly one navigate(-1) unwind.
    vi.advanceTimersByTime(0);
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(1);
    expect(ran).toEqual([]);

    // Popstate lands asynchronously, then afterClosing flushes on the next turn.
    await Promise.resolve();
    expect(ran).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(ran).toEqual(['marked=false']);
    // Only BackStack's own mount-level popstate listener remains (afterClosing detached cleanly).
    expect(popListeners.size).toBe(1);
  });

  it('unwinds an EntrySheet overlay independently of a background route overlay and dismisses only current/global overlays', async () => {
    const bgSearchClose = vi.fn();
    mountOverlay(bgSearchClose); // registered on /journal

    // Navigate to EntrySheet route /journal/card-1 over /journal.
    mockNavigate('/journal/card-1', { state: { background: { pathname: '/journal' } } });
    const sheetMenuClose = vi.fn();
    const globalCmdClose = vi.fn();
    let unmountMenu: (() => void) | null = null;
    let unmountCmd: (() => void) | null = null;
    unmountMenu = mountOverlay(() => {
      sheetMenuClose();
      unmountMenu?.();
    });
    unmountCmd = mountOverlay(
      () => {
        globalCmdClose();
        unmountCmd?.();
      },
      { global: true },
    );

    const closedSheet = vi.fn();
    mod.dismissOverlaysHere();
    mod.afterClosing(closedSheet);

    // Current-route menu and global palette were dismissed; background /journal search was untouched.
    expect(sheetMenuClose).toHaveBeenCalledTimes(1);
    expect(globalCmdClose).toHaveBeenCalledTimes(1);
    expect(bgSearchClose).not.toHaveBeenCalled();

    vi.advanceTimersByTime(0);
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    expect(closedSheet).toHaveBeenCalledTimes(1);
    expect(currentLocation.pathname).toBe('/journal/card-1');
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeFalsy();
  });

  it('cancels queued afterClosing callbacks and detaches the popstate listener on unmount', async () => {
    const baseListeners = popListeners.size;
    const unmount = mountOverlay(() => {});
    const staleClose = vi.fn();
    const cancel = mod.afterClosing(staleClose);
    expect(popListeners.size).toBe(baseListeners + 1);

    cancel();
    expect(popListeners.size).toBe(baseListeners);

    unmount();
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    expect(staleClose).not.toHaveBeenCalled();
  });

  it('preserves FIFO order when another afterClosing is queued after popstate before flush runs', async () => {
    const unmount = mountOverlay(() => {});
    const order: string[] = [];
    mod.afterClosing(() => order.push('first'));

    unmount();
    vi.advanceTimersByTime(0);
    // Let popstate land (markedNow is now false, but flushAfterClose timer has not fired yet).
    await Promise.resolve();

    mod.afterClosing(() => order.push('second'));
    expect(order).toEqual([]);

    vi.advanceTimersByTime(0);
    expect(order).toEqual(['first', 'second']);
  });

  it('defers menu-triggered navigation via afterClosing so the new route is not popped by overlay unwind', async () => {
    const unmountMenu = mountOverlay(() => {});
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    // ContextMenu closes and queues navigation via afterClosing (e.g. Use this template / Edit / Space settings).
    unmountMenu();
    mod.afterClosing(() => {
      mockNavigate('/journal/new-entry', { state: { background: { pathname: '/journal' } } });
    });

    vi.advanceTimersByTime(0);
    await Promise.resolve();
    vi.advanceTimersByTime(0);

    expect(currentLocation.pathname).toBe('/journal/new-entry');
    expect(historyEntries.map((e) => e.path)).toEqual(['/journal', '/journal/new-entry']);
    expect((historyEntries[0].state as { overlay?: boolean } | null)?.overlay).toBeFalsy();
  });

  it('closes the top overlay on fast browser Back even when Router coalesces PUSH+POP without re-rendering BackStack', () => {
    const closeMenu = vi.fn();
    mountOverlay(closeMenu);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    // Simulate browser Back firing popstate back to `k0` while Router's startTransition coalesces PUSH+POP
    // and never triggers a BackStack re-render.
    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    expect(currentLocation.key).toBe('k0');
    for (const fn of [...popListeners]) fn();

    expect(closeMenu).toHaveBeenCalledTimes(1);
    // A subsequent re-render with the same key must NOT double-close anything.
    renderBackStack();
    expect(closeMenu).toHaveBeenCalledTimes(1);
  });

  it('does not double-close nested overlays [A, B] when fast Back triggers both onPop and a BackStack PUSH->POP re-render', () => {
    // Land on `k1` via PUSH so navigationType changes PUSH -> POP on Back.
    mockNavigate('/journal?vault=v1');
    renderBackStack();
    const baseIdx = historyIdx;
    const baseKey = currentLocation.key;

    const closeA = vi.fn();
    const closeB = vi.fn();
    mountOverlay(closeA);
    mountOverlay(closeB);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    // Fast Back lands on baseKey before BackStack rendered the overlay PUSH.
    historyIdx = baseIdx;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();

    // Only B closes; A stays open and gets re-marked with a new key.
    expect(closeB).toHaveBeenCalledTimes(1);
    expect(closeA).not.toHaveBeenCalled();
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);
    const remarkKey = (window.history.state as { key?: string }).key;

    // Now React Router commits the POP location render (baseKey, POP) -> must NOT double-close A.
    const savedLoc = currentLocation;
    const savedType = currentNavType;
    currentLocation = { pathname: '/journal', search: '?vault=v1', hash: '', state: null, key: baseKey };
    currentNavType = 'POP';
    renderBackStack();
    expect(closeA).not.toHaveBeenCalled();

    // Restore to the re-marked entry and verify a second Back closes A cleanly.
    currentLocation = savedLoc;
    currentNavType = savedType;
    expect(currentLocation.key).toBe(remarkKey);
    renderBackStack(); // commits remarkKey (PUSH)

    historyIdx = baseIdx;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();
    renderBackStack();
    expect(closeA).toHaveBeenCalledTimes(1);
  });

  it('does not double-close when a late passive effect for the popped mark flushes before the landed POP effect', () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    mountOverlay(closeA);
    mountOverlay(closeB);
    const poppedMarkLoc = { ...currentLocation };

    // Fast Back fires popstate before BackStack's passive effect ran for poppedMarkLoc.
    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    const landedPopLoc = { ...currentLocation };
    for (const fn of [...popListeners]) fn();

    expect(closeB).toHaveBeenCalledTimes(1);
    expect(closeA).not.toHaveBeenCalled();

    // Late passive effect for poppedMarkLoc (PUSH, overlay: true) runs, followed by landedPopLoc (POP).
    currentLocation = poppedMarkLoc;
    currentNavType = 'PUSH';
    renderBackStack();
    currentLocation = landedPopLoc;
    currentNavType = 'POP';
    renderBackStack();

    expect(closeA).not.toHaveBeenCalled();
    expect(closeB).toHaveBeenCalledTimes(1);
  });

  it('still closes a later overlay on slow Back after an earlier Router-coalesced fast Back to the same key', () => {
    const closeA = vi.fn();
    mountOverlay(closeA);
    // Coalesced fast Back to k0 (BackStack never renders k0).
    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();
    expect(closeA).toHaveBeenCalledTimes(1);

    // Later, overlay B opens, commits normally (slow Back), and pops back to k0.
    const closeB = vi.fn();
    mountOverlay(closeB);
    renderBackStack(); // commits B's mark (PUSH) -> clears stale handledPop

    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();
    renderBackStack();
    expect(closeB).toHaveBeenCalledTimes(1);
  });
});
