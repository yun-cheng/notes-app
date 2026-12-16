import { describe, expect, it } from 'vitest';
import {
  buildReminderPresets,
  formatReminderBadge,
  formatReminderTime,
  parseLocalDateTime,
  scheduledPayloadPreview,
  toLocalDateInput,
  toLocalTimeInput,
} from './entryReminders';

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
});
