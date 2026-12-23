import { describe, expect, it } from 'vitest';
import { fireAt, localInstant } from './reminders';

describe('reminders DST and timezone handling', () => {
  it('advances nonexistent spring-forward wall-clock times forward in negative-UTC timezones', () => {
    // America/Los_Angeles springs forward 2026-03-08 02:00 PST (-8) -> 03:00 PDT (-7).
    // 02:30 does not exist: must advance forward to 03:30 PDT (10:30Z), never backwards to 01:30 PST (09:30Z).
    expect(new Date(localInstant('2026-03-08', '02:30', 'America/Los_Angeles')).toISOString()).toBe('2026-03-08T10:30:00.000Z');
    // America/Havana springs forward at midnight 2026-03-08 00:00 (-5) -> 01:00 (-4).
    // 00:30 must advance to 01:30 CDT (05:30Z), never backwards to 2026-03-07 23:30 CST (04:30Z).
    expect(new Date(localInstant('2026-03-08', '00:30', 'America/Havana')).toISOString()).toBe('2026-03-08T05:30:00.000Z');
    // Positive-UTC spring-forward stays forward consistently (Europe/Berlin 2026-03-29 02:30 -> 03:30 CEST = 01:30Z).
    expect(new Date(localInstant('2026-03-29', '02:30', 'Europe/Berlin')).toISOString()).toBe('2026-03-29T01:30:00.000Z');
  });

  it('preserves exact times across normal and fall-back transitions', () => {
    expect(new Date(localInstant('2026-03-08', '01:30', 'America/Los_Angeles')).toISOString()).toBe('2026-03-08T09:30:00.000Z');
    expect(new Date(localInstant('2026-03-08', '03:30', 'America/Los_Angeles')).toISOString()).toBe('2026-03-08T10:30:00.000Z');
    expect(fireAt({ title: 'Standup', due: '2026-03-08', due_time: '02:30' }, { time_zone: 'America/Los_Angeles', remind_at: '09:00', lead_minutes: 15 })).toBe(
      Date.parse('2026-03-08T10:15:00.000Z'),
    );
  });
});
