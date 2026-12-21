import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Icon } from './Icon';
import { intoRow, railAtItem, railItem, railLabel, railMarks, railScale, railSpacing, railYear, readingLine, scrollFor } from '../domain/rail';
import { subscribeFeedbackPlace } from './FeedbackButton';
import { currentVisualViewport, onVisualViewportChange } from './useVisualViewport';
import { useDisplayPrefs } from './displayPrefs';

/** The attribute on each item the rail goes by, its place in the rail's `keys`. */
export const RAIL_AT = 'data-rail-at';
/** The page's title bar and the open writing box, which the rail (and pages that keep their place) measure around. */
export const PAGE_HEAD = '.main .page__head';
export const ACTIVE_DOCK = '.journal-dock:not(.is-idle)';

/** How long the thumb stays on a touch screen after the page stops scrolling. */
const AWAKE_MS = 1500;
/** Where the rail is only a handle (`styles.css`): half the handle's height, to keep it all on the rail. */
const COMPACT = '(pointer: coarse), (max-width: 859px)';
const HANDLE = 22;
/** How many frames a jump waits for the item it's going to to be drawn. */
const TRIES = 20;

interface Props {
  /** Each item's key, top to bottom: the day it's under, or what else groups it (`railMarks`). */
  keys: readonly string[];
  /** What a key that isn't a day is called, and a day on a rail of months or days. */
  name: (key: string) => string;
  /** Where the items are, each marked with `RAIL_AT`, in the page's order. */
  root: RefObject<HTMLElement | null>;
  /** Scroll container when scrolling inside a pane rather than the window (e.g. the Map's bottom panel). */
  scroller?: RefObject<HTMLElement | null>;
  /** Draws the item at an index, for a page that draws only some of them at a time. */
  reveal?: (index: number) => void;
}

interface Place {
  /** What's in view, between the title bar and anything at the foot of the screen. */
  top: number;
  height: number;
  /** Where the page is, in items: how many are above the reading line (`readingLine`), part way into one. */
  x: number;
  /** How far the page scrolls. */
  scrollable: number;
}

/**
 * Room kept under the rail above the writing box on a phone, where the button back to the newest entries comes and goes
 * over the rail's edge (`ScrollJump`): kept always, so the rail doesn't shrink and every mark move as it shows. With a
 * mouse the button sits in the page's column, beside the rail, and needs none.
 */
const JUMP_ROOM = 48;
/** Room kept above a feedback tab parked low on the right edge. */
const FEEDBACK_GAP = 8;
/** Vertical track padding inside `.scroll-rail` so top/bottom year ticks never collide with header borders or viewport edges. */
const RAIL_INSET = 14;

function trackMetrics(height: number): { inset: number; span: number } {
  const inset = Math.min(RAIL_INSET, Math.max(0, (height - 28) / 2));
  return { inset, span: Math.max(1, height - inset * 2) };
}

/** What's in view, below the title bar and above the writing box (and the room for its button on a phone), or the tab bar; or the bounds of a scroll pane. */
function viewBounds(scroller?: HTMLElement | null): { top: number; height: number } {
  const vv = currentVisualViewport();
  if (scroller) {
    const r = scroller.getBoundingClientRect();
    const top = Math.max(vv.top, r.top);
    const bottom = Math.min(vv.bottom, r.bottom);
    return { top, height: Math.max(0, bottom - top) };
  }
  const headBottom = document.querySelector(PAGE_HEAD)?.getBoundingClientRect().bottom ?? 0;
  const stickyBottom = document.querySelector('.main .map-stage-wrap')?.getBoundingClientRect().bottom ?? 0;
  const top = Math.max(vv.top, headBottom, stickyBottom);
  let bottom = vv.bottom;
  const compact = window.matchMedia(COMPACT).matches;
  const selector = `${ACTIVE_DOCK}, .tabbar` + (compact ? '' : ', .feedback-tab.is-right');
  let tab: DOMRect | null = null;
  for (const el of document.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    if (el.classList.contains('feedback-tab')) {
      tab = r;
      continue;
    }
    const edge = r.top - (compact && el.classList.contains('journal-dock') ? JUMP_ROOM : 0);
    if (r.top > top && edge < bottom) bottom = Math.max(top, edge);
  }
  // Only a tab parked in the bottom quarter of what's left shortens the rail, so dragging it higher doesn't collapse it.
  const bottomQuarterTop = top + (bottom - top) * 0.75;
  if (tab && tab.top > bottomQuarterTop) bottom = Math.max(top, Math.min(bottom, tab.top - FEEDBACK_GAP));
  return { top, height: Math.max(0, bottom - top) };
}

