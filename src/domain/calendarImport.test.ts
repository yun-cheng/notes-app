import { describe, expect, it } from 'vitest';
import {
  calendarEventCardId,
  calendarEventToDoc,
  calendarSourceId,
  parseIcsCalendar,
  reconcileCalendarLinks,
} from './calendarImport';
import { plainText } from './content';

describe('calendarImport (RFC 5545 .ics + deterministic IDs + link reconciliation)', () => {
  it('parses folded lines, all-day multi-day events, timed events, cancelled events, and unescaping', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Team\\, Engineering',
      'BEGIN:VEVENT',
      'UID:evt-1@example.com',
      'DTSTART;VALUE=DATE:20260701',
      'DTEND;VALUE=DATE:20260704',
      'SUMMARY:Summer Offsite',
      'LOCATION:Kyoto\\, Japan',
      'DESCRIPTION:Line one\\nLine two ',
      ' continued here',
      'URL:https://example.com/offsite',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:evt-2@example.com',
      'DTSTART;TZID=America/Los_Angeles:20260705T093000',
      'DTEND;TZID=America/Los_Angeles:20260705T101500',
      'SUMMARY:Design Review',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:evt-3@example.com',
      'STATUS:CANCELLED',
      'DTSTART:20260706T120000',
      'SUMMARY:Cancelled Meeting',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsCalendar(ics, 'Calendar', { timeZone: 'America/Los_Angeles' });
    expect(parsed.name).toBe('Team, Engineering');
    expect(parsed.events).toHaveLength(3);
    expect(parsed.events[0]).toMatchObject({
      uid: 'evt-1@example.com',
      summary: 'Summer Offsite',
      startDate: '2026-07-01',
      endDate: '2026-07-03',
      allDay: true,
      startTime: null,
      location: 'Kyoto, Japan',
      htmlLink: 'https://example.com/offsite',
      cancelled: false,
    });
    expect(parsed.events[0].description).toContain('Line one\nLine two continued here');

    expect(parsed.events[1]).toMatchObject({
      uid: 'evt-2@example.com',
      startDate: '2026-07-05',
      startTime: '09:30',
      endDate: '2026-07-05',
      endTime: '10:15',
      allDay: false,
    });

    expect(parsed.events[2].cancelled).toBe(true);

    const doc = calendarEventToDoc(parsed.events[0]);
    const text = plainText(doc);
    expect(text).toContain('Kyoto, Japan');
    expect(text).toContain('Line one');
    expect(text).toContain('https://example.com/offsite');
  });

  it('produces stable cross-platform deterministic IDs and reconciles links across devices', async () => {
    const sid1 = await calendarSourceId('gcal', 'ann@example.com');
    const sid2 = await calendarSourceId('gcal', 'ann@example.com');
    expect(sid1).toBe(sid2);
    expect(sid1).toMatch(/^gcal:[0-9a-f]{20}$/);

    const cid1 = await calendarEventCardId('v1', sid1, 'evt-1@example.com');
    const cid2 = await calendarEventCardId('v1', sid1, 'evt-1@example.com');
    const cid3 = await calendarEventCardId('v1', sid1, 'evt-2@example.com');
    expect(cid1).toBe(cid2);
    expect(cid1).not.toBe(cid3);
    expect(cid1).toMatch(/^cal-[0-9a-f]{24}$/);

    const res = reconcileCalendarLinks(
      [
        { id: 'gcal:local', provider: 'google_calendar', sourceKey: 'local@g', title: 'Local', vaultId: 'v1', lastSyncedAt: 100, updatedAt: 100 },
        { id: 'gcal:del', provider: 'google_calendar', sourceKey: 'del@g', title: 'Old', vaultId: 'v1', lastSyncedAt: 100, updatedAt: 100 },
        { id: 'gcal:relink', provider: 'google_calendar', sourceKey: 'relink@g', title: 'Relinked', vaultId: 'v1', lastSyncedAt: 350, updatedAt: 350 },
      ],
      [
        { provider: 'google_calendar', sourceId: 'gcal:del', sourceType: 'calendar', title: 'Old', vaultId: 'v1', lastSyncedAt: 100, meta: { sourceKey: 'del@g' }, deleted: true, updatedAt: 200 },
        { provider: 'google_calendar', sourceId: 'gcal:relink', sourceType: 'calendar', title: 'Relinked', vaultId: 'v1', lastSyncedAt: 100, meta: { sourceKey: 'relink@g' }, deleted: true, updatedAt: 200 },
        { provider: 'ics', sourceId: 'ics:remote', sourceType: 'feed', title: 'Holidays', vaultId: 'v2', lastSyncedAt: 300, meta: { sourceKey: 'https://cal.example/h.ics' }, deleted: false, updatedAt: 300 },
      ],
    );
    expect(res.changed).toBe(true);
    expect(res.next.map((l) => l.id)).toEqual(['gcal:relink', 'ics:remote', 'gcal:local']);
    expect(res.pushToServer.map((l) => l.id)).toEqual(['gcal:relink', 'gcal:local']);
  });

  it('ignores nested VALARM properties, respects VALUE=DATE-TIME, quoted colons, \\\\n, midnight ends, invalid dates, and HTML descriptions', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:alarm-1@example.com',
      'DTSTART;VALUE=DATE-TIME;TZID="UTC+08:00":20260801T220000',
      'DTEND;VALUE=DATE-TIME;TZID="UTC+08:00":20260802T000000',
      'SUMMARY:Real Event',
      'DESCRIPTION:Path C:\\\\new\\\\dir<br/>Second &amp; third</p>Fourth',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Reminder Alarm Title',
      'DESCRIPTION:This is an event reminder',
      'TRIGGER:-PT15M',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:bad-date@example.com',
      'DTSTART;VALUE=DATE:20261345',
      'SUMMARY:Broken Date',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsCalendar(ics, 'Calendar', { timeZone: 'Asia/Taipei' });
    expect(parsed.events).toHaveLength(1);
    const ev = parsed.events[0];
    expect(ev).toMatchObject({
      uid: 'alarm-1@example.com',
      summary: 'Real Event',
      startDate: '2026-08-01',
      startTime: '22:00',
      endDate: '2026-08-01',
      endTime: '00:00',
      allDay: false,
    });
    expect(ev.description).toBe('Path C:\\new\\dir<br/>Second &amp; third</p>Fourth');

    const text = plainText(calendarEventToDoc(ev));
    expect(text).toContain('Path C:\\new\\dir');
    expect(text).toContain('Second & third');
    expect(text).toContain('Fourth');
  });

  it('converts IANA and fixed-offset TZIDs into target local timezone without shifting wrong hours or days', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ny-to-la@example.com',
      'DTSTART;TZID=America/New_York:20260705T093000',
      'DTEND;TZID=America/New_York:20260705T103000',
      'SUMMARY:Cross-coast sync',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:la-to-tokyo@example.com',
      'DTSTART;TZID=America/Los_Angeles:20260705T220000',
      'DTEND;TZID=America/Los_Angeles:20260705T230000',
      'SUMMARY:Late LA call',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:mixed-tzid-utc@example.com',
      'DTSTART;TZID=America/New_York:20260705T090000',
      'DTEND:20260705T140000Z',
      'SUMMARY:Mixed TZID and Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const inLa = parseIcsCalendar(ics, 'Calendar', { timeZone: 'America/Los_Angeles' });
    expect(inLa.events[0]).toMatchObject({ startDate: '2026-07-05', startTime: '06:30', endDate: '2026-07-05', endTime: '07:30' });
    expect(inLa.events[2]).toMatchObject({ startDate: '2026-07-05', startTime: '06:00', endDate: '2026-07-05', endTime: '07:00' });

    const inTokyo = parseIcsCalendar(ics, 'Calendar', { timeZone: 'Asia/Tokyo' });
    expect(inTokyo.events[1]).toMatchObject({ startDate: '2026-07-06', startTime: '14:00', endDate: '2026-07-06', endTime: '15:00' });
  });

  it('handles unclosed VALARM, quoted VALUE=DATE, DURATION, reversed end dates, orphan cancelled events, and non-double-unescaping', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:unclosed-alarm@example.com',
      'DTSTART;X-NOTE="foo;VALUE=DATE;bar";TZID="UTC+00:00":20260710T100000',
      'DURATION:PT1H30M',
      'SUMMARY:With Unclosed Alarm',
      'DESCRIPTION:Literal &amp;lt;script&amp;gt; tag',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:after-unclosed@example.com',
      'DTSTART;VALUE="DATE":20260712',
      'DTEND;VALUE="DATE":20260710',
      'SUMMARY:Recovered Event',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'STATUS:CANCELLED',
      'SUMMARY:Orphan Cancelled',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsCalendar(ics, 'Calendar', { timeZone: 'UTC' });
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({
      uid: 'unclosed-alarm@example.com',
      startDate: '2026-07-10',
      startTime: '10:00',
      endDate: '2026-07-10',
      endTime: '11:30',
      allDay: false,
    });
    expect(plainText(calendarEventToDoc(parsed.events[0]))).toContain('Literal &lt;script&gt; tag');
    expect(parsed.events[1]).toMatchObject({
      uid: 'after-unclosed@example.com',
      startDate: '2026-07-12',
      endDate: '2026-07-12',
      allDay: true,
    });
  });
});
