import { describe, expect, it } from 'vitest';
import { eventLine, eventOf, EVENT_ID, withEvents, type EventRow, type SpaceEvent } from './spaceEvents';
import type { StreamItem } from './stream';
import type { NoteCard } from './types';

const row = (field: string, before: unknown, after: unknown, who: string | null = 'u2'): EventRow => ({
  id: 'r',
  at: 1,
  actor_id: 'u1',
  actor_name: 'Ann',
  field,
  before,
  after,
  who_id: who,
  who_name: who ? 'Sam' : null,
});
const role = (r: string) => ({ who: 'sam@example.com', role: r });

describe('space events', () => {
  it('reads the record of changes as lines, leaving out invites and role changes', () => {
    expect(eventOf(row('member', null, role('editor')))).toMatchObject({ kind: 'added', who: { id: 'u2' } });
    expect(eventOf(row('member', role('invited, editor'), role('editor')))).toMatchObject({ kind: 'joined', actor: { id: 'u2', name: 'Sam' } });
    expect(eventOf(row('member', role('editor'), null, 'u1'))).toMatchObject({ kind: 'left', actor: { id: 'u1' } });
    expect(eventOf(row('member', role('editor'), null))).toMatchObject({ kind: 'removed', who: { id: 'u2' } });
    expect(eventOf(row('name', 'Family', 'Home'))).toMatchObject({ kind: 'renamed', name: 'Home' });
    expect(eventOf(row('member', null, role('invited, viewer')))).toBeNull();
    expect(eventOf(row('member', role('invited, viewer'), null))).toBeNull();
    expect(eventOf(row('member', role('viewer'), role('editor')))).toBeNull();
    expect(eventOf(row('notify', null, 'all'))).toBeNull();
    // Departed anonymous member with masked actor (`'former'`) and `self: true` still renders `<Alias> joined` / `<Alias> left`.
    expect(
      eventOf({
        id: 'anon-join',
        at: 2,
        actor_id: 'former',
        actor_name: 'Former member',
        field: 'member',
        before: null,
        after: { who: 'Silver Fox', role: 'editor' },
        who_id: null,
        who_name: 'Silver Fox',
        self: true,
      }),
    ).toMatchObject({ kind: 'joined', actor: { id: null, name: 'Silver Fox' } });
    expect(
      eventOf({
        id: 'anon-leave',
        at: 3,
        actor_id: 'former',
        actor_name: 'Former member',
        field: 'member',
        before: { who: 'Silver Fox', role: 'editor' },
        after: null,
        who_id: null,
        who_name: 'Silver Fox',
        self: true,
      }),
    ).toMatchObject({ kind: 'left', actor: { id: null, name: 'Silver Fox' } });
  });

  it('says it with this account as You, and quotes a pinned message', () => {
    const ann = { id: 'u1', name: 'Ann' };
    const sam = { id: 'u2', name: 'Sam' };
    const at = { id: 'e', at: 1 };
    expect(eventLine({ ...at, actor: ann, kind: 'added', who: sam }, 'u1')).toBe('You added Sam');
    expect(eventLine({ ...at, actor: ann, kind: 'added', who: sam }, 'u2')).toBe('Ann added you');
    expect(eventLine({ ...at, actor: sam, kind: 'left' }, 'u1')).toBe('Sam left');
    expect(eventLine({ ...at, actor: ann, kind: 'renamed', name: 'Home' }, 'u2')).toBe('Ann renamed the space to “Home”');
    expect(eventLine({ ...at, actor: ann, kind: 'pinned' }, 'u2', 'Saturday?')).toBe('Ann pinned “Saturday?”');
    expect(eventLine({ ...at, actor: ann, kind: 'pinned' }, 'u1')).toBe('You pinned a message');
    expect(eventLine({ ...at, actor: ann, kind: 'pinned' }, 'u2', 'x'.repeat(60))).toBe(`Ann pinned “${'x'.repeat(39)}…”`);
  });

  it('puts the lines among the entries by when they happened', () => {
    const entry = (id: string, at: number): StreamItem => ({ card: { id } as NoteCard, day: '2026-12-10', at });
    const event = (id: string, at: number): SpaceEvent => ({ id, at, actor: { id: 'u1', name: 'Ann' }, kind: 'joined' });
    const out = withEvents([entry('a', 10), entry('b', 30)], [event('x', 5), event('y', 20), event('z', 40)], 'u2');
    expect(out.map((i) => i.card.id)).toEqual([`${EVENT_ID}x`, 'a', `${EVENT_ID}y`, 'b', `${EVENT_ID}z`]);
    expect(out[0].card).toMatchObject({ title: 'Ann joined', service: 'joined' });
    const made: SpaceEvent = { id: 'm', at: 20, actor: { id: 'u1', name: 'Ann' }, kind: 'created' };
    expect(withEvents([entry('a', 10)], [made], 'u2').map((i) => i.card.id)).toEqual(['a']);
    expect(withEvents([entry('a', 30)], [made], 'u1').map((i) => i.card.title)).toEqual(['You created the space', undefined]);
  });
});
