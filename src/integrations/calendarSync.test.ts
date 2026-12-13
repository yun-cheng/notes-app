import { describe, expect, it, vi } from 'vitest';
import { calendarEventCardId, calendarEventToDoc, type CalendarEvent } from '../domain/calendarImport';
import type { CardIndex } from '../domain/cardIndex';
import type { Card, TodoCard, Vault } from '../domain/types';
import { applyCalendarEvents, type CalendarSyncDeps } from './calendarSync';

function makeVault(): Vault {
  return {
    id: 'v1',
    name: 'Personal',
    kind: 'personal',
    role: 'owner',
    withheld: false,
    encrypted: false,
  } as unknown as Vault;
}

function makeEvent(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'ev-1',
    uid: 'ev-1',
    summary: 'Dentist',
    description: 'Bring insurance card',
    location: 'Downtown',
    htmlLink: null,
    startDate: '2026-08-10',
    startTime: '14:00',
    endDate: '2026-08-10',
    endTime: '15:00',
    allDay: false,
    cancelled: false,
    createdAt: null,
    updatedAt: null,
    ...over,
  };
}

function makeHarness(initialCards: Card[] = []) {
  const byId = new Map<string, Card>();
  for (const c of initialCards) byId.set(c.id, c);
  const lockedCards = new Set<string>();
  const tags: Card[] = [];

  const createTag = vi.fn(async ({ title, vaultId }: { title: string; vaultId: string }) => {
    const t = { id: `tag-${tags.length + 1}`, type: 'tag', title, vaultId, deleted: false, tags: [], content: { type: 'doc', content: [] }, createdAt: 1, updatedAt: 1 } as unknown as Card;
    tags.push(t);
    return t;
  });

  const createTodo = vi.fn(async (input: Record<string, unknown>) => {
    const todo = {
      type: 'todo',
      deleted: false,
      createdAt: 1,
      updatedAt: 1,
      ...input,
    } as unknown as TodoCard;
    byId.set(todo.id, todo);
    return todo;
  });

  const update = vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const cur = byId.get(id);
    if (cur) byId.set(id, { ...cur, ...patch } as Card);
  });

  const setDeleted = vi.fn(async (id: string, deleted: boolean) => {
    const cur = byId.get(id);
    if (cur) byId.set(id, { ...cur, deleted } as Card);
  });

  const sync = vi.fn();

  const deps: CalendarSyncDeps = {
    index: {
      byId,
      lockedCards,
      tags,
      tagGroups: { groups: [] },
    } as unknown as CardIndex,
    repo: {
      action: vi.fn(() => 'act-1'),
      createTag,
      createTodo,
      update,
      setDeleted,
    } as unknown as CalendarSyncDeps['repo'],
    sync,
    accountId: 'acc-1',
    author: { id: 'acc-1', name: 'Ann', picture: null },
    sharedInto: new Map(),
  };

  return { deps, byId, lockedCards, createTag, createTodo, update, setDeleted, sync };
}

describe('calendarSync applyCalendarEvents', () => {
  it('is idempotent on unchanged events and updates only when fields change', async () => {
    const h = makeHarness();
    const vault = makeVault();
    const ev = makeEvent();

    const first = await applyCalendarEvents(h.deps, vault, 'gcal:1', 'Work', [ev], { tagWithCalendarName: true, auto: true });
    expect(first).toEqual({ addedCount: 1, updatedCount: 0, removedCount: 0 });
    expect(h.createTodo).toHaveBeenCalledTimes(1);
    expect(h.createTag).toHaveBeenCalledTimes(1);

    // Second sync with identical event must be a complete no-op
    const second = await applyCalendarEvents(h.deps, vault, 'gcal:1', 'Work', [ev], { tagWithCalendarName: true, auto: true });
    expect(second).toEqual({ addedCount: 0, updatedCount: 0, removedCount: 0 });
    expect(h.update).not.toHaveBeenCalled();

    // Third sync with modified summary updates once
    const third = await applyCalendarEvents(
      h.deps,
      vault,
      'gcal:1',
      'Work',
      [makeEvent({ summary: 'Dentist (Rescheduled)' })],
      { tagWithCalendarName: true, auto: true },
    );
    expect(third).toEqual({ addedCount: 0, updatedCount: 1, removedCount: 0 });
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it('never resurrects user-trashed cards and skips locked cards', async () => {
    const vault = makeVault();
    const trashedId = await calendarEventCardId(vault.id, 'gcal:1', 'ev-trashed');
    const lockedId = await calendarEventCardId(vault.id, 'gcal:1', 'ev-locked');
    const trashedCard = {
      id: trashedId,
      type: 'todo',
      title: 'Old',
      due: '2026-08-10',
      dueTime: '14:00',
      start: null,
      content: calendarEventToDoc(makeEvent({ uid: 'ev-trashed' })),
      tags: [],
      vaultId: vault.id,
      done: false,
      deleted: true,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as TodoCard;

    const h = makeHarness([trashedCard]);
    h.lockedCards.add(lockedId);

    const res = await applyCalendarEvents(
      h.deps,
      vault,
      'gcal:1',
      'Work',
      [makeEvent({ uid: 'ev-trashed' }), makeEvent({ uid: 'ev-locked' })],
      { tagWithCalendarName: true, auto: true },
    );
    expect(res).toEqual({ addedCount: 0, updatedCount: 0, removedCount: 0 });
    expect(h.createTodo).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.createTag).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
  });

  it('soft-deletes cancelled events and deduplicates repeated UIDs in one batch', async () => {
    const h = makeHarness();
    const vault = makeVault();
    const ev = makeEvent({ uid: 'dup-1' });

    const first = await applyCalendarEvents(h.deps, vault, 'gcal:1', 'Work', [ev, ev], { tagWithCalendarName: false });
    expect(first).toEqual({ addedCount: 1, updatedCount: 0, removedCount: 0 });
    expect(h.createTodo).toHaveBeenCalledTimes(1);

    const cancelled = await applyCalendarEvents(
      h.deps,
      vault,
      'gcal:1',
      'Work',
      [makeEvent({ uid: 'dup-1', cancelled: true })],
      { tagWithCalendarName: false },
    );
    expect(cancelled).toEqual({ addedCount: 0, updatedCount: 0, removedCount: 1 });
    expect(h.setDeleted).toHaveBeenCalledTimes(1);
  });
});
