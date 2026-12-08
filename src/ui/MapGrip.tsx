import { useRef, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';

/** Where the list stops: over all but a strip of the map, and halfway down the page. Each leaves as tall a map as `--map-<stop>` says (`styles.css`). */
const STOPS = ['list', 'half'] as const;
export type MapStop = (typeof STOPS)[number];

export const stopHeight = (stop: MapStop) => `var(--map-${stop})`;

/** How far ahead a drag is taken to be going when let go, so a flick reaches the next stop. */
const AHEAD_MS = 180;

/**
 * The grip between the Map and the list under it (since 2026-12-08): dragged up, the list slides over the map, as a
 * photo library's sheet does, and the map stays where it is (`MapView`). Let go, it settles at the nearer of its two
 * stops; pressed, it goes to the other. The size is set on the stage itself while dragged, so the page's entries aren't drawn again at each step.
 */
export function MapGrip({ stage, stop, onStop }: { stage: RefObject<HTMLDivElement | null>; stop: MapStop; onStop: (stop: MapStop) => void }) {
  const drag = useRef<{ y: number; from: number; heights: number[]; moved: boolean; at: number; last: number; speed: number } | null>(null);
  const dragged = useRef(false);
  const easing = useRef<ReturnType<typeof setTimeout>>(undefined);

  const slide = (to: MapStop) => {
    const el = stage.current;
    const wrap = el?.parentElement;
    if (!el || !wrap) return;
    clearTimeout(easing.current);
    wrap.classList.add('is-easing');
    easing.current = setTimeout(() => wrap.classList.remove('is-easing'), 280);
    // Set here too: let go back at the stop it was at, the page has nothing to change.
    el.style.height = stopHeight(to);
    onStop(to);
  };

  const start = (e: PointerEvent<HTMLButtonElement>) => {
    dragged.current = false;
    const el = stage.current;
    if (e.button !== 0 || !el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const from = el.offsetHeight;
    el.parentElement?.classList.remove('is-easing');
    // How tall each stop is on this screen, as the page lays it out.
    const heights = STOPS.map((s) => {
      el.style.height = stopHeight(s);
      return el.offsetHeight;
    });
    el.style.height = stopHeight(stop);
    drag.current = { y: e.clientY, from, heights, moved: false, at: e.timeStamp, last: e.clientY, speed: 0 };
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    const el = stage.current;
    if (!d || !el) return;
    const by = e.clientY - d.y;
    if (!d.moved && Math.abs(by) < 4) return;
    d.moved = true;
    el.parentElement?.classList.add('is-dragged');
    if (e.timeStamp > d.at) d.speed = (e.clientY - d.last) / (e.timeStamp - d.at);
    d.at = e.timeStamp;
    d.last = e.clientY;
    el.style.height = `${Math.min(d.heights[1], Math.max(d.heights[0], d.from + by))}px`;
  };
  const end = (e: PointerEvent) => {
    const d = drag.current;
    const el = stage.current;
    drag.current = null;
    if (!d?.moved || !el) return;
    dragged.current = true;
    el.parentElement?.classList.remove('is-dragged');
    // Held still before it's let go, it isn't going anywhere.
    const to = el.offsetHeight + (e.timeStamp - d.at < 80 ? d.speed * AHEAD_MS : 0);
    const off = d.heights.map((h) => Math.abs(h - to));
    slide(STOPS[off.indexOf(Math.min(...off))]);
  };
  const press = () => {
    // The click that ends a drag isn't a press.
    if (dragged.current) dragged.current = false;
    else slide(stop === 'half' ? 'list' : 'half');
  };
  const key = (e: KeyboardEvent) => {
    dragged.current = false;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    slide(e.key === 'ArrowUp' ? 'list' : 'half');
  };

  const label = stop === 'half' ? 'Enlarge the list' : 'Show more of the map';
  return (
    <button
      type="button"
      className="map-grip"
      aria-label={label}
      title={label}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onClick={press}
      onKeyDown={key}
    />
  );
}
