import { useEffect, useRef } from 'react';
import { composing } from './composing';

/**
 * The report form opens over anything (a photo full screen, an open entry, a menu), each listening for keys of its own.
 * While it's open the keys are its alone: Escape closes its top part, and typing turns no photos underneath. Listened
 * for from the start, so it comes before whatever opened since.
 */
interface Open {
  close: () => void;
  onKey?: (e: KeyboardEvent) => void;
}
const open: Open[] = [];

export function startReportKeys() {
  window.addEventListener(
    'keydown',
    (e) => {
      const top = open.at(-1);
      if (!top) return;
      // Let Tab reach document capture listeners so `useDialogFocus` modal focus trapping keeps working.
      if (e.key === 'Tab') return;
      e.stopImmediatePropagation();
      // Escape while composing (Chinese, Japanese, including Safari keyCode 229) leaves the composing, not the form.
      if (e.key === 'Escape' && !composing(e)) {
        e.preventDefault();
        top.close();
      } else top.onKey?.(e);
    },
    true,
  );
}

export function useReportKeys(close: () => void, onKey?: (e: KeyboardEvent) => void) {
  const latest = useRef<Open>({ close, onKey });
  latest.current = { close, onKey };
  useEffect(() => {
    const entry: Open = { close: () => latest.current.close(), onKey: (e) => latest.current.onKey?.(e) };
    open.push(entry);
    return () => {
      const idx = open.indexOf(entry);
      if (idx >= 0) open.splice(idx, 1);
    };
  }, []);
}
