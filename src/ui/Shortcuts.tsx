import { Fragment, useEffect, useRef } from 'react';
import { useBackToClose } from './backStack';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
/** The command key as the keyboard shows it: ⌘ on a Mac, Ctrl elsewhere. */
export const MOD = isMac ? '⌘' : 'Ctrl+';
export const REDO_KEYS = isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z';

const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: 'Anywhere',
    keys: [
      [`${MOD}K`, 'Commands and search'],
      ['/', 'Search the journal, Links or Files in place; elsewhere, commands and search'],
      ['?', 'These shortcuts'],
      ['!', 'Report a problem with what’s on screen'],
      [`${MOD}\\`, 'Hide or show the sidebar, on a computer'],
      [isMac ? '⇧⌘L' : 'Ctrl+Shift+L', 'Lock all private spaces'],
      [`${MOD}Z`, 'Undo the last change, outside a text box'],
      [REDO_KEYS, 'Redo'],
    ],
  },
  {
    title: 'Entries in the journal',
    keys: [
      [`${MOD}A`, 'Select all shown'],
      ['Double-click', 'Open an entry to edit it'],
      ['Double-click beside one', 'Start selecting (then click rows to pick more)'],
      [`Shift-click, ${MOD}-click`, 'Select a range, or one more'],
      ['Drag from empty space', 'Select with a box'],
      ['↑ ↓', 'Move between entries; with none focused, to the one above or below the middle of the screen'],
      ['Home End', 'First or last entry'],
      ['← →', 'Previous or next page of the focused entry, round from the last to the first'],
      ['Shift ↑ ↓', 'Select while moving'],
      ['Space', 'Select or unselect the focused entry; with none focused, focus the one in the middle'],
      ['Enter', 'Edit the focused entry'],
      [`${MOD}C`, 'Copy the selected entries'],
      [`${MOD}X`, 'Cut them'],
      [`${MOD}V`, 'Paste copied entries; anything else goes in the writing box'],
      ['Delete', 'Move the selected entries to the Trash'],
      ['Esc', 'Stop selecting, then leave the focused entry'],
    ],
  },
  {
    title: 'Writing box',
    keys: [
      ['Enter', 'Save'],
      ['Shift Enter', 'New line, or the next checkbox'],
      ['[] or TODO', 'Start a todo'],
      ['#', 'Tag'],
      ['@', 'Due date, time (@3pm) or repeat (@weekly)'],
      ['/', 'Lists, headings, photos, files and more'],
    ],
  },
  {
    title: 'An open entry',
    keys: [
      ['Enter, Shift Enter', 'New line, or the next item in a list'],
      ['Esc', 'Close it'],
    ],
  },
  {
    title: 'A photo full screen',
    keys: [
      ['← →', 'Previous or next photo'],
      ['+ − 0', 'Zoom in, zoom out, or fit to the screen'],
      [`${MOD}C`, 'Copy the photo'],
      ['Esc', 'Close it'],
    ],
  },
  {
    title: 'The Photos page',
    keys: [
      [`${MOD}A`, 'Pick every photo'],
      [`${MOD}-click`, 'Pick a photo, or unpick it'],
      ['Shift-click', 'Pick every photo from the last one picked'],
      [`${MOD}C`, 'Copy the one photo picked'],
      ['Esc', 'Stop picking'],
    ],
  },
];

/** Every keyboard shortcut, opened with `?` or from the command box. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(onClose);
  useBackToClose(onClose, true, { global: true });
  useDialogFocus(dialogRef);
  useEscapeToClose(onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?') return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const backdrops = document.querySelectorAll('.dialog-backdrop');
      if (backdrops.length > 1 && dialogRef.current && !backdrops[backdrops.length - 1]?.contains(dialogRef.current)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} className="dialog shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
        <h2 className="shortcuts__title">Keyboard shortcuts</h2>
        {GROUPS.map((group) => (
          <section key={group.title}>
            <h3>{group.title}</h3>
            <dl className="shortcuts__list">
              {group.keys.map(([keys, what]) => (
                <Fragment key={keys}>
                  <dt>
                    <kbd>{keys}</kbd>
                  </dt>
                  <dd>{what}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
        ))}
        <div className="note-sheet__bar">
          <span className="note-sheet__spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
