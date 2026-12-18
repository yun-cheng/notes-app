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
    state: { usr: entry.state, idx: historyIdx },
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

vi.mock('react', () => ({
  useRef: <T,>(initial: T) => ({ current: initial }),
  useEffect: (fn: () => EffectCleanup) => {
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
  mod.BackStack();
});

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
    expect(popListeners.size).toBe(0);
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
    const unmount = mountOverlay(() => {});
    const staleClose = vi.fn();
    const cancel = mod.afterClosing(staleClose);
    expect(popListeners.size).toBe(1);

    cancel();
    expect(popListeners.size).toBe(0);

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
});
