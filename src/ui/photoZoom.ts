import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type TouchEvent as ReactTouchEvent } from 'react';

export const MAX_ZOOM = 6;
const DOUBLE_CLICK_ZOOM = 2.5;
const SWIPE_IGNORE = '.viewer__strip, .viewer__info, .viewer__bar, .viewer__caption, .viewer__social, .viewer__stack-bar, .photo-editor, .context-menu, .reaction-menu, button, input, textarea, select';

/**
 * Decides whether a completed touch swipe should page to the next (+1) or previous (-1) photo, or stay (0).
 * Triggers on either a deliberate drag (>= 56 px) or a quick horizontal flick (>= 28 px at >= 0.35 px/ms)
 * that is clearly more horizontal than vertical.
 */
export function swipeStep(dx: number, dy: number, elapsedMs: number): -1 | 0 | 1 {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < 28 || absX <= absY * 1.2) return 0;
  const speed = absX / Math.max(1, elapsedMs);
  if (absX >= 56 || speed >= 0.35) return dx < 0 ? 1 : -1;
  return 0;
}

/**
 * Horizontal touch swipe for paging through photos/videos when fitted (not zoomed, single finger).
 * Tracks a live `dragX` offset so the media follows the user's finger and snaps back on short drags, while
 * exposing `suppressClick` so ending a swipe on the backdrop never accidentally closes the viewer.
 */
export function useTouchSwipe({ enabled, onStep }: { enabled: boolean; onStep: (delta: -1 | 1) => void }) {
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const track = useRef<{ x: number; y: number; at: number; locked: boolean; cancelled: boolean } | null>(null);
  const suppressUntil = useRef(0);

  useEffect(() => {
    if (!enabled) {
      track.current = null;
      setDragging(false);
      setDragX(0);
    }
  }, [enabled]);

  const onTouchStart = (e: ReactTouchEvent) => {
    if (!enabled || e.touches.length !== 1) {
      track.current = null;
      setDragging(false);
      setDragX(0);
      return;
    }
    if (e.target instanceof Element && e.target.closest(SWIPE_IGNORE)) {
      track.current = null;
      return;
    }
    const t = e.touches[0];
    track.current = { x: t.clientX, y: t.clientY, at: performance.now(), locked: false, cancelled: false };
  };

  const onTouchMove = (e: ReactTouchEvent) => {
    const cur = track.current;
    if (!cur || cur.cancelled) return;
    if (!enabled || e.touches.length !== 1) {
      cur.cancelled = true;
      setDragging(false);
      setDragX(0);
      return;
    }
    const t = e.touches[0];
    const dx = t.clientX - cur.x;
    const dy = t.clientY - cur.y;
    if (!cur.locked) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2) {
        cur.locked = true;
        setDragging(true);
      } else {
        cur.cancelled = true;
        return;
      }
    }
    setDragX(dx);
  };

  const finish = (e: ReactTouchEvent, cancelled: boolean) => {
    const cur = track.current;
    track.current = null;
    setDragging(false);
    setDragX(0);
    if (!cur || cur.cancelled || !cur.locked || cancelled) return;
    suppressUntil.current = performance.now() + 350;
    const t = e.changedTouches[0];
    if (!t) return;
    const dir = swipeStep(t.clientX - cur.x, t.clientY - cur.y, performance.now() - cur.at);
    if (dir !== 0) onStep(dir);
  };

  const style: CSSProperties | undefined =
    dragX !== 0
      ? { transform: `translateX(${dragX}px)`, transition: dragging ? 'none' : 'transform 180ms ease-out' }
      : undefined;

  return {
    dragX,
    dragging,
    style,
    suppressClick: () => performance.now() < suppressUntil.current,
    handlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd: (e: ReactTouchEvent) => finish(e, false),
      onTouchCancel: (e: ReactTouchEvent) => finish(e, true),
    },
  };
}

export interface Zoom {
  scale: number;
  x: number;
  y: number;
}

export const FIT: Zoom = { scale: 1, x: 0, y: 0 };

/** How far the photo may move at a zoom: no further than its own edges reach, so some of it always fills its place. */
export function clampZoom(z: Zoom, width: number, height: number): Zoom {
  const scale = Math.min(MAX_ZOOM, Math.max(1, z.scale));
  if (scale === 1) return FIT;
  const mx = (width * (scale - 1)) / 2;
  const my = (height * (scale - 1)) / 2;
  return { scale, x: Math.min(mx, Math.max(-mx, z.x)), y: Math.min(my, Math.max(-my, z.y)) };
}

/**
 * Zoomed to `scale` keeping the point under (`px`, `py`) where it is. `cx`, `cy` is the middle of the photo as it
 * sits now; the photo scales from its middle.
 */
