import { canPostWithRole } from './chatSettings';
import { DAY } from './dates';
import type { TodoCard, Vault } from './types';

/**
 * The done todos to archive now, by their spaces' settings (`archiveDoneDays`): those left unchanged that long, as
 * counted from the last change to them, not from when they were ticked. So a todo brought back from the Archive, or
 * changed after it was done, stays out for as long again, rather than going straight back in. Only in spaces this
 * account can change, and not in one that's locked here. `todos` is the index's: live, unarchived, no templates.
 */
export function doneTodosToArchive(todos: readonly TodoCard[], vaults: readonly Vault[], locked: ReadonlySet<string>, now: number): TodoCard[] {
  const after = new Map<string, number>();
  for (const v of vaults) {
    const days = v.chat?.archiveDoneDays;
    if (days && !locked.has(v.id) && !v.withheld && canPostWithRole(v.role ?? 'owner', v.chat)) after.set(v.id, days * DAY);
  }
  if (!after.size) return [];
  return todos.filter((t) => {
    const wait = after.get(t.vaultId);
    return wait !== undefined && t.status === 'done' && !t.archived && !t.viewOnly && now - Math.max(t.updatedAt, t.completedAt ?? 0) >= wait;
  });
}
