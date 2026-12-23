import { useCallback, useRef } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { canWriteIn, permissions } from '../domain/access';
import { canPinWithRole } from '../domain/chatSettings';
import { canRedo, canUndo, changeTitle, describeChange, matchesChange, nextRedo, nextUndo, type Change } from '../domain/changes';
import { isFiltered, parseFilter, type StreamFilter } from '../domain/stream';
import type { Card } from '../domain/types';
import { useServices, useToday } from '../state/CardsContext';
import type { CardRepository } from '../storage/repository';
import { getRequestAccount } from '../sync/http';
import { useViewOnly } from './viewOnly';
import { useToast } from './Toast';

export type Direction = 'undo' | 'redo';

/** Serializes undo/redo runs per repository so rapid Cmd+Z presses read changes strictly after the prior revert commits. */
const queues = new WeakMap<CardRepository, Promise<void>>();

function enqueueUndo(repo: CardRepository, task: () => Promise<void>): Promise<void> {
  const prev = queues.get(repo) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const settled = next.then(() => undefined, () => undefined);
  queues.set(repo, settled);
  return next;
}

/**
 * Whether a change can be undone or redone right now: its card still holds what the change (or its undo) left,
 * no vault it touches is locked, and this account may still change the card that way.
 */
export function useCanRevert() {
  // Read when undoing, as they are then: drawing nothing, it needn't redraw when they change.
  const { latest, keyring } = useServices();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  return useCallback(
    (change: Change, current: Card | undefined, direction: Direction): boolean => {
      if (viewOnlyRef.current) return false;
      if (!current || !(direction === 'undo' ? canUndo(change, current) : canRedo(change, current))) return false;
      const { vaults, locked, shared } = latest();
      const touched = [change.after.vaultId, change.before?.vaultId, current.vaultId];
      if (touched.some((id) => id && locked.has(id))) return false;
      // Do not mutate non-deleted fields on a card that was trashed on another device.
      if (current.deleted && change.before && !change.fields.includes('deleted')) return false;
      // Evaluate directly from latest() rather than usePermissions() so Restore -> Undo toasts work inside Trash.
      const can = permissions(current, vaults, shared);
      if (change.fields.includes('vaultId')) {
        // The vault it goes back to has to be one this account can still write to (and unsealed if E2EE, and allowed to hold pins).
        const target = direction === 'undo' ? change.before?.vaultId : change.after.vaultId;
        const vault = vaults.find((v) => v.id === target);
        if (!vault || !canWriteIn(vault, locked) || (vault.encryption && !keyring.key(vault.id))) return false;
        if (current.type !== 'tag' && current.pinnedAt && !canPinWithRole(vault.role, vault.chat)) return false;
      }
      const managing = !change.before || change.fields.includes('deleted') || change.fields.includes('vaultId');
      // Turning a card's view only on or off is taken back by whoever may turn it.
      if (change.before && change.fields.every((f) => f === 'viewOnly' || f === 'updatedAt')) return can.protect;
      if (change.fields.includes('pinnedAt') && !can.pin) return false;
      return managing ? can.manage : can.edit;
    },
    [latest],
  );
}

/** "Moved to Trash “Milk”", or for several, how many. */
function summary(changes: Change[], currentOf: (change: Change) => Card | undefined): string {
  if (changes.length !== 1) return `${changes.length} changes`;
  const [change] = changes;
  return `${describeChange(change)} “${changeTitle(change, currentOf(change))}”`;
}

type Pick = (changes: Change[], usable: (change: Change) => boolean) => Change[];

/**
 * What Undo and Redo keep to. On the history page narrowed by a filter, it's the changes that page shows, so
 * the last change to a todo can be undone without touching anything else. Anywhere else, everything.
 */
export function useUndoScope(): StreamFilter | undefined {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  if (pathname !== '/history') return undefined;
  const filter = parseFilter(params);
  return isFiltered(filter) ? filter : undefined;
}

/**
 * Undo and redo over everything this device changed. Each says what it did in a toast that offers the way back.
 * Changes are read through the repository, after any write still on its way, so undo right after an action
 * finds that action.
 */
export function useUndo() {
  const { repo, accountId } = useServices();
  const canRevert = useCanRevert();
  const toast = useToast();
  const today = useToday();
  const scope = useUndoScope();

  const run = useCallback(
    (direction: Direction, pick: Pick): Promise<void> => {
      const isAccountActive = () => !accountId || accountId === 'local' || getRequestAccount() === accountId;
      if (!isAccountActive()) return Promise.resolve();
      return enqueueUndo(repo, async () => {
        if (!isAccountActive()) return;
        const rows = await repo.readChanges();
        if (!isAccountActive()) return;
        const current = new Map(rows.map((row) => [row.change.n, row.current]));
        const picked = pick(
          rows.map((row) => row.change),
          (change) => canRevert(change, current.get(change.n), direction),
        );
        const done = picked.length ? await repo.revert(picked.map((c) => c.n), direction) : [];
        if (!isAccountActive()) return;
        if (!done.length) return toast(direction === 'undo' ? 'Nothing to undo' : 'Nothing to redo');
        const changes = picked.filter((c) => done.includes(c.n));
        const back: Direction = direction === 'undo' ? 'redo' : 'undo';
        toast(`${direction === 'undo' ? 'Undid' : 'Redid'}: ${summary(changes, (c) => current.get(c.n))}`, {
          action: { label: back === 'undo' ? 'Undo' : 'Redo', run: () => void run(back, (all, usable) => all.filter((c) => done.includes(c.n) && usable(c))) },
        });
      });
    },
    [repo, accountId, canRevert, toast],
  );

  const within = (changes: Change[]) => (scope ? changes.filter((c) => matchesChange(c, scope, today)) : changes);
  const undoAction = (action: string) => run('undo', (all, usable) => all.filter((c) => c.group === action && usable(c)));
  /** A toast's button that takes back `action`. */
  const undoButton = (action: string) => ({ label: 'Undo', run: () => void undoAction(action) });

  return {
    /** Takes back the last action, among the changes in scope. */
    undo: () => run('undo', (all, usable) => nextUndo(within(all), usable)),
    /** Puts back what was undone last. */
    redo: () => run('redo', (all, usable) => nextRedo(within(all), usable)),
    /** Takes back one action, named with `repo.action()` when it was made. */
    undoAction,
    undoButton,
    /** Says what was done, in a toast with an Undo that takes back `action`. */
    said: (message: string, action: string) => toast(message, { action: undoButton(action) }),
    /** Undoes or redoes these changes, by their place in the log. */
    revert: (ns: number[], direction: Direction) => run(direction, (all, usable) => all.filter((c) => ns.includes(c.n) && usable(c))),
  };
}
