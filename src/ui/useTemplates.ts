import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { canWriteIn, mainVault } from '../domain/access';
import { cardPages, displayTitle } from '../domain/content';
import { fromTemplate } from '../domain/templates';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCards, useServices, useToday } from '../state/CardsContext';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';
import { entryPath, sheetState, TEMPLATES_PATH } from './paths';
import { useToast } from './Toast';
import { useUndo } from './useUndo';

type Entry = NoteCard | TodoCard;

/** The writable unlocked vault an entry made from another goes in, or null if none is unlocked. */
function useVaultFor() {
  const { vaults, locked, accountId } = useCards();
  return (card: Entry): string | null => {
    const preferred = vaults.find((v) => v.id === card.vaultId);
    if (preferred && canWriteIn(preferred, locked)) return preferred.id;
    const fallback = mainVault(vaults, accountId);
    if (fallback && canWriteIn(fallback, locked)) return fallback.id;
    return vaults.find((v) => canWriteIn(v, locked))?.id ?? null;
  };
}

/**
 * Starting a new entry from a template: a copy of it, with checklists unticked and `{date}` filled in, opened in a
 * sheet ready to type, where Discard trashes it again.
 */
export function useStartFromTemplate() {
  const { repo } = useServices();
  const today = useToday();
  const navigate = useNavigate();
  const location = useLocation();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const vaultFor = useVaultFor();
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return async (template: Entry) => {
    if (creatingRef.current) return;
    if (viewOnly) return toast(VIEW_ONLY_NOTE);
    const vaultId = vaultFor(template);
    if (!vaultId) return toast('Unlock a writable space first.');
    creatingRef.current = true;
    try {
      const made = fromTemplate(template, today);
      const common = { title: made.title, content: made.content, pages: made.pages, tags: made.tags, color: made.color, preview: made.preview, vaultId };
      const card = made.type === 'todo' ? await repo.createTodo(common) : await repo.createNote(common);
      if (mountedRef.current) void navigate(entryPath(card.id), { state: sheetState(location, card, { fresh: true }) });
    } catch {
      if (mountedRef.current) toast("Couldn't start from that template right now.");
    } finally {
      creatingRef.current = false;
    }
  };
}

/**
 * Saving a copy of an entry as a template, under the journal's Templates filter, to start new entries from; the
 * entry itself stays as it is, where it is. The copy has its words, pages, tags, color and previews, and a todo's
 * copy is an open todo without dates, which a template wouldn't pass on anyway. With an undo.
 */
export function useSaveAsTemplate() {
  const { repo } = useCards();
  const navigate = useNavigate();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const { undoButton } = useUndo();
  const vaultFor = useVaultFor();
  return async (card: Entry) => {
    if (viewOnly) return toast(VIEW_ONLY_NOTE);
    const vaultId = vaultFor(card);
    if (!vaultId) return toast('Unlock a writable space first.');
    const action = repo.action();
    const copy = { title: card.title, content: card.content, pages: cardPages(card), tags: card.tags, vaultId, color: card.color ?? undefined, preview: card.preview, template: true };
    try {
      await (card.type === 'todo' ? repo.createTodo(copy) : repo.createNote(copy));
      toast(`Saved a template of “${displayTitle(card)}”`, {
        actions: [
          { label: 'Show', run: () => void navigate(TEMPLATES_PATH) },
          undoButton(action),
        ],
      });
    } catch {
      toast("Couldn't save that template right now.");
    }
  };
}
