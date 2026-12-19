import { useEffect, useRef } from 'react';
import { composing } from './composing';

type CloseHandler = () => void;

/** Stack of active Escape-to-close overlays; only the topmost one handles Escape. */
const escapeStack: CloseHandler[] = [];

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || composing(e)) return;
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  top();
}

/**
 * Closes a modal overlay on capture-phase `Escape`, stopping propagation before outer overlays or page shortcuts run.
 * Nested overlays share a LIFO stack so only the topmost overlay closes per Escape press, and IME composition
 * Escape presses (CJK `isComposing` / Safari `keyCode === 229`) are ignored.
 */
export function useEscapeToClose(onClose: () => void, enabled = true): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!enabled) return;
    const handler: CloseHandler = () => closeRef.current();
    if (escapeStack.length === 0) {
      window.addEventListener('keydown', onKeyDown, true);
    }
    escapeStack.push(handler);
    return () => {
      const idx = escapeStack.lastIndexOf(handler);
      if (idx >= 0) escapeStack.splice(idx, 1);
      if (escapeStack.length === 0) {
        window.removeEventListener('keydown', onKeyDown, true);
      }
    };
  }, [enabled]);
}
