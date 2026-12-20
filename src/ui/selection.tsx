import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useBackToClose } from './backStack';
import { rangeBetween } from '../domain/batch';

/** Entries picked in the journal for a batch change. */
export interface Selection {
  /** On while anything on screen is picked; unpicking the last one stops it. Clicking a bubble then picks it instead of opening it. */
  selecting: boolean;
  /** Picked IDs that are still on screen, in stream order. */
  ids: string[];
  has: (id: string) => boolean;
  /** Picks or unpicks one entry; with `range`, everything from the last one picked. */
  toggle: (id: string, range?: boolean) => void;
  /** Picks these entries; `add` keeps what was picked before, otherwise they replace it. */
  setMany: (ids: string[], add: boolean) => void;
  selectAll: () => void;
  clear: () => void;
}

const SelectionContext = createContext<Selection | null>(null);
export const SelectionProvider = SelectionContext.Provider;
export const useSelection = () => useContext(SelectionContext);

/** Selection over the entries in `order`. Picks that scroll out of a filter are kept but not counted. */
export function useSelectionState(order: string[]): Selection {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const ids = order.filter((id) => picked.has(id));
  const selecting = ids.length > 0;
  // The order as last drawn, read when picking a range, so the selection itself stays the same object until what's
  // picked changes: every bubble reads it, and a new one each time the page is drawn would redraw them all.
  const orderNow = useRef(order);
  orderNow.current = order;
  const idsKey = ids.join('\n');

  // Nothing picked left on screen (unpicked, trashed, or filtered away): picking stops, and hidden picks go with it.
  useEffect(() => {
    if (!selecting && picked.size) {
      setPicked(new Set());
      anchor.current = null;
    }
  }, [selecting, picked]);

  const selection = useMemo<Selection>(() => ({
    selecting,
    ids,
    has: (id) => picked.has(id),
    toggle: (id, range) => {
      // Read the last pick now; the update below runs after it has moved on to this one.
      const from = range ? anchor.current : null;
      setPicked((now) => {
        const next = new Set(now);
        if (from) rangeBetween(orderNow.current, from, id).forEach((x) => next.add(x));
        else if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      anchor.current = id;
    },
    setMany: (ids, add) => {
      setPicked((now) => new Set(add ? [...now, ...ids] : ids));
      if (ids.length) anchor.current = ids[ids.length - 1];
    },
    selectAll: () => setPicked(new Set(orderNow.current)),
    clear: () => {
      setPicked(new Set());
      anchor.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [picked, idsKey]);

  // Escape stops selecting, unless a dialog is open to take it. The other keys are in `useEntryShortcuts`.
  const latest = useRef(selection);
  latest.current = selection;
  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.dialog-backdrop, .feed-post-page') || e.defaultPrevented) return;
      if (e.key === 'Escape') latest.current.clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selecting]);
  // Back stops picking before it leaves the page.
  useBackToClose(() => latest.current.clear(), selecting);

  return selection;
}

export const LONG_PRESS_MS = 450;

const BUBBLES = '[data-entry-id] > [role="article"]';

/** The part of the page nothing covers: under the title bar and the day badge pinned below it, above the writing box. */
function clearArea() {
  const day = document.querySelector<HTMLElement>('.stream__day')?.offsetHeight ?? 0;
  const top = (document.querySelector('.page__head')?.getBoundingClientRect().bottom ?? 0) + day + 12;
  const bottom = (document.querySelector('.journal-dock')?.getBoundingClientRect().top ?? window.innerHeight) - 8;
  return { top, bottom };
}

/** Scrolls a bubble into the part of the page nothing covers. One taller than that shows from its top. */
export function revealBubble(el: HTMLElement) {
  const { top, bottom } = clearArea();
  const r = el.getBoundingClientRect();
  if (r.top < top) window.scrollBy(0, r.top - top);
  else if (r.bottom > bottom) window.scrollBy(0, Math.min(r.bottom - bottom, r.top - top));
}

/** The bubbles in the stream `from` is in, in order. */
const streamBubbles = (from: Element) => [...(from.closest('.stream')?.querySelectorAll<HTMLElement>(BUBBLES) ?? [])];

/** The bubble last left with Escape, to go on from. */
let left: HTMLElement | null = null;

/**
 * Into the stream from the keyboard, when nothing has the focus (as after a click on empty space), from the bubble
 * in the middle of the screen, or the one last left with Escape if it's still on the screen: Space (`here`) focuses
 * that one, and ↓ or ↑ the one after or before it, so the arrows go on from there. False if there's none to focus.
 */
export function focusStream(way: 'down' | 'up' | 'here'): boolean {
  const all = [...document.querySelectorAll<HTMLElement>(`.stream ${BUBBLES}`)];
  const { top, bottom } = clearArea();
  const middle = (top + bottom) / 2;
  let from: HTMLElement | null = left && left.isConnected ? left : null;
  if (from) {
    const r = from.getBoundingClientRect();
    if (r.bottom < top || r.top > bottom) from = null;
  }
  if (!from) {
    // The bubble across the middle, or else the nearest to it.
    let best = Infinity;
    for (const b of all) {
      const r = b.getBoundingClientRect();
      if (!r.height || r.bottom < top || r.top > bottom) continue;
      const off = r.top > middle ? r.top - middle : r.bottom < middle ? middle - r.bottom : 0;
      if (off < best) [best, from] = [off, b];
    }
  }
  if (!from) return false;
  const to = way === 'here' ? from : (all[all.indexOf(from) + (way === 'down' ? 1 : -1)] ?? from);
  left = null;
  to.focus({ preventScroll: true });
  revealBubble(to);
  return true;
}

/** Things inside a bubble that a click or double-click works on, rather than the bubble. */
const CONTROLS = 'a, button, input, label, [role="button"], [role="slider"]';

/**
 * Click, key and touch handling for a bubble. With a mouse, a click leaves the bubble alone, so its text can be
 * selected (by dragging) and copied; a double-click, Edit in its menu, or Enter on the focused bubble opens it. On a touch screen a tap opens
 * it and a long press starts picking. Cmd/Ctrl-click picks it, Shift-click picks a range, and while picking any
 * click or tap picks. Up and down arrows move between bubbles, picking along the way with Shift, and Home and End go
 * to the first and the last. Escape leaves the bubble (after it has stopped picking, if picking). A right-click with
 * a mouse, or the menu key, opens `onMenu`.
 */
export function useSelectable(
  id: string,
  open: (edit?: boolean) => void,
  onMenu?: (e: ReactMouseEvent<HTMLElement>) => void,
  opts?: { singleClickOpen?: boolean },
) {
  const singleClickOpen = !!opts?.singleClickOpen;
  const selection = useContext(SelectionContext);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const pressed = useRef(false);
  const touch = useRef(false);
  // Whether the first press of the latest run of clicks was on a control in the bubble.
  const onControlFirst = useRef(false);

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);

  const selected = !!selection?.has(id);
  return {
    selected,
    handlers: {
      tabIndex: 0,
      onClick: (e: ReactMouseEvent) => {
        if (e.target instanceof Element && e.target.closest(CONTROLS)) return;
        if (pressed.current) {
          // The long press already picked it.
          pressed.current = false;
          return;
        }
        if (selection && (selection.selecting || e.metaKey || e.ctrlKey || e.shiftKey)) {
          e.preventDefault();
          window.getSelection()?.removeAllRanges();
          selection.toggle(id, e.shiftKey);
          return;
        }
        // Feed cards open directly on single click (read view); regular chat/note bubbles open on touch tap and leave mouse clicks for text selection.
        if ((singleClickOpen || touch.current) && e.detail <= 1 && !String(window.getSelection() ?? '')) open(false);
      },
      onMouseDown: (e: ReactMouseEvent) => {
        const onControl = e.target instanceof Element && !!e.target.closest(CONTROLS);
        if (e.detail <= 1) onControlFirst.current = onControl;
        // The second press of a double-click opens the bubble, so it doesn't also pick a word.
        else if (!singleClickOpen && !onControl && !onControlFirst.current) e.preventDefault();
      },
      onDoubleClick: (e: ReactMouseEvent) => {
        if (singleClickOpen || touch.current || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        // Clicked twice quickly, a button (a page arrow, say) keeps both clicks, though the second missed it.
        if (onControlFirst.current || (e.target instanceof Element && e.target.closest(CONTROLS))) return;
        window.getSelection()?.removeAllRanges();
        // Like Enter, ready to type.
        open(true);
      },
      onKeyDown: (e: ReactKeyboardEvent) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          // Enter is Edit's shortcut, so it opens ready to type too.
          open(true);
        } else if (e.key === 'Escape' && !selection?.selecting) {
          // Picking, the first Escape stops it (`useSelectionState`); then one leaves the bubble.
          left = e.currentTarget as HTMLElement;
          left.blur();
        } else if (e.key === ' ' && selection) {
          e.preventDefault();
          selection.toggle(id, e.shiftKey);
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
          // To the next or previous bubble, or the first or last; with Shift, picking from here to there.
          const bubbles = streamBubbles(e.currentTarget);
          const here = bubbles.indexOf(e.currentTarget as HTMLElement);
          const next = bubbles[e.key === 'Home' ? 0 : e.key === 'End' ? bubbles.length - 1 : here + (e.key === 'ArrowDown' ? 1 : -1)];
          const nextId = next?.closest<HTMLElement>('[data-entry-id]')?.dataset.entryId;
          if (!next || !nextId) return;
          e.preventDefault();
          next.focus({ preventScroll: true });
          revealBubble(next);
          if (e.shiftKey && selection) {
            if (!selection.has(id)) selection.toggle(id);
            selection.toggle(nextId, true);
          }
        }
      },
      onPointerDown: (e: ReactPointerEvent) => {
        pressed.current = false;
        touch.current = e.pointerType !== 'mouse';
        if (e.pointerType !== 'touch' || !selection) return;
        start.current = { x: e.clientX, y: e.clientY };
        cancel();
        timer.current = setTimeout(() => {
          pressed.current = true;
          selection.toggle(id);
          navigator.vibrate?.(10);
        }, LONG_PRESS_MS);
      },
      onPointerMove: (e: ReactPointerEvent) => {
        if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
        // A long press picks the entry instead.
        if (timer.current || pressed.current) return e.preventDefault();
        if (!touch.current) onMenu?.(e);
      },
    },
  };
}

/** Where a drag started and where it is now, in page coordinates so scrolling during the drag counts. */
interface Drag {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  add: boolean;
  before: string[];
}

/** Where a click doesn't end picking: the entries and the gaps between them, the bar acting on them, and the page's own controls. */
// The sidebar ends it too, as anywhere else outside the entries (since 2026-12-09; before, a click there kept picking).
const KEEPS_PICKING = '.stream__group, .stream__entry, .batch, .page__head, .dialog-backdrop, .feed-post-page, .toast-slot, .link-menu, .context-menu';

/**
 * Whether a click on the stream itself fell between two days' entries, in the gap between them, rather than above
 * or below them all. Gaps aren't empty space: a click in one keeps picking, as one between entries of a day does.
 */
function betweenDays(target: Element, y: number): boolean {
  if (!target.matches('.stream')) return false;
  const days = [...target.querySelectorAll(':scope > .stream__group')].map((d) => d.getBoundingClientRect());
  return days.some((d) => d.bottom <= y) && days.some((d) => d.top >= y);
}

/** Things a drag can't start on, so clicks on them still work. */
const INTERACTIVE = '.bubble, .pick, a, button, input, textarea, select, label, [contenteditable="true"]';

/** Parts of the page a drag can't start in, though they sit in the main area. */
const NO_BOX = '.page__head, .composer, .composer__unlock, .batch, .dialog-backdrop, .feed-post-page, .toast-slot, .link-menu, .stack__cards';

/**
 * Picking from empty space. A double-click beside a bubble starts selecting that entry (plain single clicks stay calm
 * and never start selection by accident; once selecting, clicking a row toggles it, and Shift/Cmd/Ctrl-click works
 * anytime). Pressing anywhere empty in the main area, beside the stream too, and dragging picks every entry the box
 * touches, as it moves; Shift or Cmd/Ctrl adds to what was picked. Entries are found by `[data-entry-id]` in `root`.
 */
export function useBoxSelect(root: RefObject<HTMLElement | null>, selection: Selection | null) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const latest = useRef({ drag, selection });
  latest.current = { drag, selection };
  // Set once a press has moved far enough to be a drag, so the click that ends it doesn't also pick a row.
  const dragged = useRef(false);

  useEffect(() => {
    const el = root.current;
    if (!el || !selection) return;

    const onClick = (e: MouseEvent) => {
      if (dragged.current || !(e.target instanceof Element) || e.target.closest(INTERACTIVE)) return;
      const current = latest.current.selection;
      if (!current) return;
      // Plain clicks on empty row space never start selection; once selecting (or with Shift/Cmd/Ctrl), click toggles.
      if (!current.selecting && !e.shiftKey && !e.metaKey && !e.ctrlKey) return;
      const row = e.target.closest<HTMLElement>('[data-entry-id]');
      if (row?.dataset.entryId) {
        window.getSelection()?.removeAllRanges();
        current.toggle(row.dataset.entryId, e.shiftKey);
      }
    };
    const onDoubleClick = (e: MouseEvent) => {
      if (dragged.current || !(e.target instanceof Element) || e.target.closest(INTERACTIVE)) return;
      const current = latest.current.selection;
      // If already selecting, the first click of this double-click already toggled the row.
      if (!current || current.selecting) return;
      const row = e.target.closest<HTMLElement>('[data-entry-id]');
      if (row?.dataset.entryId) {
        window.getSelection()?.removeAllRanges();
        current.toggle(row.dataset.entryId, e.shiftKey);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !(e.target instanceof Element)) return;
      if (!e.target.closest('.main') || e.target.closest(INTERACTIVE) || e.target.closest(NO_BOX)) return;
      e.preventDefault();
      const add = e.shiftKey || e.metaKey || e.ctrlKey;
      const x = e.clientX + window.scrollX;
      const y = e.clientY + window.scrollY;
      setDrag({ x0: x, y0: y, x1: x, y1: y, add, before: add ? (latest.current.selection?.ids ?? []) : [] });
    };
    // A click anywhere else ends picking.
    const onPress = () => {
      dragged.current = false;
    };
    const onOutside = (e: MouseEvent) => {
      const current = latest.current.selection;
      if (!current?.selecting || dragged.current) return;
      if (e.target instanceof Element && (e.target.closest(KEEPS_PICKING) || !e.target.isConnected || betweenDays(e.target, e.clientY))) return;
      current.clear();
    };
    document.addEventListener('pointerdown', onDown);
    el.addEventListener('click', onClick);
    el.addEventListener('dblclick', onDoubleClick);
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('click', onOutside);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      el.removeEventListener('click', onClick);
      el.removeEventListener('dblclick', onDoubleClick);
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('click', onOutside);
    };
  }, [root, selection !== null]);

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    let last = { x: 0, y: 0 };
    const at = (e: { clientX: number; clientY: number }) => (last = { x: e.clientX, y: e.clientY });
    const move = (e: PointerEvent) => {
      at(e);
      const d = latest.current.drag;
      if (!d) return;
      const next = { ...d, x1: e.clientX + window.scrollX, y1: e.clientY + window.scrollY };
      // A small wobble is a click, not a drag.
      if (Math.hypot(next.x1 - d.x0, next.y1 - d.y0) < 6) return setDrag(next);
      dragged.current = true;
      updateFrom(next);
    };
    const scroll = () => {
      const d = latest.current.drag;
      if (d) updateFrom({ ...d, x1: last.x + window.scrollX, y1: last.y + window.scrollY });
    };
    /** Picks every entry the box touches, plus what was picked before when adding. */
    const updateFrom = (d: Drag) => {
      setDrag(d);
      const el = root.current;
      if (!el) return;
      const [left, right] = [Math.min(d.x0, d.x1), Math.max(d.x0, d.x1)];
      const [top, bottom] = [Math.min(d.y0, d.y1), Math.max(d.y0, d.y1)];
      const ids = [...el.querySelectorAll<HTMLElement>('[data-entry-id]')]
        .filter((node) => {
          const r = node.getBoundingClientRect();
          return r.right + window.scrollX >= left && r.left + window.scrollX <= right && r.bottom + window.scrollY >= top && r.top + window.scrollY <= bottom;
        })
        .map((node) => node.dataset.entryId!);
      latest.current.selection?.setMany([...d.before, ...ids], false);
    };
    const up = () => setDrag(null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('scroll', scroll, { passive: true });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('scroll', scroll);
    };
  }, [dragging, root]);

  if (!drag || Math.hypot(drag.x1 - drag.x0, drag.y1 - drag.y0) < 6) return null;
  const style = {
    left: Math.min(drag.x0, drag.x1) - window.scrollX,
    top: Math.min(drag.y0, drag.y1) - window.scrollY,
    width: Math.abs(drag.x1 - drag.x0),
    height: Math.abs(drag.y1 - drag.y0),
  };
  return <div className="box-select" style={style} aria-hidden />;
}
