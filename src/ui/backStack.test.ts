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
let backStackMountCleanup: EffectCleanup;
function runBackStackMountCleanup() {
  const fn = backStackMountCleanup;
  backStackMountCleanup = undefined;
  if (typeof fn === 'function') fn();
}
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
      backStackMountCleanup = fn();
      return;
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
  backStackMountCleanup = undefined;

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

  it('strips an initial marked overlay entry on page reload without calling navigate(-1) or arming thenReplace', async () => {
    vi.resetModules();
    historyEntries = [{ path: '/journal?vault=v1', state: { overlay: true }, key: 'k0' }];
    historyIdx = 0;
    currentNavType = 'POP';
    navigateCalls = [];
    popListeners = new Set();
    backStackLastRef = null;
    backStackMounted = false;
    syncWindowHistory();

    mod = await import('./backStack');
    // First mount sees `marked(location) === true` and replaces in place without `overlay`.
    renderBackStack();
    expect(currentNavType).toBe('REPLACE');
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeUndefined();

    // Subsequent effect commit for that REPLACE must NOT call `navigate(-1)` or arm `thenReplace`!
    renderBackStack();
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect(historyIdx).toBe(0);
  });

  it('dismissOverlaysHere unwinds overlays LIFO and isolates throwing close handlers', () => {
    const order: string[] = [];
    let unmount1: (() => void) | null = null;
    let unmount2: (() => void) | null = null;
    let unmount3: (() => void) | null = null;
    unmount1 = mountOverlay(() => {
      order.push('first');
      unmount1?.();
    });
    unmount2 = mountOverlay(() => {
      order.push('second-throws');
      unmount2?.();
      throw new Error('close boom');
    });
    unmount3 = mountOverlay(() => {
      order.push('third');
      unmount3?.();
    });

    expect(() => mod.dismissOverlaysHere()).not.toThrow();
    expect(order).toEqual(['third', 'second-throws', 'first']);
  });

  it('re-marks a lower overlay on stack even when the top overlay close handler throws on Back', () => {
    const closeBottom = vi.fn();
    mountOverlay(closeBottom);
    mountOverlay(() => {
      throw new Error('top boom');
    });
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    expect(() => {
      for (const fn of [...popListeners]) fn();
    }).toThrow('top boom');

    // Lower overlay's sentinel was still re-marked in `finally`, so a second Back closes it!
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);
    historyIdx = 0;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();
    expect(closeBottom).toHaveBeenCalledTimes(1);
  });

  it('strips [MARK] in place and flushes afterClosing when settling at history idx 0 instead of calling navigate(-1)', () => {
    // Force marked state at idx 0 (e.g. browser stripped prior entries).
    const unmount = mountOverlay(() => {});
    historyEntries = [{ path: '/journal', state: { overlay: true }, key: 'k0' }];
    historyIdx = 0;
    navigateCalls = [];
    syncWindowHistory();

    const order: string[] = [];
    mod.afterClosing(() => {
      order.push('throws');
      throw new Error('cb boom');
    });
    mod.afterClosing(() => order.push('runs'));

    unmount();
    vi.advanceTimersByTime(0);

    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeUndefined();
    expect(order).toEqual(['throws', 'runs']);
  });

  it('survives React StrictMode cleanup/remount while stripping an initial marked entry without calling navigate(-1)', async () => {
    vi.resetModules();
    historyEntries = [{ path: '/journal?vault=v1', state: { overlay: true }, key: 'k0' }];
    historyIdx = 0;
    currentNavType = 'POP';
    navigateCalls = [];
    popListeners = new Set();
    backStackLastRef = null;
    backStackMounted = false;
    backStackMountCleanup = undefined;
    syncWindowHistory();

    mod = await import('./backStack');
    // Mount #1: Effect #1 mounts, Effect #2 sees `!was && marked(location)` and schedules REPLACE.
    renderBackStack();
    expect(currentNavType).toBe('REPLACE');
    const replacedLoc = { ...currentLocation };

    // Simulate StrictMode Effect #1 cleanup + remount BEFORE the REPLACE commits.
    runBackStackMountCleanup();
    backStackMounted = false;
    currentLocation = { pathname: '/journal', search: '?vault=v1', hash: '', state: { overlay: true }, key: 'k0' };
    currentNavType = 'POP';
    renderBackStack();

    // Now the REPLACE commits: must NOT call `navigate(-1)` or arm `thenReplace`!
    currentLocation = replacedLoc;
    currentNavType = 'REPLACE';
    renderBackStack();

    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect(historyIdx).toBe(0);
  });

  it('does not deadlock afterClosing when BackStack unmounts and remounts under StrictMode', async () => {
    const unmount = mountOverlay(() => {});
    const ran: string[] = [];
    mod.afterClosing(() => ran.push('first'));

    // Simulate StrictMode unmount + remount while `pendingAfterClose` is non-empty.
    runBackStackMountCleanup();
    backStackMounted = false;
    renderBackStack();

    unmount();
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    expect(ran).toEqual(['first']);
  });

  it('recovers cleanly if overlay unwind lands on a newly-blocked hidden vault (never wedges unwinding or afterClosing)', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();
    // Navigate into hidden vault H at idx 1, then open overlay at idx 2.
    mockNavigate('/journal?vault=hiddenH');
    renderBackStack();
    const unmount = mountOverlay(() => {});
    renderBackStack();
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    // Hidden vault H becomes locked/blocked right as the overlay closes with an `afterClosing` callback.
    sh.setBlockedSpaceChecker((id) => id === 'hiddenH');
    const ran: string[] = [];
    mod.afterClosing(() => ran.push('flushed'));
    unmount();

    // Settle issues navigate(-1) -> lands on idx 1 (hiddenH) -> interceptSpacePop blocks & escapes to /journal!
    navigateCalls = [];
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    // Commit the escape `REPLACE` to `/journal` in BackStack: must NOT trigger a 2nd `navigate(-1)` or `thenReplace`!
    renderBackStack();

    // Escaped hiddenH to `/journal`, `[MARK]` is stripped, stayed at idx 1 with only 1 `navigate(-1)`, and `afterClosing` flushed!
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(1);
    expect(historyIdx).toBe(1);
    expect(window.location.pathname).toBe('/journal');
    expect(window.location.search).toBe('');
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeUndefined();
    expect(ran).toEqual(['flushed']);
    sh.setBlockedSpaceChecker(null);
  });

  it('strips a left-behind marked entry in place on POP when sitting at accountFloorIdx instead of calling navigate(-1)', async () => {
    const sh = await import('./spaceHistory');
    // Push a left-behind marked entry at idx 1, raise accountFloorIdx to 1, then push idx 2 and pop back to idx 1.
    mockNavigate('/journal', { state: { overlay: true } });
    renderBackStack();
    sh.resetSpaceHistory();
    expect(sh.getAccountFloorIdx()).toBe(1);
    mockNavigate('/settings');
    renderBackStack();
    navigateCalls = [];

    // Pop back to marked idx 1 (at accountFloorIdx): must strip `[MARK]` in place without calling `navigate(-1)`.
    historyIdx = 1;
    currentNavType = 'POP';
    syncWindowHistory();
    renderBackStack();
    renderBackStack();

    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect(historyIdx).toBe(1);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeUndefined();
  });

  it('strips [MARK] in place when settling at idx === accountFloorIdx > 0 without stepping below the account floor', async () => {
    const sh = await import('./spaceHistory');
    // Account A navigated to idx 1, then opened AccountMenu overlay at idx 2.
    mockNavigate('/journal?vault=acctA');
    renderBackStack();
    const unmount = mountOverlay(() => {});
    renderBackStack();
    expect(historyIdx).toBe(2);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBe(true);

    // Account switch raises accountFloorIdx to 2 while idx 2 is still marked.
    sh.resetSpaceHistory();
    expect(sh.getAccountFloorIdx()).toBe(2);
    navigateCalls = [];

    const ran: string[] = [];
    mod.afterClosing(() => ran.push('after-account-switch'));
    unmount();
    vi.advanceTimersByTime(0);

    // Must NOT call navigate(-1) across the account floor; strips [MARK] in place at idx 2 and flushes cleanly.
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect(historyIdx).toBe(2);
    expect((window.history.state as { usr?: { overlay?: boolean } }).usr?.overlay).toBeUndefined();
    expect(ran).toEqual(['after-account-switch']);
  });

  it('waits for async history.go(+1) bounce return before stripping [MARK] and flushing afterClosing on blocked unwind', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    // Advance to idx 1 (`/journal?vault=hiddenLock`), then open an overlay at idx 2 while active is `/settings` at idx 2.
    mockNavigate('/journal?vault=hiddenLock');
    renderBackStack();
    const unmount = mountOverlay(() => {});
    renderBackStack();
    expect(historyIdx).toBe(2);
    sh.syncSpaceHistoryOnCommit({ pathname: '/settings', search: '', hash: '', state: null, key: 'k2' });
    sh.setBlockedSpaceChecker((id) => id === 'hiddenLock');

    const goDeltas: number[] = [];
    let pendingBounce: (() => void) | null = null;
    const realHist = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      get: () => ({
        state: { usr: historyEntries[historyIdx].state, key: historyEntries[historyIdx].key, idx: historyIdx },
        go: (delta: number) => {
          goDeltas.push(delta);
          pendingBounce = () => {
            historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + delta));
            currentNavType = 'POP';
            for (const fn of [...popListeners]) fn();
          };
        },
      }),
      set: () => {
        // Keep async `history.go` proxy active across syncWindowHistory() calls during this test.
      },
    });

    try {
      const ran: string[] = [];
      mod.afterClosing(() => ran.push(`flushed@${historyIdx}`));
      unmount();
      vi.advanceTimersByTime(0);
      await Promise.resolve();

      // Async bounce is still in flight -> `afterClosing` MUST NOT flush early at blocked idx 1!
      expect(goDeltas).toEqual([1]);
      expect(ran).toEqual([]);
      expect(historyIdx).toBe(1);

      // Bounce lands back on idx 2 -> `[MARK]` strips in place and `afterClosing` flushes cleanly at idx 2!
      pendingBounce!();
      vi.advanceTimersByTime(0);
      expect(historyIdx).toBe(2);
      expect((historyEntries[2].state as { overlay?: boolean } | null)?.overlay).toBeUndefined();
      expect(ran).toEqual(['flushed@2']);
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, writable: true, value: realHist });
      sh.setBlockedSpaceChecker(null);
    }
  });

  it('blocks multi-step Back below accountFloorIdx or across Spaces even while an overlay is open (committed or pendingMarkKey)', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    // Account A at idx 0 (`/journal?vault=acctA`) and idx 1 (`/journal?vault=acctA2`).
    mockNavigate('/journal?vault=acctA');
    renderBackStack();
    mockNavigate('/settings');
    renderBackStack();
    // Account switch raises accountFloorIdx to 2.
    sh.resetSpaceHistory();
    expect(sh.getAccountFloorIdx()).toBe(2);

    // Account B opens an overlay on `/settings` (idx 3, overlay: true, both pendingMarkKey and committed).
    const closeOverlay = vi.fn();
    let unmountOverlay: (() => void) | null = null;
    unmountOverlay = mountOverlay(() => {
      closeOverlay();
      unmountOverlay?.();
    });
    renderBackStack();

    // Multi-step Back from idx 3 straight to idx 1 (Account A's `/journal?vault=acctA` below accountFloorIdx):
    // MUST be blocked by `interceptSpacePop` even while overlay is open, dismissing overlay & returning to `/settings`!
    historyIdx = 1;
    currentNavType = 'POP';
    syncWindowHistory();
    let stopped = false;
    for (const fn of [...popListeners]) {
      (fn as (e?: { stopImmediatePropagation: () => void }) => void)({
        stopImmediatePropagation: () => {
          stopped = true;
        },
      });
    }
    expect(stopped).toBe(true);
    expect(closeOverlay).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/settings');

    // Also test single-step Back from an open overlay onto a newly-locked hidden vault `/vault/hiddenH`:
    // MUST escape to `/journal` and dismiss the overlay instead of landing on `/vault/hiddenH`!
    mockNavigate('/vault/hiddenH');
    renderBackStack();
    const closeHiddenOverlay = vi.fn();
    let unmountHiddenOverlay: (() => void) | null = null;
    unmountHiddenOverlay = mountOverlay(() => {
      closeHiddenOverlay();
      unmountHiddenOverlay?.();
    });
    renderBackStack();
    sh.setBlockedSpaceChecker((id) => id === 'hiddenH');
    const hiddenIdx = historyIdx - 1;
    historyIdx = hiddenIdx;
    currentNavType = 'POP';
    syncWindowHistory();
    for (const fn of [...popListeners]) fn();
    renderBackStack();

    expect(closeHiddenOverlay).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/journal');
    expect(window.location.search).toBe('');
    sh.setBlockedSpaceChecker(null);
  });

  it('does not call navigate(-1) on REPLACE from a marked entry at accountFloorIdx and does not leak strippingMarkToKey after a blocked thenReplace', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    // Case A: REPLACE from a marked entry sitting at `accountFloorIdx` (> 0).
    mockNavigate('/journal?vault=v1');
    renderBackStack();
    const unmount1 = mountOverlay(() => {});
    renderBackStack();
    sh.resetSpaceHistory();
    expect(sh.getAccountFloorIdx()).toBe(2);
    unmount1();
    navigateCalls = [];
    // An in-place `REPLACE` commits at idx 2 (=== accountFloorIdx): must NOT call `navigate(-1)`!
    mockNavigate('/journal?vault=v2', { replace: true });
    renderBackStack();
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
    expect(historyIdx).toBe(2);

    // Case B: Blocked `thenReplace` unwind (locking hidden vault -> replace `/journal` -> navigate(-1) onto blocked hiddenH)
    // must NOT leak `strippingMarkToKey` onto a later unrelated overlay `REPLACE`!
    mockNavigate('/journal?vault=hiddenH');
    renderBackStack();
    const unmount2 = mountOverlay(() => {});
    renderBackStack();
    sh.setBlockedSpaceChecker((id) => id === 'hiddenH');
    unmount2();
    // Simulate PageOrNotHere replacing marked entry with unmarked `/journal`, triggering `thenReplace` + `navigate(-1)`.
    mockNavigate('/journal', { replace: true });
    renderBackStack();
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    sh.setBlockedSpaceChecker(null);

    // Later on a normal Space, open an overlay and perform an in-place filter `REPLACE`: `thenReplace` MUST still work!
    mockNavigate('/journal?vault=normalV');
    renderBackStack();
    const unmount3 = mountOverlay(() => {});
    renderBackStack();
    unmount3();
    navigateCalls = [];
    mockNavigate('/journal?vault=normalV&type=todo', { replace: true });
    renderBackStack();
    expect(navigateCalls.filter((c) => c === -1)).toHaveLength(1);
  });

  it('resyncs BackStack marked state after blocked multi-step Back bounces onto an unmarked entry so the next REPLACE does not step into another Space', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    // History: idx 0 Space A (`/journal?vault=spaceA`), idx 1 Space B (`/journal?vault=spaceB`, rootIdx = 1).
    historyEntries = [{ path: '/journal?vault=spaceA', state: null, key: 'k0' }];
    historyIdx = 0;
    syncWindowHistory();
    renderBackStack();
    mockNavigate('/settings');
    renderBackStack();
    sh.switchToSpace(mockNavigate as never, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    renderBackStack();
    expect(historyIdx).toBe(1);
    expect(sh.getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceB', rootIdx: 1, lastGoodIdx: 1 });

    // Open overlay in Space B -> pushes marked idx 2 (`last.current` in BackStack is now marked!).
    const closeOverlay = vi.fn();
    let unmountOverlay: (() => void) | null = null;
    unmountOverlay = mountOverlay(() => {
      closeOverlay();
      unmountOverlay?.();
    });
    renderBackStack();
    expect(historyIdx).toBe(2);

    // Wire `window.history.go` so bounceToLastGood moves back to idx 1 (unmarked Space B) without React Router seeing popstate.
    const realHist = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      get: () => ({
        state: { usr: historyEntries[historyIdx].state, key: historyEntries[historyIdx].key, idx: historyIdx },
        replaceState: (nextState: { usr?: unknown; key?: string }, _t: string, url?: string) => {
          historyEntries[historyIdx] = {
            path: url ?? historyEntries[historyIdx].path,
            state: nextState?.usr ?? null,
            key: nextState?.key ?? historyEntries[historyIdx].key,
          };
        },
        go: (delta: number) => {
          historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + delta));
          syncWindowHistory();
        },
      }),
      set: () => {},
    });

    try {
      // Multi-step Back from idx 2 straight to idx 0 (Space A): blocked, overlay dismissed, bounced to unmarked idx 1!
      historyIdx = 0;
      currentNavType = 'POP';
      syncWindowHistory();
      for (const fn of [...popListeners]) {
        (fn as (e?: { stopImmediatePropagation: () => void }) => void)({ stopImmediatePropagation: () => {} });
      }
      expect(closeOverlay).toHaveBeenCalledTimes(1);
      expect(historyIdx).toBe(1);

      // Flush `finishBlockedOverlayRecovery`: resyncs React Router / BackStack so `last.current` is unmarked!
      vi.advanceTimersByTime(0);
      renderBackStack();

      // Next in-place filter `REPLACE` in Space B MUST stay at idx 1 and NEVER call `navigate(-1)` into Space A!
      navigateCalls = [];
      mockNavigate('/journal?vault=spaceB&type=todo', { replace: true });
      renderBackStack();
      expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
      expect(historyIdx).toBe(1);
      expect(historyEntries[0].path).toBe('/journal?vault=spaceA');
      expect(historyEntries[1].path).toBe('/journal?vault=spaceB&type=todo');
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, writable: true, value: realHist });
    }
  });

  it('recovers without firing navigate(-1) when a blocked pop arrives between overlay unmount and scheduleSettle with a batched afterClosing REPLACE', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    // History: idx 0 Space A, idx 1 Space B (`rootIdx = 1`, `lastGoodIdx = 1`).
    historyEntries = [{ path: '/journal?vault=spaceA', state: null, key: 'k0' }];
    historyIdx = 0;
    syncWindowHistory();
    renderBackStack();
    mockNavigate('/settings');
    renderBackStack();
    sh.switchToSpace(mockNavigate as never, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    renderBackStack();

    // Open overlay at idx 2 (committed, so `lastCommittedMarked = true`), then unmount overlay + queue afterClosing REPLACE.
    const unmount = mountOverlay(() => {});
    renderBackStack();
    expect(historyIdx).toBe(2);

    const ran: string[] = [];
    mod.afterClosing(() => {
      ran.push('replaced');
      mockNavigate('/journal?vault=spaceC', { replace: true });
    });
    unmount(); // stack is now empty, scheduleSettle(0) pending, unwinding still false!

    // Before scheduleSettle runs, a blocked pop lands on idx 0 (Space A) and bounces asynchronously back to idx 1 (unmarked).
    let pendingBounce: (() => void) | null = null;
    const realHist = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      get: () => ({
        state: { usr: historyEntries[historyIdx].state, key: historyEntries[historyIdx].key, idx: historyIdx },
        replaceState: (nextState: { usr?: unknown; key?: string }, _t: string, url?: string) => {
          historyEntries[historyIdx] = {
            path: url ?? historyEntries[historyIdx].path,
            state: nextState?.usr ?? null,
            key: nextState?.key ?? historyEntries[historyIdx].key,
          };
        },
        go: (delta: number) => {
          pendingBounce = () => {
            historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + delta));
            currentNavType = 'POP';
            syncWindowHistory();
            let stopped = false;
            for (const fn of [...popListeners]) {
              if (stopped) break;
              (fn as (e?: { stopImmediatePropagation: () => void }) => void)({
                stopImmediatePropagation: () => {
                  stopped = true;
                },
              });
            }
          };
        },
      }),
      set: () => {},
    });

    try {
      const dispatchPop = () => {
        let stopped = false;
        for (const fn of [...popListeners]) {
          if (stopped) break;
          (fn as (e?: { stopImmediatePropagation: () => void }) => void)({
            stopImmediatePropagation: () => {
              stopped = true;
            },
          });
        }
      };

      navigateCalls = [];
      historyIdx = 0;
      currentNavType = 'POP';
      syncWindowHistory();
      dispatchPop();
      // scheduleSettle fires while bounce is in flight -> returns early without calling navigate(-1).
      vi.advanceTimersByTime(0);
      expect(ran).toEqual([]);

      // Bounce lands back on unmarked idx 1 -> finishBlockedOverlayRecovery resyncs + flushes afterClosing REPLACE in same turn.
      pendingBounce!();
      vi.advanceTimersByTime(0);
      expect(ran).toEqual(['replaced']);

      // React commits the batched final `REPLACE` to `/journal?vault=spaceC`: MUST NOT call `navigate(-1)` into Space A!
      renderBackStack();
      expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
      expect(historyIdx).toBe(1);
      expect(historyEntries[0].path).toBe('/journal?vault=spaceA');
      expect(historyEntries[1].path).toBe('/journal?vault=spaceC');
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, writable: true, value: realHist });
    }
  });

  it('flushes pendingAfterClose cleanly if an unmarked PUSH commits during pendingBlockedOverlayRecovery', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    historyEntries = [{ path: '/journal?vault=spaceA', state: null, key: 'k0' }];
    historyIdx = 0;
    syncWindowHistory();
    renderBackStack();
    mockNavigate('/settings');
    renderBackStack();
    sh.switchToSpace(mockNavigate as never, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    renderBackStack();

    const unmount = mountOverlay(() => {});
    renderBackStack();
    const ran: string[] = [];
    mod.afterClosing(() => ran.push('flushed-after-push'));
    unmount();

    const realHist = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      get: () => ({
        state: { usr: historyEntries[historyIdx].state, key: historyEntries[historyIdx].key, idx: historyIdx },
        replaceState: (nextState: { usr?: unknown; key?: string }, _t: string, url?: string) => {
          historyEntries[historyIdx] = {
            path: url ?? historyEntries[historyIdx].path,
            state: nextState?.usr ?? null,
            key: nextState?.key ?? historyEntries[historyIdx].key,
          };
        },
        go: () => {},
      }),
      set: () => {},
    });

    try {
      // Blocked pop lands on Space A (idx 0) and arms async bounce (`pendingBlockedOverlayRecovery = true`).
      historyIdx = 0;
      currentNavType = 'POP';
      syncWindowHistory();
      let stopped = false;
      for (const fn of [...popListeners]) {
        if (stopped) break;
        (fn as (e?: { stopImmediatePropagation: () => void }) => void)({
          stopImmediatePropagation: () => {
            stopped = true;
          },
        });
      }
      // `scheduleSettle` runs while bounce is in flight -> returns early.
      vi.advanceTimersByTime(0);
      expect(ran).toEqual([]);

      // Before bounce finishes, an unmarked PUSH commits -> cancels recovery AND flushes `pendingAfterClose`!
      mockNavigate('/settings');
      renderBackStack();
      vi.advanceTimersByTime(0);
      expect(ran).toEqual(['flushed-after-push']);
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, writable: true, value: realHist });
    }
  });

  it('does not fire thenReplace + navigate(-1) if an unmarked REPLACE commits during the 0ms recovery window after bounce settles', async () => {
    const sh = await import('./spaceHistory');
    sh.resetSpaceHistory();

    historyEntries = [{ path: '/journal?vault=spaceA', state: null, key: 'k0' }];
    historyIdx = 0;
    syncWindowHistory();
    renderBackStack();
    mockNavigate('/settings');
    renderBackStack();
    sh.switchToSpace(mockNavigate as never, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    renderBackStack();

    const closeOverlay = vi.fn();
    let unmountOverlay: (() => void) | null = null;
    unmountOverlay = mountOverlay(() => {
      closeOverlay();
      unmountOverlay?.();
    });
    renderBackStack();

    const realHist = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      get: () => ({
        state: { usr: historyEntries[historyIdx].state, key: historyEntries[historyIdx].key, idx: historyIdx },
        replaceState: (nextState: { usr?: unknown; key?: string }, _t: string, url?: string) => {
          historyEntries[historyIdx] = {
            path: url ?? historyEntries[historyIdx].path,
            state: nextState?.usr ?? null,
            key: nextState?.key ?? historyEntries[historyIdx].key,
          };
        },
        go: (delta: number) => {
          historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + delta));
          syncWindowHistory();
        },
      }),
      set: () => {},
    });

    try {
      // Blocked multi-step Back to idx 0 bounces synchronously back to idx 1 and schedules 0ms recovery.
      historyIdx = 0;
      currentNavType = 'POP';
      syncWindowHistory();
      let stopped = false;
      for (const fn of [...popListeners]) {
        if (stopped) break;
        (fn as (e?: { stopImmediatePropagation: () => void }) => void)({
          stopImmediatePropagation: () => {
            stopped = true;
          },
        });
      }
      expect(historyIdx).toBe(1);

      // BEFORE the 0ms recovery timer fires, an unmarked `REPLACE` commits in Space B!
      // Because `pendingBlockedOverlayRecovery` stays true across the 0ms window, it must NOT fire `navigate(-1)` into Space A!
      navigateCalls = [];
      mockNavigate('/journal?vault=spaceB&type=todo', { replace: true });
      renderBackStack();
      vi.advanceTimersByTime(0);

      expect(navigateCalls.filter((c) => c === -1)).toHaveLength(0);
      expect(historyIdx).toBe(1);
      expect(historyEntries[0].path).toBe('/journal?vault=spaceA');
      expect(historyEntries[1].path).toBe('/journal?vault=spaceB&type=todo');
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, writable: true, value: realHist });
    }
  });
});
