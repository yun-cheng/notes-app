import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { useBackToClose } from './backStack';
import { useEscapeToClose } from './useEscapeToClose';
import { currentVisualViewport, onVisualViewportChange, type VisualViewportSnapshot } from './useVisualViewport';

const EDGE_GAP = 8;
const ANCHOR_GAP = 6;
const MIN_HEIGHT = 80;
const CLAMP_FOOTROOM = MIN_HEIGHT + EDGE_GAP * 2;
const FLIP_UP_RATIO = 0.55;

export function popoverDirection(rect: Pick<DOMRect, 'bottom'>, vv: Pick<VisualViewportSnapshot, 'top' | 'height'>): 'up' | 'down' {
  return rect.bottom > vv.top + vv.height * FLIP_UP_RATIO ? 'up' : 'down';
}

export type PopoverStyle = CSSProperties & { '--popover-max-h': string };

/** Computes viewport-clamped fixed coordinates and `--popover-max-h` for a popover anchored beside `anchor`. */
export function computePopoverStyle(
  anchor: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  open: 'up' | 'down',
  width: number,
  end: boolean,
  vv: VisualViewportSnapshot,
): PopoverStyle {
  const spaceUp = Math.max(MIN_HEIGHT, anchor.top - vv.top - (EDGE_GAP + ANCHOR_GAP));
  const spaceDown = Math.max(MIN_HEIGHT, vv.bottom - anchor.bottom - (EDGE_GAP + ANCHOR_GAP));
  const openUp = open === 'up';
  const maxHeight = Math.round(Math.max(MIN_HEIGHT, Math.min(vv.height - EDGE_GAP * 2 - 4, openUp ? spaceUp : spaceDown)));
  const minBottom = vv.innerHeight - vv.bottom + EDGE_GAP;
  const maxBottom = vv.innerHeight - vv.top - CLAMP_FOOTROOM;
  const bottom = Math.max(minBottom, Math.min(vv.innerHeight - anchor.top + ANCHOR_GAP, maxBottom));
  const top = Math.max(vv.top + EDGE_GAP, Math.min(anchor.bottom + ANCHOR_GAP, vv.bottom - CLAMP_FOOTROOM));
  return {
    position: 'fixed',
    // Pass as a CSS custom property so `.style-menu.pick-menu` keeps its tighter desktop max-height via `min(...)`.
    '--popover-max-h': `${maxHeight}px`,
    overflowY: 'auto',
    ...(end
      ? { right: Math.max(EDGE_GAP, Math.min(vv.width - anchor.right, vv.width - width - EDGE_GAP)), left: 'auto' }
      : { left: Math.max(EDGE_GAP, Math.min(anchor.left, vv.width - width - EDGE_GAP)), right: 'auto' }),
    ...(openUp ? { top: 'auto', bottom } : { top, bottom: 'auto' }),
  };
}

/**
 * A small menu that opens from a button: below it, or above it in the lower part of the screen so it clears the
 * writing box. A press outside it or Escape closes it; its Escape comes before the page's own (stop picking,
 * close a sheet), so only the menu closes.
 */
export function usePopover<T extends HTMLElement = HTMLDivElement>(
  /** Escape's first say, as for leaving a step inside the menu: true when it's done that, so the menu stays open. */
  onEscape?: () => boolean,
) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const [open, setOpen] = useState<'down' | 'up' | null>(null);
  // Where the button and visual viewport were when opened (refreshed on visualViewport changes), for `fixedStyle`.
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [viewport, setViewport] = useState<VisualViewportSnapshot | null>(null);
  const triggerEl = useRef<HTMLElement | null>(null);
  const root = useRef<T>(null);
  // On a phone, back closes it before anything under it; Escape participates in the shared LIFO overlay stack.
  const isOpen = !!open;
  useBackToClose(() => setOpen(null), isOpen);
  useEscapeToClose(() => {
    if (!escape.current?.()) setOpen(null);
  }, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !root.current?.contains(e.target)) setOpen(null);
    };
    let raf = 0;
    const reposition = () => {
      const el = triggerEl.current;
      if (!el?.isConnected) return;
      const rect = el.getBoundingClientRect();
      const vv = currentVisualViewport();
      setAnchor((prev) =>
        prev && prev.top === rect.top && prev.bottom === rect.bottom && prev.left === rect.left && prev.right === rect.right ? prev : rect,
      );
      setViewport((prev) =>
        prev &&
        prev.innerHeight === vv.innerHeight &&
        prev.width === vv.width &&
        prev.height === vv.height &&
        prev.top === vv.top &&
        prev.bottom === vv.bottom
          ? prev
          : vv,
      );
      // Direction stays as opened, so the menu doesn't flip sides midway through a keyboard animation.
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && root.current?.contains(e.target)) return;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        reposition();
      });
    };
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const unsubVv = onVisualViewportChange(reposition);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('scroll', onScroll, { capture: true });
      unsubVv();
    };
  }, [isOpen]);

  const toggle = (e: MouseEvent<HTMLElement>) => {
    triggerEl.current = e.currentTarget;
    const rect = e.currentTarget.getBoundingClientRect();
    const vv = currentVisualViewport();
    setAnchor(rect);
    setViewport(vv);
    setOpen(open ? null : popoverDirection(rect, vv));
  };
  /** A fixed position beside the button, for a menu inside a box that would clip it, like a sheet that scrolls. */
  // `end`: lined up with the button's right edge, for a button at the right of its row.
  const fixedStyle = (width: number, end = false): PopoverStyle | undefined =>
    anchor && open && viewport ? computePopoverStyle(anchor, open, width, end, viewport) : undefined;
  const close = useCallback(() => setOpen(null), []);
  return { open, root, toggle, fixedStyle, close };
}
