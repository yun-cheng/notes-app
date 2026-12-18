import type { NoteCard, TodoCard } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { useEntryActions } from './entryActions';
import { Icon } from './Icon';
import { useUndo } from './useUndo';

type Entry = NoteCard | TodoCard;

/**
 * The copy button beside a bubble's top, shown on hover, in the row's room beside it, so it covers none of the text. Everything else is in the entry's menu, from a right-click on the bubble (or the menu key, or
 * Shift+F10), which starts with Edit (`useEntryMenu`). A phone has no hover; a tap opens the entry, whose sheet has
 * every action, and a todo's due date in its bubble can be tapped.
 */
export function BubbleCopy({ card }: { card: Entry }) {
  const { copyCards } = useEntryActions();
  return (
    <button type="button" className="bubble__copy" aria-label="Copy" title="Copy" onClick={(e) => copyCards([card], undefined, e.currentTarget)}>
      <Icon name="copy" size={14} />
    </button>
  );
}

/** Turns an entry's own view only on or off, with an undo. */
export function useEntryViewOnly(card: Entry) {
  const { repo } = useServices();
  const { said } = useUndo();
  return () => {
    const on = !card.viewOnly;
    const action = repo.action();
    void repo.update(card.id, { viewOnly: on });
    said(on ? 'Made view only' : 'It can be changed again', action);
  };
}