export function zoomAt(z: Zoom, scale: number, px: number, py: number, cx: number, cy: number): Zoom {
  const k = scale / z.scale;
  // The middle without the move: where the photo would sit at no zoom.
  const ox = cx - z.x;
  const oy = cy - z.y;
  return { scale, x: px - ox - (px - cx) * k, y: py - oy - (py - cy) * k };
}

/**
 * Zoom for a photo shown full screen: the wheel (and a trackpad pinch, which the browser sends as a wheel with Ctrl)
 * zooms around the pointer, a drag moves a zoomed photo, two fingers pinch, a double-click goes between fitted and
 * zoomed in, and + - 0 do it from the keyboard. Back to fitted whenever `key` (the photo shown) changes.
 */
export function usePhotoZoom(key: string) {
  const [zoom, setZoom] = useState<Zoom>(FIT);
  const img = useRef<HTMLImageElement>(null);
  const area = useRef<HTMLDivElement>(null);
  // What the photo shows (the last render), and the zoom asked for since, which wheel turns quicker than a frame
  // build on.
  const shown = useRef(zoom);
  shown.current = zoom;
  const latest = useRef(zoom);
  const pointers = useRef(new Map<number, { x: number; y: number }>());

  const set = (next: Zoom) => {
    latest.current = next;
    setZoom(next);
  };
  useEffect(() => set(FIT), [key]);

  /** Zoom to `scale` around a point on the screen, or the photo's middle. */
  const to = (scale: number, at?: { x: number; y: number }) => {
    const el = img.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const z = latest.current;
    // The middle as last drawn, moved on to where the zoom asked for since puts it.
    const cx = r.left + r.width / 2 - shown.current.x + z.x;
    const cy = r.top + r.height / 2 - shown.current.y + z.y;
    const next = zoomAt(z, Math.min(MAX_ZOOM, Math.max(1, scale)), at?.x ?? cx, at?.y ?? cy, cx, cy);
    set(clampZoom(next, el.offsetWidth, el.offsetHeight));
  };

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      // A video playing isn't zoomed.
      if (target?.closest('.video-player')) return;
      // The row of photos scrolls sideways under the wheel instead.
      const row = target?.closest<HTMLElement>('.viewer__strip');
      if (row) {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          row.scrollLeft += e.deltaY;
        }
        return;
      }
      e.preventDefault();
      const lines = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const step = -e.deltaY * lines * (e.ctrlKey ? 0.01 : 0.0025);
      const photo = img.current?.getBoundingClientRect();
      const over = photo && e.clientX >= photo.left && e.clientX <= photo.right && e.clientY >= photo.top && e.clientY <= photo.bottom;
      to(latest.current.scale * Math.exp(step), over ? { x: e.clientX, y: e.clientY } : undefined);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  const onPointerDown = (e: ReactPointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
    if (e.pointerType !== 'touch') e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A pointer already gone; its moves just aren't kept to the photo.
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLImageElement>) => {
    const all = pointers.current;
    const before = all.get(e.pointerId);
    if (!before) return;
    const now = { x: e.clientX, y: e.clientY };
    if (all.size === 2) {
      const other = [...all.entries()].find(([id]) => id !== e.pointerId)?.[1];
      if (other) {
        const was = Math.hypot(before.x - other.x, before.y - other.y);
        const is = Math.hypot(now.x - other.x, now.y - other.y);
        if (was > 0) to(latest.current.scale * (is / was), { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 });
      }
    } else if (latest.current.scale > 1) {
      const el = img.current;
      const z = latest.current;
      if (el) set(clampZoom({ ...z, x: z.x + now.x - before.x, y: z.y + now.y - before.y }, el.offsetWidth, el.offsetHeight));
    }
    all.set(e.pointerId, now);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLImageElement>) => void pointers.current.delete(e.pointerId);

  const style: CSSProperties = {
    transform: zoom.scale === 1 ? undefined : `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
    // The usual arrow until it's zoomed (a double-click or the wheel zooms), then a hand to drag it about.
    cursor: zoom.scale > 1 ? 'grab' : undefined,
  };

  return {
    zoom,
    area,
    /** Props for the photo. */
    image: {
      ref: img,
      style,
      draggable: false,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onDoubleClick: (e: { clientX: number; clientY: number }) => to(latest.current.scale > 1 ? 1 : DOUBLE_CLICK_ZOOM, { x: e.clientX, y: e.clientY }),
    },
    zoomIn: () => to(latest.current.scale * 1.5),
    zoomOut: () => to(latest.current.scale / 1.5),
    fit: () => set(FIT),
  };
}
