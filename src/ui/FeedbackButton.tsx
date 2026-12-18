import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { reportHere } from './reportHere';
import { SettingToggle } from './DisplaySection';
import { Icon } from './Icon';
import { currentVisualViewport } from './useVisualViewport';

/** Where the button sits: at which edge, how far down (0 to 1), or not at all. Kept on this device. */
export interface FeedbackPlace {
  side: 'left' | 'right';
  y: number;
  off: boolean;
}
const KEY = 'notes-app:feedback-button';
const within = (y: number) => Math.max(0.06, Math.min(0.96, y));

export function parseFeedbackPlace(rawJson: string | null, wide: boolean): FeedbackPlace {
  // Clear of the date rail: below it on a computer, at the other edge on a phone. Hidden until turned on in Settings,
  // as on every platform; a place kept from before (dragged, or turned on or off) keeps its own choice.
  const start: FeedbackPlace = wide ? { side: 'right', y: 0.96, off: true } : { side: 'left', y: 0.62, off: true };
  if (!rawJson) return start;
  try {
    const raw: unknown = JSON.parse(rawJson);
    if (typeof raw !== 'object' || raw === null) return start;
    const obj = raw as Record<string, unknown>;
    return {
      side: obj.side === 'left' || obj.side === 'right' ? obj.side : start.side,
      y: typeof obj.y === 'number' && Number.isFinite(obj.y) ? within(obj.y) : start.y,
      off: typeof obj.off === 'boolean' ? obj.off : start.off,
    };
  } catch {
    return start;
  }
}

export function moveFeedbackPlace(prev: FeedbackPlace, side: 'left' | 'right', y: number): FeedbackPlace {
  return { ...prev, side, y: within(y) };
}

function loadFeedbackPlace(): FeedbackPlace {
  const wide = typeof window !== 'undefined' && window.matchMedia('(min-width: 860px)').matches;
  try {
    return parseFeedbackPlace(localStorage.getItem(KEY), wide);
  } catch {
    return parseFeedbackPlace(null, wide);
  }
}

let place: FeedbackPlace = loadFeedbackPlace();
const listeners = new Set<() => void>();
export function subscribeFeedbackPlace(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function setPlace(next: FeedbackPlace) {
  place = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // For this visit only.
  }
  listeners.forEach((l) => l());
}
const getPlace = () => place;
const usePlace = () => useSyncExternalStore(subscribeFeedbackPlace, getPlace);

export function FeedbackButtonSetting() {
  const { off } = usePlace();
  return (
    <div className="setting-toggles vault-gap">
      <SettingToggle
        label="Show the feedback button on every screen"
        checked={!off}
        onChange={(on) => setPlace({ ...place, off: !on })}
      />
    </div>
  );
}

/** The click a browser sends after a press would land on the form that's just opened under the finger, or close a menu. */
function swallowClick() {
  const types = ['mousedown', 'mouseup', 'click'];
  const swallow = (e: Event) => {
    e.stopImmediatePropagation();
    e.preventDefault();
  };
  types.forEach((t) => window.addEventListener(t, swallow, true));
  setTimeout(() => types.forEach((t) => window.removeEventListener(t, swallow, true)), 400);
}

/**
 * A small tab at the screen's edge, over everything, that starts a report about what's on screen. It drags along either
 * edge, out of the way. Its presses are taken before the page hears of them, so an open menu is still open in the
 * picture, and a text box keeps its keyboard.
 */
export function FeedbackButton() {
  const { side, y, off } = usePlace();
  const button = useRef<HTMLButtonElement>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let from: { id: number; x: number; y: number; moved: boolean } | null = null;
    const mine = (e: Event) => e.target instanceof Node && !!button.current?.contains(e.target);
    const down = (e: PointerEvent) => {
      if (!mine(e) || e.button !== 0) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      from = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    };
    const move = (e: PointerEvent) => {
      if (from?.id !== e.pointerId) return;
      e.stopImmediatePropagation();
      from.moved ||= Math.hypot(e.clientX - from.x, e.clientY - from.y) > 8;
      if (from.moved) setDrag({ x: e.clientX, y: e.clientY });
    };
    const up = (e: PointerEvent) => {
      if (from?.id !== e.pointerId) return;
      e.stopImmediatePropagation();
      const { moved } = from;
      from = null;
      setDrag(null);
      if (e.type === 'pointercancel') return;
      if (moved) {
        const vv = currentVisualViewport();
        setPlace(moveFeedbackPlace(place, e.clientX < vv.width / 2 ? 'left' : 'right', (e.clientY - vv.top) / Math.max(1, vv.height)));
      } else {
        swallowClick();
        reportHere('bug');
      }
    };
    // The mouse's own events after it would close menus or move the focus as well.
    const quiet = (e: MouseEvent) => {
      if (!mine(e)) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      // From the keyboard, or a screen reader, there's only the click.
      if (e.type === 'click' && e.detail === 0) reportHere('bug');
    };
    const on = { capture: true } as const;
    window.addEventListener('pointerdown', down, on);
    window.addEventListener('pointermove', move, on);
    window.addEventListener('pointerup', up, on);
    window.addEventListener('pointercancel', up, on);
    window.addEventListener('mousedown', quiet, on);
    window.addEventListener('click', quiet, on);
    return () => {
      window.removeEventListener('pointerdown', down, on);
      window.removeEventListener('pointermove', move, on);
      window.removeEventListener('pointerup', up, on);
      window.removeEventListener('pointercancel', up, on);
      window.removeEventListener('mousedown', quiet, on);
      window.removeEventListener('click', quiet, on);
    };
  }, []);

  if (off) return null;
  const style: CSSProperties = drag
    ? { left: drag.x, top: drag.y, translate: '-50% -50%' }
    : { [side]: 0, top: `calc(var(--vv-top, 0px) + var(--vvh, 100dvh) * ${y})`, translate: '0 -50%' };
  return (
    <button ref={button} type="button" className={`feedback-tab no-snapshot${drag ? ' is-dragged' : ` is-${side}`}`} style={style} aria-label="Report a problem or suggest something" title="Report a problem or suggest something (!). Drag to move.">
      <Icon name="feedback" size={18} />
    </button>
  );
}
