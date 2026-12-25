import { useEffect, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** Stack of currently mounted modal dialogs; only the topmost one traps Tab focus. */
const dialogStack: HTMLElement[] = [];

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.closest('[inert], [aria-hidden="true"]')) return false;
    return el.getClientRects().length > 0;
  });
}

/**
 * Traps Tab/Shift+Tab focus inside a modal dialog, moves focus into the dialog on open if nothing inside it has
 * `autoFocus`, and restores focus to the trigger element when closed. Safe with nested dialogs (only the topmost
 * dialog traps Tab). Pass `{ initialFocus: 'container' }` when opening a modal shouldn't show an immediate focus
 * ring on the first header button or dropdown (e.g. EntrySheet, ShareDialog).
 */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  active = true,
  options?: { initialFocus?: 'first' | 'container' },
) {
  const initialFocus = options?.initialFocus ?? 'first';
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogStack.push(el);

    if (!el.contains(document.activeElement)) {
      if (initialFocus === 'container') {
        el.focus({ preventScroll: true });
      } else {
        const first = focusableIn(el)[0];
        if (first) first.focus({ preventScroll: true });
        else el.focus({ preventScroll: true });
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      if (dialogStack[dialogStack.length - 1] !== el) return;
      const items = focusableIn(el);
      if (!items.length) {
        e.preventDefault();
        el.focus({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!current || !el.contains(current) || current === el) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && current === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && current === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const idx = dialogStack.lastIndexOf(el);
      if (idx >= 0) dialogStack.splice(idx, 1);
      const top = dialogStack[dialogStack.length - 1];
      if (previous?.isConnected && (!top || top.contains(previous))) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [ref, active, initialFocus]);
}
