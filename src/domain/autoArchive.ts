import { canPostWithRole, effectiveExpiresAt } from './chatSettings';
import { DAY } from './dates';
import type { Card, TodoCard, Vault } from './types';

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

/**
 * Disappearing / space-auto-delete entries that have reached their expiry at `now` and can be soft-deleted by this
 * device (unlocked, non-withheld, writable space). Complements the server-side cron so E2EE and offline sessions
 * also expire entries promptly.
 */
export function expiredCardsToDelete(cards: readonly Card[], vaults: readonly Vault[], locked: ReadonlySet<string>, now: number): Card[] {
  const editable = new Map<string, Vault>();
  for (const v of vaults) {
    if (!locked.has(v.id) && !v.withheld && canPostWithRole(v.role ?? 'owner', v.chat)) editable.set(v.id, v);
  }
  if (!editable.size) return [];
  return cards.filter((c) => {
    if (c.deleted || c.type === 'tag') return false;
    const vault = editable.get(c.vaultId);
    if (!vault) return false;
    const exp = effectiveExpiresAt(c, vault.chat);
    return exp !== null && exp <= now;
  });
}