/**
 * How wide a scroll bar is here: 0 where it lies over the page (a trackpad on a Mac), else the room it takes, which the
 * page keeps while the rail hides it (`styles.css`). Measured once per session on the next frame so route changes
 * don't force a synchronous layout pass.
 */
let scrollbarMeasured = false;
function keepScrollbarRoom() {
  if (scrollbarMeasured) return;
  scrollbarMeasured = true;
  requestAnimationFrame(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position: absolute; top: -9999px; width: 100px; height: 100px; overflow: scroll; visibility: hidden';
    document.body.append(probe);
    const room = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    document.documentElement.style.setProperty('--scrollbar-room', `${room}px`);
  });
}

/** The item drawn at a place on the rail, if it is. */
const itemAt = (root: HTMLElement, index: number) => root.querySelector<HTMLElement>(`[${RAIL_AT}="${index}"]`);

/**
 * The row the item at `index` is in (photos side by side; on most pages each item is a row of its own) and the
 * stretch of the page it covers, in the viewport: from its top to the next row's, or its own foot when that isn't
 * drawn. Items in a row share it evenly (`intoRow`), so the rail goes smoothly down a row, not back to its top at
 * each photo, and over the gap and heading under it rather than leaping them.
 */
function rowOf(root: HTMLElement, item: HTMLElement, index: number): { first: number; count: number; top: number; extent: number } {
  const r = item.getBoundingClientRect();
  const same = (i: number) => {
    const el = itemAt(root, i);
    return el && Math.abs(el.getBoundingClientRect().top - r.top) < 1 ? el : null;
  };
  let first = index;
  while (same(first - 1)) first--;
  let last = index;
  let foot = r.bottom;
  for (let el = same(last + 1); el; el = same(last + 1)) {
    last++;
    foot = Math.max(foot, el.getBoundingClientRect().bottom);
  }
  const next = itemAt(root, last + 1)?.getBoundingClientRect().top;
  const extent = next !== undefined && next > r.top ? next - r.top : foot - r.top;
  return { first, count: last - first + 1, top: r.top, extent };
}

