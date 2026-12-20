import { useEffect, useState } from 'react';
import { Icon } from './Icon';

/** How far from an end the page must be before the button to jump there shows. */
const AWAY = 400;

/** Heard by a long virtualized list (`useShownItems`) so jumping to either end draws that end immediately. */
export const STREAM_END = 'notes-app:stream-end';

/** Goes straight to the top or the bottom of the page, without scrolling through everything on the way. */
export function toEnd(to: 'top' | 'bottom') {
  window.dispatchEvent(new CustomEvent<'top' | 'bottom'>(STREAM_END, { detail: to }));
  window.scrollTo({ top: to === 'top' ? 0 : document.documentElement.scrollHeight, behavior: 'instant' });
}

const distanceTo = (end: 'top' | 'bottom') =>
  end === 'top' ? window.scrollY : document.documentElement.scrollHeight - window.scrollY - window.innerHeight;

/**
 * Round jump button(s) to return to the top or bottom of a long page.
 * - Anchored (`floating = false`, default): sits above the journal composer / view-only bar, jumping back to the newest end.
 * - Floating (`floating = true`, since 2026-12-06): sits fixed at the bottom-right (clear of `ScrollRail`) on Photos,
 *   Files, Links, History, Trash, Archive, and Feed Spaces, offering Scroll to top/bottom and optional Refresh feeds.
 */
export function ScrollJump({
  to,
  floating = false,
  onRefresh,
  refreshing = false,
  refreshBadge = 0,
}: {
  to: 'top' | 'bottom' | 'both';
  floating?: boolean;
  /** Optional feed reload callback shown alongside floating Scroll to top once scrolled down (or when read posts await sweep). */
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshBadge?: number;
}) {
  const [state, setState] = useState({ top: false, bottom: false });

  useEffect(() => {
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const awayTop = distanceTo('top') > AWAY;
        const awayBottom = distanceTo('bottom') > AWAY;
        const tall = document.documentElement.scrollHeight > window.innerHeight * 2;
        const nextTop = (to === 'top' || to === 'both') && awayTop;
        const nextBottom = to === 'bottom' ? awayBottom : to === 'both' && awayBottom && (window.scrollY > 100 || tall);
        setState((prev) => (prev.top === nextTop && prev.bottom === nextBottom ? prev : { top: nextTop, bottom: nextBottom }));
      });
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    // Entries arriving or more being drawn change how far the bottom is without a scroll.
    const watch = new ResizeObserver(measure);
    watch.observe(document.body);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      watch.disconnect();
    };
  }, [to]);

  const showRefresh = floating && !!onRefresh && (state.top || refreshBadge > 0 || !!refreshing);
  if (!state.top && !state.bottom && !showRefresh) return null;

  const button = (end: 'top' | 'bottom') => {
    const label = end === 'top' ? 'Scroll to top' : 'Scroll to bottom';
    return (
      // Not taking focus, so a half-written entry keeps its cursor.
      <button key={end} type="button" className="scroll-jump" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()} onClick={() => toEnd(end)}>
        <Icon name={end === 'top' ? 'up' : 'down'} />
      </button>
    );
  };

  if (floating) {
    const refreshTitle =
      refreshBadge > 0
        ? `Refresh feed & hide ${refreshBadge} read ${refreshBadge === 1 ? 'post' : 'posts'}`
        : 'Refresh feed & scroll to top';
    return (
      <div className="scroll-jump-float">
        {showRefresh && (
          <button
            type="button"
            className={`scroll-jump scroll-jump--refresh${refreshing ? ' is-spinning' : ''}${refreshBadge > 0 ? ' has-badge' : ''}`}
            aria-label="Refresh feed"
            title={refreshTitle}
            disabled={refreshing}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onRefresh?.();
            }}
          >
            <Icon name="sync" size={18} />
            {refreshBadge > 0 && <span className="scroll-jump__dot" aria-hidden="true" />}
          </button>
        )}
        {state.top && button('top')}
        {state.bottom && button('bottom')}
      </div>
    );
  }
  return state.top ? button('top') : button('bottom');
}
