import { afterEach, describe, expect, it } from 'vitest';
import { LiveSync } from './live';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener() {}
  close() {
    this.closed = true;
  }
}

describe('LiveSync offline guards', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalEventSource = globalThis.EventSource;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(() => {
    FakeEventSource.instances = [];
    if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = originalDocument;
    if (originalEventSource === undefined) delete (globalThis as Record<string, unknown>).EventSource;
    else (globalThis as Record<string, unknown>).EventSource = originalEventSource;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  });

  it('does not open EventSource if the browser goes offline while awaiting getCursor, and reconnects on online', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let online = true;

    (globalThis as Record<string, unknown>).window = {
      addEventListener: (t: string, fn: () => void) => {
        if (!winListeners.has(t)) winListeners.set(t, new Set());
        winListeners.get(t)!.add(fn);
      },
      removeEventListener: (t: string, fn: () => void) => winListeners.get(t)?.delete(fn),
    };
    (globalThis as Record<string, unknown>).document = {
      visibilityState: 'visible',
      addEventListener: (t: string, fn: () => void) => {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t)!.add(fn);
      },
      removeEventListener: (t: string, fn: () => void) => docListeners.get(t)?.delete(fn),
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get: () => ({ onLine: online }),
    });
    (globalThis as Record<string, unknown>).EventSource = FakeEventSource;

    let resolveCursor!: (seq: number) => void;
    let cursorCalls = 0;
    const live = new LiveSync(
      'u-1',
      () => {
        cursorCalls++;
        if (cursorCalls === 1) return new Promise<number>((r) => (resolveCursor = r));
        return Promise.resolve(42);
      },
      async () => true,
    );

    const stop = live.start();
    // Browser goes offline before getCursor resolves.
    online = false;
    winListeners.get('offline')?.forEach((fn) => fn());
    resolveCursor(10);
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeEventSource.instances).toHaveLength(0);

    // Coming back online reconnects cleanly once.
    online = true;
    winListeners.get('online')?.forEach((fn) => fn());
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toContain('since=42');

    stop();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });
});
