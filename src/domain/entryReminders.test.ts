import { describe, expect, it } from 'vitest';
import {
  buildReminderPresets,
  canRemindEveryone,
  cardToPayload,
  cardToScheduledPayload,
  formatReminderBadge,
  formatReminderTime,
  parseLocalDateTime,
  scheduledPayloadPreview,
  scheduledToCard,
  toLocalDateInput,
  toLocalTimeInput,
  whenRangeForScheduled,
} from './entryReminders';
import type { NoteCard, TodoCard } from './types';

describe('entryReminders domain helpers', () => {
  it('builds Telegram-style presets in ascending future order', () => {
    const morning = new Date(2026, 11, 16, 10, 0, 0, 0).getTime(); // Wed 10:00 AM local
    const presets = buildReminderPresets(morning, 'en-US');
    expect(presets.map((p) => p.id)).toEqual(['20m', '1h', '3h', 'tonight', 'tomorrow', 'next-mon']);
    for (const p of presets) expect(p.at).toBeGreaterThan(morning);

    // After 7:30 PM, "Tonight" is omitted so presets stay in the future.
    const lateEvening = new Date(2026, 11, 16, 19, 45, 0, 0).getTime();
    const latePresets = buildReminderPresets(lateEvening, 'en-US');
    expect(latePresets.some((p) => p.id === 'tonight')).toBe(false);
  });

  it('formats reminder times and compact badges cleanly', () => {
    const now = new Date(2026, 11, 16, 14, 0, 0, 0).getTime();
    expect(formatReminderTime(now - 1000, now, 'en-US')).toBe('Due now');
    expect(formatReminderTime(now + 20 * 60_000, now, 'en-US')).toBe('in 20m');
    expect(formatReminderBadge(now + 20 * 60_000, now, 'en-US')).toBe('20m');
    expect(formatReminderTime(now + 2 * 3600_000, now, 'en-US')).toContain('Today');
    expect(formatReminderTime(new Date(2026, 11, 17, 9, 0, 0, 0).getTime(), now, 'en-US')).toContain('Tomorrow');
  });

  it('round-trips local date and time inputs and rejects invalid dates', () => {
    const ts = new Date(2026, 11, 20, 15, 45, 0, 0).getTime();
    const dateStr = toLocalDateInput(ts);
    const timeStr = toLocalTimeInput(ts);
    expect(dateStr).toBe('2026-12-20');
    expect(timeStr).toBe('15:45');
    expect(parseLocalDateTime(dateStr, timeStr)).toBe(ts);
    expect(parseLocalDateTime('2026-02-31', '09:00')).toBeNull();
    expect(parseLocalDateTime('bad', '09:00')).toBeNull();
  });

  it('extracts readable previews and redacts encrypted scheduled payloads', () => {
    const plain = JSON.stringify({
      type: 'note',
      title: 'Send invoice',
      content: { type: 'doc', content: [] },
      tags: [],
      createdAt: 1,
    });
    expect(scheduledPayloadPreview(plain)).toBe('Send invoice');
    expect(scheduledPayloadPreview('e1:opaque-ciphertext')).toBe('Encrypted scheduled message');
  });

  it('converts between scheduled cards and normal entries while stripping sent-only fields', () => {
    const sendAt = 1_800_000_000_000;
    const sent: NoteCard = {
      id: 'c1',
      vaultId: 'v1',
      type: 'note',
      title: 'Release notes',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ship v2' }] }] },
      tags: ['t1'],
      color: 'blue',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_500,
      deleted: false,
      seq: 42,
      pinnedAt: 1_700_000_000_100,
      archived: false,
      telegram: { chat: 'tg1', id: 99 },
      reactions: { '👍': ['u1'] },
    };

    const payload = cardToScheduledPayload(sent, sendAt);
    expect(payload.type).toBe('note');
    expect(payload.createdAt).toBe(sendAt);
    expect(payload.title).toBe('Release notes');
    expect(payload.tags).toEqual(['t1']);
    expect(payload.color).toBe('blue');
    expect('id' in payload).toBe(false);
    expect('telegram' in payload).toBe(false);
    expect('pinnedAt' in payload).toBe(false);
    expect('reactions' in payload).toBe(false);

    const synth = scheduledToCard({ id: 'sched-1', vaultId: 'v1', sendAt, updatedAt: sendAt - 10 }, payload);
    expect(synth).not.toBeNull();
    expect(synth!.id).toBe('sched-1');
    expect(synth!.createdAt).toBe(sendAt);
    expect(synth!.tags).toEqual(['t1']);
    expect(synth!.color).toBe('blue');

    const roundTrip = cardToPayload(synth!);
    expect('id' in roundTrip).toBe(false);
    expect('vaultId' in roundTrip).toBe(false);
    expect(roundTrip.title).toBe('Release notes');
  });

  it('preserves TodoCard fields, applies author override, rejects tag/null in scheduledToCard, and extends future date ranges', () => {
    const sendAt = 1_800_000_000_000;
    const todo: TodoCard = {
      id: 't1',
      vaultId: 'v1',
      type: 'todo',
      title: 'Pay rent',
      content: { type: 'doc', content: [] },
      tags: ['bills'],
      status: 'open',
      due: '2026-12-20',
      dueTime: '09:00',
      waiting: true,
      completedAt: null,
      position: 5,
      editedAt: 1_700_000_000_200,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_500,
      deleted: false,
      seq: 10,
    };

    const payload = cardToScheduledPayload(todo, sendAt, { id: 'u2', name: 'Alice' });
    expect(payload.type).toBe('todo');
    if (payload.type === 'todo') {
      expect(payload.due).toBe('2026-12-20');
      expect(payload.dueTime).toBe('09:00');
      expect(payload.waiting).toBe(true);
      expect('position' in payload).toBe(false);
      expect('editedAt' in payload).toBe(false);
      expect(payload.author).toEqual({ id: 'u2', name: 'Alice' });
    }

    expect(scheduledToCard({ id: 's', vaultId: 'v', sendAt, updatedAt: sendAt }, null)).toBeNull();
    expect(
      scheduledToCard(
        { id: 's', vaultId: 'v', sendAt, updatedAt: sendAt },
        { type: 'tag', title: 'Work', content: { type: 'doc', content: [] }, tags: [], pinned: false, createdAt: 1 },
      ),
    ).toBeNull();

    expect(whenRangeForScheduled('this-month', '2026-02-15')).toEqual(['2026-02-01', '2026-02-28']);
    expect(whenRangeForScheduled('this-year', '2026-12-16')).toEqual(['2026-01-01', '2026-12-31']);

    expect(canRemindEveryone({ members: 2, role: 'editor' })).toBe(true);
    expect(canRemindEveryone({ members: 2, role: 'viewer' })).toBe(false);
    expect(canRemindEveryone({ members: 1, role: 'owner' })).toBe(false);
    expect(canRemindEveryone(undefined)).toBe(false);
  });
});
