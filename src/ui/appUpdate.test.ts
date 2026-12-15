import { describe, expect, it, vi } from 'vitest';
import { applyAppUpdate, resolveUpdateCheck, type SwRegistrationLike, type SwWorkerLike } from './appUpdate';

vi.mock('virtual:pwa-register', () => ({ registerSW: vi.fn() }));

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
  it('reports offline immediately when disconnected', async () => {
    const res = await resolveUpdateCheck({ online: false, version: 'abc123456789', registration: undefined });
    expect(res.step).toBe('offline');
  });

  it('distinguishes dev server from built copy when no service worker is registered', async () => {
    const dev = await resolveUpdateCheck({ online: true, version: 'dev', registration: undefined });
    expect(dev.step).toBe('unsupported');
    expect(dev.message).toMatch(/Development build/i);

    const built = await resolveUpdateCheck({ online: true, version: 'abc123456789', registration: undefined });
    expect(built.step).toBe('unsupported');
    expect(built.message).toMatch(/refresh/i);
  });

  it('reports available immediately if a worker is already waiting', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const reg: SwRegistrationLike = { installing: null, waiting: makeWorker('installed'), update };
    const res = await resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('available');
    expect(update).not.toHaveBeenCalled();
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
    const res = await resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg, installWaitMs: 500 });
    expect(res.step).toBe('available');
  });

  it('reports up-to-date when update() finds no newer worker', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: null, update: vi.fn().mockResolvedValue(undefined) };
    const res = await resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('up-to-date');
  });

  it('reports error when registration.update() rejects', async () => {
    const reg: SwRegistrationLike = { installing: null, waiting: null, update: vi.fn().mockRejectedValue(new Error('network')) };
    const res = await resolveUpdateCheck({ online: true, version: 'abc123456789', registration: reg });
    expect(res.step).toBe('error');
  });
});

describe('applyAppUpdate', () => {
  it('flushes storage, posts SKIP_WAITING, and reloads once on controllerchange', async () => {
    const waiting = makeWorker('installed');
    const reg: SwRegistrationLike = { installing: null, waiting, update: vi.fn() };
    const flush = vi.fn().mockResolvedValue(undefined);
    const reload = vi.fn();
    let triggerControllerChange: (() => void) | undefined;

    await applyAppUpdate({
      registration: reg,
      flush,
      reload,
      onControllerChange: (cb) => {
        triggerControllerChange = cb;
      },
    });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(reload).not.toHaveBeenCalled();
    triggerControllerChange?.();
    triggerControllerChange?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
