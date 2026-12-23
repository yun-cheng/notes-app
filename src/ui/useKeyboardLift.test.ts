import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectCleanup = (() => void) | void;
let lastCleanup: EffectCleanup;

vi.mock('react', () => ({
  useEffect: (fn: () => EffectCleanup) => {
    lastCleanup = fn();
  },
}));

describe('useKeyboardLift', () => {
  let resizeListeners: Set<() => void>;
  let scrollListeners: Set<() => void>;
  let scrollToSpy: ReturnType<typeof vi.fn>;
  let winState: { innerHeight: number; innerWidth: number; scrollY: number };

  beforeEach(async () => {
    vi.resetModules();
    lastCleanup = undefined;
    resizeListeners = new Set();
    scrollListeners = new Set();
    scrollToSpy = vi.fn(({ top }: { top: number }) => {
      winState.scrollY = top;
    });
    winState = { innerHeight: 800, innerWidth: 390, scrollY: 500 };

    vi.stubGlobal('window', {
      get innerHeight() {
        return winState.innerHeight;
      },
      get innerWidth() {
        return winState.innerWidth;
      },
      get scrollY() {
        return winState.scrollY;
      },
      scrollTo: scrollToSpy,
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'resize') resizeListeners.add(fn);
        if (type === 'scroll') scrollListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === 'resize') resizeListeners.delete(fn);
        if (type === 'scroll') scrollListeners.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      activeElement: { closest: (sel: string) => (sel === '.journal-dock' ? {} : null) },
    });
  });

  afterEach(() => {
    if (typeof lastCleanup === 'function') lastCleanup();
    vi.unstubAllGlobals();
  });

  it('resets lifted state on orientation change so a later height increase does not jump scroll', async () => {
    const { useKeyboardLift } = await import('./useKeyboardLift');
    useKeyboardLift(true);

    // Soft keyboard opens (height shrinks by 300px while focused in .journal-dock): lifts scroll by +300.
    winState.innerHeight = 500;
    for (const fn of resizeListeners) fn();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(winState.scrollY).toBe(800);

    // Orientation changes (width changes 390 -> 800): must reset lifted=false and not scroll.
    winState.innerWidth = 800;
    winState.innerHeight = 390;
    for (const fn of resizeListeners) fn();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);

    // Later unrelated viewport growth (+200px) must NOT scroll back down because lifted was cleared on rotation.
    winState.innerHeight = 590;
    for (const fn of resizeListeners) fn();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
  });
});
