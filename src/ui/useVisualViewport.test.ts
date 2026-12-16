import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeVisualViewportMetrics,
  currentVisualViewport,
  isEditableElement,
  onVisualViewportChange,
} from './useVisualViewport';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('computeVisualViewportMetrics', () => {
  it('leaves CSS fallbacks untouched when no keyboard is open', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 844,
        visualHeight: 844,
        visualOffsetTop: 0,
        baselineHeight: 844,
        editableFocused: false,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
  });

  it('publishes keyboard inset and visual viewport height on iOS Safari', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 844,
        visualHeight: 508,
        visualOffsetTop: 0,
        baselineHeight: 844,
        editableFocused: true,
      }),
    ).toEqual({ kb: 336, vvh: 508, vvTop: 0, keyboardOpen: true });
  });

  it('accounts for iOS visualViewport.offsetTop panning without double-counting kb', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 844,
        visualHeight: 508,
        visualOffsetTop: 80,
        baselineHeight: 844,
        editableFocused: true,
      }),
    ).toEqual({ kb: 256, vvh: 508, vvTop: 80, keyboardOpen: true });
  });

  it('ignores negative visualOffsetTop during iOS top rubber-band overscroll', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 844,
        visualHeight: 844,
        visualOffsetTop: -120,
        baselineHeight: 844,
        editableFocused: false,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
  });

  it('marks keyboardOpen on Android Chrome resizes-content without setting a redundant kb inset', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 490,
        visualHeight: 490,
        visualOffsetTop: 0,
        baselineHeight: 844,
        editableFocused: true,
        coarsePointer: true,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: true });
  });

  it('keeps keyboardOpen false on Android split-screen resize when no editable control is focused', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 490,
        visualHeight: 490,
        visualOffsetTop: 0,
        baselineHeight: 844,
        editableFocused: false,
        coarsePointer: true,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
  });

  it('distinguishes sub-threshold rounding, active visual inset, and keyboardOpen threshold', () => {
    expect(
      computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 837, visualOffsetTop: 0, baselineHeight: 844, editableFocused: false }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
    expect(
      computeVisualViewportMetrics({ innerHeight: 844, visualHeight: 790, visualOffsetTop: 0, baselineHeight: 844, editableFocused: false }),
    ).toEqual({ kb: 54, vvh: 790, vvTop: 0, keyboardOpen: false });
  });

  it('does not flag keyboardOpen on desktop vertical resize / DevTools dock', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 560,
        visualHeight: 560,
        visualOffsetTop: 0,
        baselineHeight: 900,
        editableFocused: true,
        coarsePointer: false,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
  });

  it('ignores pinch-zoom scale > 1 so zooming never squashes fixed overlays', () => {
    expect(
      computeVisualViewportMetrics({
        innerHeight: 844,
        visualHeight: 422,
        visualOffsetTop: 100,
        scale: 2,
        baselineHeight: 844,
        editableFocused: false,
      }),
    ).toEqual({ kb: 0, vvh: null, vvTop: null, keyboardOpen: false });
  });
});

describe('isEditableElement', () => {
  it('recognizes editable text inputs, textareas, selects, and contenteditable hosts', () => {
    class FakeHTMLElement {
      isContentEditable = false;
    }
    class FakeTextArea extends FakeHTMLElement {
      disabled = false;
    }
    class FakeSelect extends FakeHTMLElement {
      disabled = false;
    }
    class FakeInput extends FakeHTMLElement {
      disabled = false;
      readOnly = false;
      constructor(public type: string) {
        super();
      }
    }
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('HTMLTextAreaElement', FakeTextArea);
    vi.stubGlobal('HTMLSelectElement', FakeSelect);
    vi.stubGlobal('HTMLInputElement', FakeInput);

    expect(isEditableElement(null)).toBe(false);
    expect(isEditableElement({} as Element)).toBe(false);

    const editableDiv = new FakeHTMLElement();
    editableDiv.isContentEditable = true;
    expect(isEditableElement(editableDiv as unknown as Element)).toBe(true);

    const ta = new FakeTextArea();
    expect(isEditableElement(ta as unknown as Element)).toBe(true);
    ta.disabled = true;
    expect(isEditableElement(ta as unknown as Element)).toBe(false);

    expect(isEditableElement(new FakeSelect() as unknown as Element)).toBe(true);
    expect(isEditableElement(new FakeInput('text') as unknown as Element)).toBe(true);
    expect(isEditableElement(new FakeInput('search') as unknown as Element)).toBe(true);
    expect(isEditableElement(new FakeInput('checkbox') as unknown as Element)).toBe(false);
    expect(isEditableElement(new FakeInput('radio') as unknown as Element)).toBe(false);
    expect(isEditableElement(new FakeInput('range') as unknown as Element)).toBe(false);

    const ro = new FakeInput('text');
    ro.readOnly = true;
    expect(isEditableElement(ro as unknown as Element)).toBe(false);
  });
});

describe('currentVisualViewport & onVisualViewportChange', () => {
  it('clamps negative offsetTop and overflowed bottom, and ignores pinch-zoom', () => {
    vi.stubGlobal('window', {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: { width: 390, height: 844, offsetTop: -60, scale: 1 },
    });
    expect(currentVisualViewport()).toEqual({
      innerWidth: 390,
      innerHeight: 844,
      width: 390,
      height: 844,
      top: 0,
      bottom: 844,
      scale: 1,
    });

    vi.stubGlobal('window', {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: { width: 390, height: 844, offsetTop: 60, scale: 1 },
    });
    expect(currentVisualViewport()).toMatchObject({ top: 60, bottom: 844, height: 784 });

    vi.stubGlobal('window', {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: { width: 195, height: 422, offsetTop: 100, scale: 2 },
    });
    expect(currentVisualViewport()).toEqual({
      innerWidth: 390,
      innerHeight: 844,
      width: 390,
      height: 844,
      top: 0,
      bottom: 844,
      scale: 2,
    });
  });

  it('coalesces multiple events per frame and cleans up listeners on unsubscribe', () => {
    const vvListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const makeTarget = (map: Map<string, Set<() => void>>) => ({
      addEventListener: (type: string, fn: () => void) => {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        map.get(type)?.delete(fn);
      },
    });
    const frames: (() => void)[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
      frames.push(fn);
      return frames.length;
    });
    const cancelSpy = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancelSpy);
    vi.stubGlobal('window', { ...makeTarget(winListeners), visualViewport: makeTarget(vvListeners) });

    const cb = vi.fn();
    const unsub = onVisualViewportChange(cb);
    vvListeners.get('resize')?.forEach((fn) => fn());
    vvListeners.get('scroll')?.forEach((fn) => fn());
    winListeners.get('resize')?.forEach((fn) => fn());
    expect(cb).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);

    frames[0]();
    expect(cb).toHaveBeenCalledTimes(1);

    vvListeners.get('scroll')?.forEach((fn) => fn());
    unsub();
    expect(cancelSpy).toHaveBeenCalledWith(2);
    expect(vvListeners.get('resize')?.size).toBe(0);
    expect(vvListeners.get('scroll')?.size).toBe(0);
    expect(winListeners.get('resize')?.size).toBe(0);
  });
});
