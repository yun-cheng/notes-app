import { pinLine } from './content';
import type { StreamItem } from './stream';
import { toDateKey } from './dates';
import type { NoteCard } from './types';

/**
 * What happened in a shared space, as a line in its chat the way Telegram and WhatsApp show one ("Ann added Sam",
 * "Sam left"), since 2026-12-10. They come from the server's record of the space's changes
 * (`settings_changes`), so they're there however the change was made (by an invite taken up at someone's first
 * sign-in too), in an encrypted space as well, and for what happened before this was built. A space imported from
 * Telegram has its own lines as entries instead (`service`, `telegramImport.ts`), and a pin is an entry too (`service:
 * 'pinned'`), as the server can't read one in an encrypted space.
 */

export interface EventPerson {
  id: string | null;
  name: string;
}

export type SpaceEvent = { id: string; at: number; actor: EventPerson } & (
  | { kind: 'created' }
  | { kind: 'added'; who: EventPerson }
  | { kind: 'joined' }
  | { kind: 'left' }
  | { kind: 'removed'; who: EventPerson }
  | { kind: 'renamed'; name: string }
  | { kind: 'pinned' }
);

/** What starts the ID of an event's line in the stream: not an entry, so nothing picks, opens or changes it. */
export const EVENT_ID = 'space-event:';
export const isEventLine = (id: string) => id.startsWith(EVENT_ID);

/** One row of the record, as the server reads it: who did it, what it changed, and who it was about. */
export interface EventRow {
  id: string;
  at: number;
  actor_id: string | null;
  actor_name: string | null;
  field: string;
  before: unknown;
  after: unknown;
  who_id: string | null;
  who_name: string | null;
  /** True when the actor acted on themselves (e.g. self-join or self-leave), even if masked after departure. */
  self?: boolean;
}

const roleOf = (v: unknown): string | null => (v && typeof v === 'object' && typeof (v as { role?: unknown }).role === 'string' ? (v as { role: string }).role : null);
const invited = (role: string | null) => !!role?.startsWith('invited');

/**
 * The line a row of the record makes, or null for one that makes none: an invite not yet taken up, or a role
 * changed, which Telegram doesn't show either.
 */
export function eventOf(row: EventRow): SpaceEvent | null {
  const actor: EventPerson = { id: row.actor_id, name: row.actor_name || 'Someone' };
  const who: EventPerson = { id: row.who_id, name: row.who_name || 'Someone' };
  const base = { id: row.id, at: row.at, actor };
  if (row.field === 'name') return typeof row.after === 'string' && row.after ? { ...base, kind: 'renamed', name: row.after } : null;
  if (row.field !== 'member') return null;
  const before = roleOf(row.before);
  const after = roleOf(row.after);
  if (after && !invited(after)) {
    if (invited(before)) return { ...base, actor: who, kind: 'joined' };
    if (before) return null;
    if (row.self || (row.who_id && row.who_id === row.actor_id)) {
      return { ...base, actor: row.who_name ? who : actor, kind: 'joined' };
    }
    return { ...base, kind: 'added', who };
  }
  if (!after && before && !invited(before)) {
    if (row.self || (row.who_id && row.who_id === row.actor_id)) {
      return { ...base, actor: row.who_name ? who : actor, kind: 'left' };
    }
    return { ...base, kind: 'removed', who };
  }
  return null;
}

/**
 * The words of an event's line, with this account as You: "You added Sam", "Sam left", "Ann renamed the space to
 * “Home”". A pin quotes the message pinned (`quote`, when this device has it), else says a message.
 */
export function eventLine(event: SpaceEvent, me: string, quote?: string): string {
  const name = (p: EventPerson) => (p.id && p.id === me ? 'You' : p.name);
  const actor = name(event.actor);
  switch (event.kind) {
    case 'created':
      return `${actor} created the space`;
    case 'added':
      return `${actor} added ${name(event.who) === 'You' ? 'you' : name(event.who)}`;
    case 'joined':
      return `${actor} joined`;
    case 'left':
      return `${actor} left`;
    case 'removed':
      return `${actor} removed ${name(event.who) === 'You' ? 'you' : name(event.who)}`;
    case 'renamed':
      return `${actor} renamed the space to “${event.name}”`;
    case 'pinned':
      return pinLine(actor, quote);
  }
}

/**
 * The stream with a space's events among its entries by when they happened, each as a line that's no entry
 * (`EVENT_ID`), under the badge of its day. `items` is oldest first, as the stream in written order is.
 */
export function withEvents(items: StreamItem[], events: readonly SpaceEvent[], me: string): StreamItem[] {
  // Made after the first entry in it (one brought in, or written for an earlier day), the space says nothing of
  // being made: the line would sit among what came before it.
  const shown = events.filter((e) => e.kind !== 'created' || !items.length || items[0].at >= e.at);
  if (!shown.length) return items;
  const lines = shown.map((e): StreamItem => {
    const card = { id: `${EVENT_ID}${e.id}`, type: 'note', vaultId: '', title: eventLine(e, me), content: { type: 'doc' }, tags: [], createdAt: e.at, updatedAt: e.at, deleted: false, seq: 0, service: e.kind } as NoteCard;
    return { card, day: toDateKey(new Date(e.at)), at: e.at };
  });
  const out: StreamItem[] = [];
  let j = 0;
  for (const item of items) {
    while (j < lines.length && lines[j].at <= item.at) out.push(lines[j++]);
    out.push(item);
  }
  while (j < lines.length) out.push(lines[j++]);
  return out;
}