function measure(root: HTMLElement, n: number, scroller?: HTMLElement | null): Place {
  const { top, height } = viewBounds(scroller);
  const scrollable = scroller ? scroller.scrollHeight - scroller.clientHeight : document.documentElement.scrollHeight - window.innerHeight;
  const scrolled = scroller ? scroller.scrollTop : window.scrollY;
  const line = readingLine(scrolled, scrollable, top, height);
  // The last item starting above the line: they're in order down the page, so a few looks find it among thousands.
  const items = root.querySelectorAll<HTMLElement>(`[${RAIL_AT}]`);
  let found = -1;
  for (let lo = 0, hi = items.length - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (items[mid].getBoundingClientRect().top <= line) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  let x = 0;
  if (found >= 0) {
    const row = rowOf(root, items[found], Number(items[found].getAttribute(RAIL_AT)));
    x = row.first + Math.min(1, Math.max(0, row.extent ? (line - row.top) / row.extent : 0)) * row.count;
  } else if (items.length) {
    x = Number(items[0].getAttribute(RAIL_AT));
  }
  return { top, height, x: Math.min(n, x), scrollable };
}

/**
 * A rail down the right of a long page, as a photo library has, to go anywhere in it at once: the years down it (or
 * the months, or the groups, as `railMarks` picks), a thumb at where the page is, and, pointed at or dragged, the
 * month or day there. A press on it goes there, and a drag goes through the page; the page draws what it goes to
 * (`reveal`). With a mouse it's always there and stands in for the scroll bar; on a touch screen only its thumb
 * shows, while the page scrolls, to be held and dragged, the marks with it. It shows on a page more than half a
 * screen longer than the screen. Screen readers skip it: the page scrolls as ever.
 */
export function ScrollRail({ keys: given, name, root, scroller, reveal }: Props) {
  // The same days as last time are the same list, so its marks aren't worked out again for each change to an entry:
  // the page hands a new list each time it's drawn, of thousands.
  const kept = useRef(given);
  if (kept.current !== given && (kept.current.length !== given.length || kept.current.some((k, i) => k !== given[i]))) kept.current = given;
  const keys = kept.current;
  const n = keys.length;
  const [place, setPlace] = useState<Place | null>(null);
  // Where it's dragged to, and where the pointer is over it.
  const [drag, setDrag] = useState<number | null>(null);
  const [point, setPoint] = useState<number | null>(null);
  // Scrolled lately: the thumb shows on a touch screen.
  const [awake, setAwake] = useState(false);
  const { rail: spacedBy } = useDisplayPrefs();
  // Spaced by nearness, the year it's spaced around: the one being read, but kept while the rail is pointed at or
  // dragged, so nothing on it moves under the pointer, and taken up again once it's let go.
  const reading = place && n ? railYear(keys, Math.min(n - 1, Math.floor(place.x))) : null;
  const [year, setYear] = useState(reading);
  if (drag === null && point === null && reading !== year) setYear(reading);
  const spacing = useMemo(() => (spacedBy === 'near' ? railSpacing(keys, year ?? reading) : null), [keys, spacedBy, year ?? reading]);
  const at = place ? railAtItem(place.x, n, spacing) : 0;
  const latest = useRef({ n, name, reveal, place, spacing, at });
  latest.current = { n, name, reveal, place, spacing, at };

  useEffect(() => {
    let frame = 0;
    let sleep: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const scrollerEl = scroller?.current ?? null;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = root.current;
        if (!el) return;
        const next = measure(el, latest.current.n, scroller?.current ?? null);
        setPlace((was) => (was && Math.abs(was.x - next.x) < 1e-4 && was.top === next.top && was.height === next.height && was.scrollable === next.scrollable ? was : next));
      });
    };
    const onScroll = () => {
      update();
      // Again once it stops: the button to jump to the end comes and goes with scrolling, after the rail is measured.
      clearTimeout(settle);
      settle = setTimeout(update, 150);
      setAwake(true);
      clearTimeout(sleep);
      sleep = setTimeout(() => setAwake(false), AWAKE_MS);
    };
    update();
    const target: EventTarget = scrollerEl ?? window;
    target.addEventListener('scroll', onScroll, { passive: true });
    const unsubVv = onVisualViewportChange(update);
    const unsubFeedback = subscribeFeedbackPlace(update);
    // Entries drawn, photos laid out, the writing box growing, or a split pane resizing: each moves things without a scroll.
    const watch = new ResizeObserver(update);
    watch.observe(document.body);
    if (scrollerEl) watch.observe(scrollerEl);
    if (root.current && root.current !== scrollerEl) watch.observe(root.current);
    const pageHead = document.querySelector(PAGE_HEAD);
    if (pageHead) watch.observe(pageHead);
    const mapStage = document.querySelector('.main .map-stage-wrap');
    if (mapStage) watch.observe(mapStage);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(sleep);
      clearTimeout(settle);
      target.removeEventListener('scroll', onScroll);
      unsubVv();
      unsubFeedback();
      watch.disconnect();
    };
  }, [root, scroller, n]);

  // Measured once: it forces the page to be laid out, and the items change often (each sync, each edit).
  useEffect(keepScrollbarRoom, []);

  // Going somewhere: once a frame, to the last place asked for, waiting for it to be drawn if it isn't yet.
  const jump = useRef({ to: null as number | null, frame: 0, tries: 0 });
  useEffect(() => () => cancelAnimationFrame(jump.current.frame), []);
  const go = (to: number) => {
    const j = jump.current;
    j.to = to;
    j.tries = 0;
    if (j.frame) return;
    const run = () => {
      j.frame = 0;
      const el = root.current;
      if (j.to === null || !el) return;
      const { index, into } = railItem(j.to, latest.current.n, latest.current.spacing);
      const item = itemAt(el, index);
      if (!item) {
        if (j.tries++ === 0) latest.current.reveal?.(index);
        if (j.tries < TRIES) j.frame = requestAnimationFrame(run);
        return;
      }
      j.to = null;
      const scrollerEl = scroller?.current ?? null;
      const { top, height } = viewBounds(scrollerEl);
      const row = rowOf(el, item, index);
      if (scrollerEl) {
        const scrollable = scrollerEl.scrollHeight - scrollerEl.clientHeight;
        const yInScroller = scrollerEl.scrollTop + (row.top - top) + intoRow(index, into, row.first, row.count) * row.extent;
        scrollerEl.scrollTo({ top: scrollFor(yInScroller, scrollable, 0, height), behavior: 'instant' });
      } else {
        const scrollable = document.documentElement.scrollHeight - window.innerHeight;
        const y = window.scrollY + row.top + intoRow(index, into, row.first, row.count) * row.extent;
        window.scrollTo({ top: scrollFor(y, scrollable, top, height), behavior: 'instant' });
      }
    };
    j.frame = requestAnimationFrame(run);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('is-scrubbing', drag !== null);
    return () => document.documentElement.classList.remove('is-scrubbing');
  }, [drag !== null]);

  const scale = useMemo(() => railScale(keys), [keys]);
  const height = place?.height ?? 0;
  const { inset, span } = trackMetrics(height);
  const marks = useMemo(() => railMarks(keys, span, latest.current.name, undefined, spacing), [keys, span, spacing]);

  // Held at the thumb, it moves with the pointer from where it was; pressed elsewhere, it goes there.
  const held = useRef<{ id: number; y: number; from: number } | null>(null);
  const along = (clientY: number) => {
    const p = latest.current.place;
    if (!p || !p.height) return 0;
    const m = trackMetrics(p.height);
    const h = held.current;
    return Math.min(1, Math.max(0, h ? h.from + (clientY - h.y) / m.span : (clientY - p.top - m.inset) / m.span));
  };
  const start = (e: ReactPointerEvent, onThumb: boolean) => {
    if (e.button !== 0 || !place) return;
    e.preventDefault();
    e.stopPropagation();
    const m = trackMetrics(place.height);
    held.current = { id: e.pointerId, y: e.clientY, from: onThumb ? at : Math.min(1, Math.max(0, (e.clientY - place.top - m.inset) / m.span)) };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // A pointer gone already (lifted at once) has nothing to capture; the drag ends with it.
    }
    const to = along(e.clientY);
    setDrag(to);
    go(to);
  };
  const move = (e: ReactPointerEvent) => {
    if (held.current?.id === e.pointerId) {
      const to = along(e.clientY);
      setDrag(to);
      go(to);
    } else if (e.pointerType === 'mouse' && place) {
      const m = trackMetrics(place.height);
      setPoint(Math.min(1, Math.max(0, (e.clientY - place.top - m.inset) / m.span)));
    }
  };
  const end = (e: ReactPointerEvent) => {
    if (held.current?.id !== e.pointerId) return;
    held.current = null;
    setDrag(null);
  };

  if (!place || n < 2 || place.scrollable <= place.height / 2 || !place.height) return null;
  const thumb = drag ?? at;
  const told = drag ?? point;
  const label = told === null ? null : railLabel(keys[railItem(told, n, spacing).index], scale, name);
  const y = (along: number) => inset + along * span;
  const edge = window.matchMedia(COMPACT).matches ? Math.min(HANDLE, place.height / 2) : inset;
  return (
    <div
      className={`scroll-rail${drag !== null ? ' is-dragging' : ''}${awake ? ' is-awake' : ''}`}
      style={{ top: place.top, height: place.height }}
      aria-hidden="true"
      onPointerDown={(e) => start(e, false)}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerLeave={() => setPoint(null)}
    >
      {marks.map((m) =>
        m.label ? (
          <span key={`l${m.at}`} className="scroll-rail__label" style={{ top: y(m.at) }}>
            {m.label}
          </span>
        ) : (
          <span key={`d${m.at}`} className="scroll-rail__dot" style={{ top: y(m.at) }} />
        ),
      )}
      {point !== null && drag === null && <span className="scroll-rail__point" style={{ top: y(point) }} />}
      <span className="scroll-rail__thumb" style={{ top: Math.min(place.height - edge, Math.max(edge, y(thumb))) }} onPointerDown={(e) => start(e, true)}>
        <span className="scroll-rail__grip">
          <Icon name="up" size={12} />
          <Icon name="down" size={12} />
        </span>
      </span>
      {label && (
        <span className="scroll-rail__bubble" style={{ top: Math.min(place.height - 14, Math.max(14, y(told!))) }}>
          {label}
        </span>
      )}
    </div>
  );
}
