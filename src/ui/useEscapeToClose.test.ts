import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectCleanup = (() => void) | void;
type KeyListener = (e: KeyboardEvent) => void;

let lastCleanup: EffectCleanup;
let captureListeners: Set<KeyListener>;
let addCalls: Array<{ type: string; capture: boolean }>;
let removeCalls: Array<{ type: string; capture: boolean }>;

vi.mock('react', () => ({
  useRef: <T,>(initial: T) => ({ current: initial }),
  useEffect: (fn: () => EffectCleanup) => {
    lastCleanup = fn();
  },
}));

let mod: typeof import('./useEscapeToClose');

function mount(onClose: () => void, enabled = true): () => void {
  lastCleanup = undefined;
  mod.useEscapeToClose(onClose, enabled);
  const cleanup = lastCleanup as EffectCleanup;
  return () => {
    if (typeof cleanup === 'function') cleanup();
  };
}

function makeKeyEvent(init: { key: string; isComposing?: boolean; keyCode?: number }) {
  const preventDefault = vi.fn();
  const stopImmediatePropagation = vi.fn();
  const event = {
    key: init.key,
    isComposing: init.isComposing ?? false,
    keyCode: init.keyCode ?? 0,
    preventDefault,
    stopImmediatePropagation,
  } as unknown as KeyboardEvent;
  return { event, preventDefault, stopImmediatePropagation };
}

function dispatchKeyDown(init: { key: string; isComposing?: boolean; keyCode?: number }) {
  const created = makeKeyEvent(init);
  for (const listener of [...captureListeners]) {
    listener(created.event);
  }
  return created;
}

beforeEach(async () => {
  vi.resetModules();
  lastCleanup = undefined;
  captureListeners = new Set();
  addCalls = [];
  removeCalls = [];

  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: KeyListener, capture?: boolean) => {
      addCalls.push({ type, capture: !!capture });
      if (type === 'keydown' && capture) captureListeners.add(fn);
    },
    removeEventListener: (type: string, fn: KeyListener, capture?: boolean) => {
      removeCalls.push({ type, capture: !!capture });
      if (type === 'keydown' && capture) captureListeners.delete(fn);
    },
  });

  mod = await import('./useEscapeToClose');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useEscapeToClose', () => {
  it('ignores CJK IME Escape presses (isComposing: true and Safari keyCode: 229)', () => {
    const onClose = vi.fn();
    const unmount = mount(onClose);

    const composingEvt = dispatchKeyDown({ key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(composingEvt.preventDefault).not.toHaveBeenCalled();
    expect(composingEvt.stopImmediatePropagation).not.toHaveBeenCalled();

    const safariImeEvt = dispatchKeyDown({ key: 'Escape', isComposing: false, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(safariImeEvt.preventDefault).not.toHaveBeenCalled();
    expect(safariImeEvt.stopImmediatePropagation).not.toHaveBeenCalled();

    const realEscape = dispatchKeyDown({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(realEscape.preventDefault).toHaveBeenCalledTimes(1);
    expect(realEscape.stopImmediatePropagation).toHaveBeenCalledTimes(1);

    unmount();
    expect(captureListeners.size).toBe(0);
  });

  it('closes stacked overlays strictly in LIFO order with a single capture listener', () => {
    const order: string[] = [];
    let unmountInner: (() => void) | null = null;
    let unmountOuter: (() => void) | null = null;

    const onCloseOuter = vi.fn(() => {
      order.push('outer');
      unmountOuter?.();
    });
    const onCloseInner = vi.fn(() => {
      order.push('inner');
      unmountInner?.();
    });

    unmountOuter = mount(onCloseOuter);
    unmountInner = mount(onCloseInner);

    expect(addCalls).toEqual([{ type: 'keydown', capture: true }]);
    expect(captureListeners.size).toBe(1);

    const first = dispatchKeyDown({ key: 'Escape' });
    expect(onCloseInner).toHaveBeenCalledTimes(1);
    expect(onCloseOuter).not.toHaveBeenCalled();
    expect(first.preventDefault).toHaveBeenCalledTimes(1);
    expect(first.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(captureListeners.size).toBe(1);

    const second = dispatchKeyDown({ key: 'Escape' });
    expect(onCloseInner).toHaveBeenCalledTimes(1);
    expect(onCloseOuter).toHaveBeenCalledTimes(1);
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    expect(second.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['inner', 'outer']);
    expect(captureListeners.size).toBe(0);
    expect(removeCalls).toEqual([{ type: 'keydown', capture: true }]);
  });

  it('ignores non-Escape keys and disabled hooks', () => {
    const disabledClose = vi.fn();
    const unmountDisabled = mount(disabledClose, false);
    expect(captureListeners.size).toBe(0);

    const activeClose = vi.fn();
    const unmountActive = mount(activeClose, true);
    const enterEvt = dispatchKeyDown({ key: 'Enter' });
    expect(activeClose).not.toHaveBeenCalled();
    expect(enterEvt.preventDefault).not.toHaveBeenCalled();
    expect(enterEvt.stopImmediatePropagation).not.toHaveBeenCalled();

    unmountDisabled();
    unmountActive();
    expect(captureListeners.size).toBe(0);
  });
});
