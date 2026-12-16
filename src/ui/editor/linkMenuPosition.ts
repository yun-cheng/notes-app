import { currentVisualViewport, type VisualViewportSnapshot } from '../useVisualViewport';

const LINK_MENU_MAX_WIDTH = 320;
const LINK_MENU_MARGIN = 12;
const LINK_MENU_CARET_GAP = 6;
const LINK_MENU_MIN_HEIGHT = 80;
const LINK_MENU_MIN_UPWARD_SPACE = 60;
const LINK_MENU_ROW_HEIGHT = 40;
const LINK_MENU_MAX_VIEWPORT_FRACTION = 0.4;
/** Where the caret is assumed to be, below the visual viewport's top, when the editor can't measure it. */
const LINK_MENU_FALLBACK_CARET_Y = 80;

export interface LinkMenuRect {
  left: number;
  top: number;
  bottom: number;
}

export interface LinkMenuViewport {
  innerWidth: number;
  innerHeight: number;
  visualWidth?: number;
  visualHeight?: number;
  visualOffsetTop?: number;
}

export type LinkMenuPosition = {
  left: number;
  maxHeight: number;
} & (
  | { top: number; bottom?: undefined }
  | { top?: undefined; bottom: number }
);

/** Computes viewport-clamped fixed coordinates for the `[[` card-link menu, flipping above the caret near the bottom. */
export function computeLinkMenuPosition(
  rect: LinkMenuRect | null | undefined,
  itemCount: number,
  viewport: LinkMenuViewport,
): LinkMenuPosition {
  const vw = viewport.visualWidth ?? viewport.innerWidth;
  const vh = viewport.visualHeight ?? viewport.innerHeight;
  const vTop = viewport.visualOffsetTop ?? 0;
  const vBottom = vTop + vh;
  const width = Math.min(LINK_MENU_MAX_WIDTH, vw - LINK_MENU_MARGIN * 2);
  const below = (rect?.bottom ?? (vTop + LINK_MENU_FALLBACK_CARET_Y)) + LINK_MENU_CARET_GAP;
  const above = (rect?.top ?? (vTop + LINK_MENU_FALLBACK_CARET_Y)) - LINK_MENU_CARET_GAP;
  const spaceAbove = Math.max(0, above - vTop - LINK_MENU_MARGIN);
  const spaceBelow = Math.max(0, vBottom - below - LINK_MENU_MARGIN);
  const estHeight = Math.min(vh * LINK_MENU_MAX_VIEWPORT_FRACTION, Math.max(1, itemCount) * LINK_MENU_ROW_HEIGHT + LINK_MENU_MARGIN);
  const openUp =
    below + estHeight > vBottom - LINK_MENU_MARGIN
    && spaceAbove > spaceBelow
    && spaceAbove >= LINK_MENU_MIN_UPWARD_SPACE;
  const maxHeight = Math.max(
    LINK_MENU_MIN_HEIGHT,
    Math.min(vh * LINK_MENU_MAX_VIEWPORT_FRACTION, openUp ? spaceAbove : spaceBelow),
  );
  const minClampInset = LINK_MENU_MIN_HEIGHT + LINK_MENU_MARGIN;
  return {
    left: Math.max(LINK_MENU_MARGIN, Math.min(rect?.left ?? LINK_MENU_MARGIN, vw - width - LINK_MENU_MARGIN)),
    maxHeight,
    // `position: fixed; bottom` anchors to the layout viewport (`innerHeight`), while `rect`/`vTop` use `visualViewport`.
    ...(openUp
      ? { bottom: Math.max(LINK_MENU_MARGIN, Math.min(viewport.innerHeight - above, viewport.innerHeight - vTop - minClampInset)) }
      : { top: Math.max(vTop + LINK_MENU_MARGIN, Math.min(below, vBottom - minClampInset)) }),
  };
}

/** The visual viewport as `computeLinkMenuPosition` takes it. */
export function linkMenuViewport(vv: VisualViewportSnapshot = currentVisualViewport()): LinkMenuViewport {
  return { innerWidth: vv.innerWidth, innerHeight: vv.innerHeight, visualWidth: vv.width, visualHeight: vv.height, visualOffsetTop: vv.top };
}

/** Whether two placements are the same, so following the viewport doesn't re-render a menu that didn't move. */
export function sameLinkMenuPosition(a: LinkMenuPosition, b: LinkMenuPosition): boolean {
  return a.left === b.left && a.top === b.top && a.bottom === b.bottom && a.maxHeight === b.maxHeight;
}
