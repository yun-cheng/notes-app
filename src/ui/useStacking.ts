import { canWriteIn, mainVault } from '../domain/access';
import { displayTitle } from '../domain/content';
import { isStack, stackPlan, stacksOf } from '../domain/stacks';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { entries } from './entryActions';
import { useToast } from './Toast';
import { useUndo } from './useUndo';
import { usePermissions, useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

/** Stacks open in the journal, showing their entries: kept while the app is open. */
export const openStacks = new Set<string>();

/**
 * Stacking picked entries: into the stack picked with them, at its end, or into a new stack, saved at the time of
 * stacking so it shows in the journal now, opened to show them. Each leaves any other stack it was in. One action,
 * undone from its toast. Stacks picked besides the one they go into stay as they are.
 */
export function useStacking() {
  const { index, repo, vaults, locked, accountId } = useCards();
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const { undoButton } = useUndo();

  return async (ids: string[]) => {
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    const picked = ids
      .map((id) => index.byId.get(id))
      .filter((c): c is NoteCard | TodoCard => !!c && !c.deleted && !c.archived && !c.template && (c.type === 'note' || c.type === 'todo'));
    const into = picked.find((c): c is NoteCard => isStack(c) && may(c).edit);
    const ownerOf = stacksOf(index);
    const editableStacks = index.live.filter((c): c is NoteCard => isStack(c) && may(c).edit);
    const stacking = picked
      .filter((c) => {
        if (isStack(c)) return false;
        const currentStackId = ownerOf.get(c.id);
        if (currentStackId && currentStackId !== into?.id) {
          const currentStack = index.byId.get(currentStackId);
          if (isStack(currentStack) && !may(currentStack).edit) return false;
        }
        return true;
      })
      .sort((a, b) => a.createdAt - b.createdAt);
    if (!stacking.length || (!into && stacking.length < 2)) {
      toast('Pick two or more entries to stack, or a stack and the entries to put in it.');
      return;
    }
    try {
      if (into) {
        // Queue all writes synchronously in one microtask turn so repo.action() groups them into one Undo.
        const action = repo.action();
        const lists = stackPlan(stacking.map((c) => c.id), into, editableStacks);
        await Promise.all([...lists].map(([id, stack]) => repo.update(id, { stack })));
        openStacks.add(into.id);
        toast(`Added ${entries(stacking.length)} to “${displayTitle(into)}”`, { action: undoButton(action) });
        return;
      }
      const first = stacking[0];
      const preferred = vaults.find((v) => v.id === first.vaultId);
      const fallback = mainVault(vaults, accountId);
      const targetVault =
        (preferred && canWriteIn(preferred, locked) ? preferred : null) ??
        (fallback && canWriteIn(fallback, locked) ? fallback : null) ??
        vaults.find((v) => canWriteIn(v, locked)) ??
        null;
      if (!targetVault) {
        toast('Unlock a writable space first.');
        return;
      }
      const action = repo.action();
      const fresh = { id: repo.newId(), stack: [] } as unknown as NoteCard;
      const lists = stackPlan(stacking.map((c) => c.id), fresh, editableStacks);
      await Promise.all([
        ...[...lists].filter(([id]) => id !== fresh.id).map(([id, stack]) => repo.update(id, { stack })),
        repo.createNote({ id: fresh.id, stack: lists.get(fresh.id), vaultId: targetVault.id }),
      ]);
      openStacks.add(fresh.id);
      toast(`Stacked ${entries(stacking.length)}`, { action: undoButton(action) });
    } catch {
      toast("Couldn't stack those entries right now.");
    }
  };
}

/**
 * Taking an entry out of the stack it's in, back into the stream: `stackOf` is that stack, where this account may
 * change it, and `takeOut` does it, undone from its toast. In the entry's menu and its sheet.
 */
export function useTakeOut() {
  const { index, repo } = useCards();
  const may = usePermissions();
  const { said } = useUndo();
  const stackOf = (card: NoteCard | TodoCard): NoteCard | null => {
    const stack = index.byId.get(stacksOf(index).get(card.id) ?? '');
    return isStack(stack) && may(stack).edit ? stack : null;
  };
  const takeOut = (card: NoteCard | TodoCard) => {
    const stack = stackOf(card);
    if (!stack) return;
    const action = repo.action();
    void repo.update(stack.id, { stack: stack.stack!.filter((id) => id !== card.id) });
    said(`Took “${displayTitle(card)}” out of the stack`, action);
  };
  return { stackOf, takeOut };
}
