import { useEffect } from 'react';

/** Minimum iOS visualViewport keyboard inset (px) to treat the soft keyboard as open. */
const KEYBOARD_OPEN_PX = 100;
/** Minimum Android Chrome `resizes-content` layout shrink (px) while editing to treat the keyboard as open. */
const ANDROID_RESIZE_MIN_PX = 120;
/** Above this scale, the user is pinch-zooming rather than opening a keyboard. */
const PINCH_ZOOM_SCALE = 1.01;
/** Smallest visual-viewport inset (px) worth publishing to CSS variables (filters sub-pixel browser rounding). */
const VISUAL_ACTIVE_MIN_PX = 8;
/** Floor for published `--vvh` so dialogs never collapse to 0px during transient viewport measurements. */
const MIN_VVH_PX = 120;

export interface VisualViewportSnapshot {
  innerWidth: number;
  innerHeight: number;
  width: number;
  height: number;
  top: number;
  bottom: number;
  scale: number;
}

export interface VisualViewportMetrics {
  /** Keyboard inset beneath the visual viewport (non-zero on iOS Safari; 0 on Android Chrome resizes-content & desktop). */
  kb: number;
  /** Visual viewport height (px) when an overlay keyboard or visual offset is active, else null (use CSS fallback 100dvh). */
  vvh: number | null;
  /** Visual viewport top offset (px) when non-zero, else null (use CSS fallback 0px). */
  vvTop: number | null;
  /** True when a mobile soft keyboard appears open (either iOS visualViewport inset or Android resizes-content shrink). */
  keyboardOpen: boolean;
}

/** True when `el` is an editable form control or contenteditable host that brings up a soft keyboard. */
export function isEditableElement(el: Element | null | undefined): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return !el.disabled;
  if (el instanceof HTMLInputElement) {
    if (el.disabled || el.readOnly) return false;
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'file', 'color', 'hidden'].includes(el.type);
  }
  return false;
}

/** Reads the current visual viewport (clamping negative iOS overscroll offsets and ignoring pinch-zoom). */
export function currentVisualViewport(): VisualViewportSnapshot {
  const innerWidth = window.innerWidth;
  const innerHeight = window.innerHeight;
  const vv = window.visualViewport;
  if (!vv || vv.scale > PINCH_ZOOM_SCALE) {
    return { innerWidth, innerHeight, width: innerWidth, height: innerHeight, top: 0, bottom: innerHeight, scale: vv?.scale ?? 1 };
  }
  const top = Math.max(0, vv.offsetTop);
  const bottom = Math.min(innerHeight, top + vv.height);
  return {
    innerWidth,
    innerHeight,
    width: vv.width,
    height: Math.max(0, bottom - top),
    top,
    bottom,
    scale: vv.scale,
  };
}

/** Subscribes to `visualViewport` resize/scroll and `window` resize, coalescing updates to one callback per frame. */
export function onVisualViewportChange(cb: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      cb();
    });
  };
  const vv = window.visualViewport;
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  return () => {
    if (frame) cancelAnimationFrame(frame);
    vv?.removeEventListener('resize', schedule);
    vv?.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
  };
}

/**
 * Computes CSS viewport/keyboard metrics from raw viewport measurements.
 * Pinch-zoom (`scale > 1.01`) and negative iOS rubber-band `offsetTop` are ignored so neither creates phantom insets.
 */
export function computeVisualViewportMetrics(opts: {
  innerHeight: number;
  visualHeight: number;
  visualOffsetTop: number;
  scale?: number;
  baselineHeight: number;
  editableFocused: boolean;
  coarsePointer?: boolean;
}): VisualViewportMetrics {
  const scale = opts.scale ?? 1;
  if (scale > PINCH_ZOOM_SCALE) {
    return { kb: 0, vvh: null, vvTop: null, keyboardOpen: false };
  }
  const clampedOffsetTop = Math.max(0, opts.visualOffsetTop);
  const kb = Math.max(0, Math.round(opts.innerHeight - opts.visualHeight - clampedOffsetTop));
  const vvTopPx = Math.round(clampedOffsetTop);
  const androidShrank =
    (opts.coarsePointer ?? true) && opts.editableFocused && opts.baselineHeight - opts.innerHeight >= ANDROID_RESIZE_MIN_PX;
  const visualActive = kb >= VISUAL_ACTIVE_MIN_PX || vvTopPx > 0;
  return {
    kb: visualActive ? kb : 0,
    vvh: visualActive ? Math.max(MIN_VVH_PX, Math.round(opts.visualHeight)) : null,
    vvTop: visualActive ? vvTopPx : null,
    keyboardOpen: kb >= KEYBOARD_OPEN_PX || androidShrank,
  };
}

/**
 * Publishes iOS visual-viewport geometry (`--vvh`, `--vv-top`, `--kb`) and `html.is-kb-open` to `:root` so
 * fixed dialogs, bottom sheets, docks, and popovers stay above the virtual keyboard on iOS Safari & Android Chrome.
 */
export function useVisualViewport() {
  useEffect(() => {
    const root = document.documentElement;
    let width = window.innerWidth;
    let baselineHeight = window.innerHeight;
    let last: VisualViewportMetrics | null = null;
    const coarse = window.matchMedia('(pointer: coarse)');

    const apply = () => {
      const editableFocused = isEditableElement(document.activeElement);
      if (window.innerWidth !== width || !editableFocused) {
        width = window.innerWidth;
        baselineHeight = window.innerHeight;
      } else if (window.innerHeight > baselineHeight) {
        baselineHeight = window.innerHeight;
      }
      const vv = window.visualViewport;
      const m = computeVisualViewportMetrics({
        innerHeight: window.innerHeight,
        visualHeight: vv?.height ?? window.innerHeight,
        visualOffsetTop: vv?.offsetTop ?? 0,
        scale: vv?.scale ?? 1,
        baselineHeight,
        editableFocused,
        coarsePointer: coarse.matches,
      });
      // Skip :root style mutations when nothing changed so scroll frames don't trigger full-document style recalc.
      if (last && last.vvh === m.vvh && last.vvTop === m.vvTop && last.kb === m.kb && last.keyboardOpen === m.keyboardOpen) {
        return;
      }
      last = m;
      if (m.vvh !== null) root.style.setProperty('--vvh', `${m.vvh}px`);
      else root.style.removeProperty('--vvh');
      if (m.vvTop !== null) root.style.setProperty('--vv-top', `${m.vvTop}px`);
      else root.style.removeProperty('--vv-top');
      if (m.kb > 0) root.style.setProperty('--kb', `${m.kb}px`);
      else root.style.removeProperty('--kb');
      root.classList.toggle('is-kb-open', m.keyboardOpen);
    };

    apply();
    const unsub = onVisualViewportChange(apply);
    let focusFrame = 0;
    const onFocusOut = (e: FocusEvent) => {
      // Input-to-input switches transiently clear document.activeElement; wait a frame so baselineHeight isn't reset mid-switch.
      if (e.relatedTarget instanceof Element && isEditableElement(e.relatedTarget)) return;
      if (focusFrame) cancelAnimationFrame(focusFrame);
      focusFrame = requestAnimationFrame(() => {
        focusFrame = 0;
        apply();
      });
    };
    document.addEventListener('focusin', apply);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      unsub();
      if (focusFrame) cancelAnimationFrame(focusFrame);
      document.removeEventListener('focusin', apply);
      document.removeEventListener('focusout', onFocusOut);
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vv-top');
      root.style.removeProperty('--kb');
      root.classList.remove('is-kb-open');
    };
  }, []);
}
