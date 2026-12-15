import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwRegistrationLike, SwWorkerLike } from './appUpdate';

const registerSWMock = vi.fn();
vi.mock('virtual:pwa-register', () => ({
  registerSW: (...args: unknown[]) => registerSWMock(...args),
}));

// appUpdate.ts keeps module-level state (in-flight apply, one-time SW registration), so each test gets a fresh copy.
let mod: typeof import('./appUpdate');
beforeEach(async () => {
  vi.resetModules();
  registerSWMock.mockClear();
  mod = await import('./appUpdate');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeWorker(initialState = 'installing'): SwWorkerLike & { setState: (s: string) => void; posted: unknown[] } {
  const listeners = new Set<() => void>();
  const posted: unknown[] = [];
  const worker = {
    state: initialState,
    posted,
    addEventListener(_type: 'statechange', fn: () => void) {
      listeners.add(fn);
    },
    removeEventListener(_type: 'statechange', fn: () => void) {
      listeners.delete(fn);
    },
    postMessage(msg: unknown) {
      posted.push(msg);
    },
    setState(next: string) {
      worker.state = next;
      for (const fn of [...listeners]) fn();
    },
  };
  return worker;
}

describe('resolveUpdateCheck', () => {
  it('reports offline when disconnected and no update is already waiting', async () => {
    const res = await mod.resolveUpdateCheck({ online: false, version: 'abc123456789', registration: undefined });
    expect(res.step).toBe('offline');
  });

  it('still reports available while offline if a worker is already waiting', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: makeWorker('installed'), update: vi.fn() };
    const res = await mod.resolveUpdateCheck({ online: false, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('available');
  });

  it('distinguishes dev server from built copy when no service worker is registered', async () => {
    const dev = await mod.resolveUpdateCheck({ online: true, version: 'dev', registration: undefined });
    expect(dev.step).toBe('unsupported');
    expect(dev.message).toMatch(/Development build/i);

    const built = await mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: undefined });
    expect(built.step).toBe('unsupported');
    expect(built.message).toMatch(/refresh/i);
  });

  it('waits for a newly installing worker and reports available once installed', async () => {
    const worker = makeWorker('installing');
    const reg: SwRegistrationLike = {
      installing: null,
      waiting: null,
      async update() {
        reg.installing = worker;
        queueMicrotask(() => {
          reg.installing = null;
          reg.waiting = worker;
          worker.setState('installed');
        });
      },
    };
    const res = await mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg, installWaitMs: 500 });
    expect(res.step).toBe('available');
  });

  it('does not report up-to-date if installing times out or becomes redundant', async () => {
    vi.useFakeTimers();

    const slowWorker = makeWorker('installing');
    const slowReg: SwRegistrationLike = {
      installing: null,
      waiting: null,
      async update() {
        slowReg.installing = slowWorker;
      },
    };
    const timedOutPromise = mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: slowReg, installWaitMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const timedOut = await timedOutPromise;
    expect(timedOut.step).toBe('downloading');
    expect(timedOut.message).toMatch(/downloading/i);

    const failedWorker = makeWorker('installing');
    const failedReg: SwRegistrationLike = {
      installing: null,
      waiting: null,
      async update() {
        failedReg.installing = failedWorker;
        globalThis.setTimeout(() => {
          failedReg.installing = null;
          failedWorker.setState('redundant');
        }, 10);
      },
    };
    const failedPromise = mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: failedReg, installWaitMs: 500 });
    await vi.advanceTimersByTimeAsync(10);
    const failed = await failedPromise;
    expect(failed.step).toBe('error');
  });

  it('reports up-to-date when update() finds no newer worker', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: null, update: vi.fn().mockResolvedValue(undefined) };
    const res = await mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('up-to-date');
  });

  it('reports error when registration.update() rejects', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: null, update: vi.fn().mockRejectedValue(new Error('network')) };
    const res = await mod.resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('error');
  });
});

describe('applyAppUpdate', () => {
  it('flushes storage, guards concurrent calls, posts SKIP_WAITING once, and reloads once on controllerchange', async () => {
    const waiting = makeWorker('installed');
    const reg: SwRegistrationLike = { installing: null, waiting, update: vi.fn() };
    const flush = vi.fn().mockRejectedValue(new Error('storage busy'));
    const reload = vi.fn();
    let triggerControllerChange: (() => void) | undefined;

    await Promise.all([
      mod.applyAppUpdate({
        registration: reg,
        flush,
        reload,
                controllerWaitMs: 500,
        onControllerChange: (cb) => {
          triggerControllerChange = cb;
        },
      }),
      mod.applyAppUpdate({ registration: reg, flush, reload }),
    ]);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(reload).not.toHaveBeenCalled();
    triggerControllerChange?.();
    triggerControllerChange?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('waits for an installing worker before sending SKIP_WAITING', async () => {
    vi.useFakeTimers();
    const installing = makeWorker('installing');
    const reg: SwRegistrationLike = { installing, waiting: null, update: vi.fn() };
    const reload = vi.fn();
    let triggerControllerChange: (() => void) | undefined;

    globalThis.setTimeout(() => {
      reg.installing = null;
      reg.waiting = installing;
      installing.setState('installed');
    }, 10);

    const p = mod.applyAppUpdate({
      registration: reg,
      flush: vi.fn().mockResolvedValue(undefined),
      reload,
            controllerWaitMs: 500,
      onControllerChange: (cb) => {
        triggerControllerChange = cb;
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    await p;

    expect(installing.posted).toEqual([{ type: 'SKIP_WAITING' }]);
    triggerControllerChange?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('falls back to reload after controllerWaitMs if controllerchange never fires', async () => {
    vi.useFakeTimers();
    const waiting = makeWorker('installed');
    const reg: SwRegistrationLike = { installing: null, waiting, update: vi.fn() };
    const reload = vi.fn();

    await mod.applyAppUpdate({
      registration: reg,
      flush: vi.fn().mockResolvedValue(undefined),
      reload,
            controllerWaitMs: 100,
      onControllerChange: () => {},
    });

    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads directly when no waiting worker exists', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: null, update: vi.fn() };
    const reload = vi.fn();
    await mod.applyAppUpdate({
      registration: reg,
      flush: vi.fn().mockResolvedValue(undefined),
      reload,
          });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('startAppUpdates', () => {
  it('registers the service worker only once across remounts and routes onNeedRefresh to the active callback', () => {
    const listeners = new Map<string, Set<() => void>>();
    const stubWindow = {
      setInterval: vi.fn().mockReturnValue(1),
      clearInterval: vi.fn(),
    };
    const stubDocument = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal('window', stubWindow);
    vi.stubGlobal('document', stubDocument);

    const first = vi.fn();
    const second = vi.fn();
    const stop1 = mod.startAppUpdates(first);
    stop1();
    const stop2 = mod.startAppUpdates(second);

    expect(registerSWMock).toHaveBeenCalledTimes(1);
    const callbacks = registerSWMock.mock.calls[0][0] as { onNeedRefresh: () => void };
    callbacks.onNeedRefresh();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    stop2();
    expect(stubWindow.clearInterval).toHaveBeenCalledTimes(2);
  });
});
