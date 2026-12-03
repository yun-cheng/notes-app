import { retypePatch, type EntryType } from './retype';
import { tagsForStatus } from './board';
import { withTag, type TagGroup } from './tagGroups';
import { completeTodo } from './todos';
import type { Card, JSONNode, Repeat } from './types';

/** A change applied to many entries at once. */
export type BatchEdit =
  | { kind: 'add-tag'; tagId: string }
  | { kind: 'remove-tag'; tagId: string }
  | { kind: 'status'; status: 'open' | 'done' }
  | { kind: 'waiting'; waiting: boolean }
  | { kind: 'due'; due: string | null }
  | { kind: 'type'; type: EntryType }
  | { kind: 'pin'; pinnedAt: number | null };

/** The fields a batch edit touches, as the repository's update takes them. */
export interface BatchPatch {
  type?: EntryType;
  title?: string;
  content?: JSONNode;
  tags?: string[];
  status?: 'open' | 'done';
  due?: string | null;
  dueTime?: string | null;
  repeat?: Repeat | null;
  waiting?: boolean;
  pinnedAt?: number | null;
}

/** One card's change, with the patch that puts it back. */
export interface BatchStep {
  id: string;
  patch: BatchPatch;
  undo: BatchPatch;
}

/**
 * What a batch edit changes, card by card. Cards it doesn't apply to (a todo status on a note) or that already
 * match are left out, so the count shown and the undo cover only real changes. Marking a repeating todo done
 * moves it to its next due date (`today` is when it's done), and taking a todo's date off takes its time and
 * repeat with it. A todo marked done or open on a board with a Done column moves into it or out of it too.
 */
export function planBatch(cards: Card[], edit: BatchEdit, groupOf: Map<string, TagGroup> = new Map(), today = ''): BatchStep[] {
  const steps: BatchStep[] = [];
  const groups = [...new Set(groupOf.values())];
  for (const card of cards) {
    if (card.type === 'tag') continue;
    if (edit.kind === 'add-tag' && !card.tags.includes(edit.tagId)) {
      // A tag from a one-choice group (Priority) replaces the group's other tag.
      steps.push({ id: card.id, patch: { tags: withTag(card.tags, edit.tagId, groupOf) }, undo: { tags: card.tags } });
    } else if (edit.kind === 'remove-tag' && card.tags.includes(edit.tagId)) {
      steps.push({ id: card.id, patch: { tags: card.tags.filter((t) => t !== edit.tagId) }, undo: { tags: card.tags } });
    } else if (edit.kind === 'status' && card.type === 'todo' && card.status !== edit.status) {
      const { patch, undo } = edit.status === 'done' ? completeTodo(card, today) : { patch: { status: edit.status }, undo: { status: card.status } };
      const tags = 'status' in patch ? tagsForStatus(card.tags, groups, edit.status) : card.tags;
      steps.push(tags === card.tags ? { id: card.id, patch, undo } : { id: card.id, patch: { ...patch, tags }, undo: { ...undo, tags: card.tags } });
    } else if (edit.kind === 'waiting' && card.type === 'todo' && card.status === 'open' && !!card.waiting !== edit.waiting) {
      steps.push({ id: card.id, patch: { waiting: edit.waiting }, undo: { waiting: !!card.waiting } });
    } else if (edit.kind === 'due' && card.type === 'todo' && card.due !== edit.due) {
      const clears = edit.due === null && (card.dueTime || card.repeat);
      steps.push({
        id: card.id,
        patch: { due: edit.due, ...(clears ? { dueTime: null, repeat: null } : {}) },
        undo: { due: card.due, ...(clears ? { dueTime: card.dueTime ?? null, repeat: card.repeat ?? null } : {}) },
      });
    } else if (edit.kind === 'type' && (card.type === 'note' || card.type === 'todo')) {
      const change = retypePatch(card, edit.type);
      if (change) steps.push({ id: card.id, ...change });
    } else if (edit.kind === 'pin' && Boolean(card.pinnedAt) !== Boolean(edit.pinnedAt)) {
      steps.push({ id: card.id, patch: { pinnedAt: edit.pinnedAt }, undo: { pinnedAt: card.pinnedAt ?? null } });
    }
  }
  return steps;
}

/** Tags on any of the cards, with how many carry each, most common first. */
export function tagCounts(cards: Card[]): { tagId: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const card of cards) for (const t of card.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([tagId, count]) => ({ tagId, count })).sort((a, b) => b.count - a.count);
}

/** The IDs from `from` to `to` in `order`, both included, for a shift-click range. */
export function rangeBetween(order: string[], from: string, to: string): string[] {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0) return [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}
