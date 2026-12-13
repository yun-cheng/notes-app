import { describe, expect, it } from 'vitest';
import { CALENDAR_READONLY_SCOPE, normalizeGoogleCalendarEvent, normalizeIcsFeedUrl } from './googleCalendar';
import { setup } from './testHarness';

function extractCookiePair(res: Response, name: string): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = new RegExp(`(?:^|,\\s*)(${name}=[^;]+)`).exec(header);
  return match ? match[1] : '';
}

describe('server Google Calendar & ICS integration', () => {
  it('normalizes webcal/https feed URLs and blocks private/SSRF targets', () => {
    expect(normalizeIcsFeedUrl('webcal://calendar.example.com/team.ics')).toBe('https://calendar.example.com/team.ics');
    expect(normalizeIcsFeedUrl('https://calendar.google.com/calendar/ical/abc/basic.ics')).toBe(
      'https://calendar.google.com/calendar/ical/abc/basic.ics',
    );
    expect(normalizeIcsFeedUrl('http://calendar.example.com/team.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://127.0.0.1/secret.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
    expect(normalizeIcsFeedUrl('https://localhost/feed.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://10.0.0.5/internal.ics')).toBeNull();
  });

  it('normalizes Google Calendar all-day, timed, and cancelled events', () => {
    const allDay = normalizeGoogleCalendarEvent({
      id: 'ev-1',
      iCalUID: 'uid-1@google.com',
      summary: 'Offsite',
      start: { date: '2026-06-10' },
      end: { date: '2026-06-13' },
      location: 'Tokyo',
      htmlLink: 'https://calendar.google.com/event?eid=1',
    });
    expect(allDay).toMatchObject({
      id: 'ev-1',
      uid: 'uid-1@google.com',
      summary: 'Offsite',
      startDate: '2026-06-10',
      endDate: '2026-06-12',
      allDay: true,
      startTime: null,
      location: 'Tokyo',
      cancelled: false,
    });

    const timed = normalizeGoogleCalendarEvent({
      id: 'ev-2',
      summary: 'Standup',
      start: { dateTime: '2026-06-10T09:30:00-07:00' },
      end: { dateTime: '2026-06-10T10:00:00-07:00' },
      description: 'Daily sync',
    });
    expect(timed).toMatchObject({
      startDate: '2026-06-10',
      startTime: '09:30',
      endDate: '2026-06-10',
      endTime: '10:00',
      allDay: false,
      description: 'Daily sync',
    });

    const cancelled = normalizeGoogleCalendarEvent({ id: 'ev-3', status: 'cancelled' });
    expect(cancelled?.cancelled).toBe(true);
  });

  it('runs OAuth flow, lists calendars, pulls events, proxies safe .ics feeds, and supports coordinator routes', async () => {
    const sampleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:holiday-1@example.com',
      'DTSTART;VALUE=DATE:20261225',
      'DTEND;VALUE=DATE:20261226',
      'SUMMARY:Christmas Day',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const t = setup({
      clientSecret: 'test-google-secret',
      googleFetch: async (input) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          const fakePayload = Buffer.from(JSON.stringify({ email: 'ann@example.com' })).toString('base64url');
          return new Response(
            JSON.stringify({
              access_token: 'gcal-access-1',
              refresh_token: 'gcal-refresh-1',
              expires_in: 3600,
              scope: `${CALENDAR_READONLY_SCOPE} openid email`,
              id_token: `hdr.${fakePayload}.sig`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/calendar/v3/users/me/calendarList')) {
          return new Response(
            JSON.stringify({
              items: [
                { id: 'work@group.calendar.google.com', summary: 'Work', primary: false },
                { id: 'ann@example.com', summary: 'Ann Personal', primary: true },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/calendar/v3/calendars/')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'ev-100',
                  iCalUID: 'ev-100@google.com',
                  summary: 'Product Review',
                  start: { dateTime: '2026-12-15T14:00:00Z' },
                  end: { dateTime: '2026-12-15T15:00:00Z' },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url === 'https://calendar.example.com/public.ics') {
          return new Response(sampleIcs, { status: 200, headers: { 'content-type': 'text/calendar' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const st0 = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as {
      connected: boolean;
      configured: boolean;
    };
    expect(st0).toMatchObject({ connected: false, configured: true });

    // Browser OAuth flow with CSRF binding cookie
    const startRes = await t.call('/api/integrations/google-calendar/connect', { method: 'POST' }, ann.cookie);
    expect(startRes.status).toBe(200);
    const { url } = (await startRes.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    const bindCookie = extractCookiePair(startRes, 'notes_oauth_google_calendar');
    expect(bindCookie).toContain('notes_oauth_google_calendar=');

    // Callback without cookie must fail for browser-initiated state
    const badCb = await t.call(`/api/integrations/google-calendar/callback?code=ok&state=${state}`);
    expect(badCb.headers.get('location')).toBe('/settings/data?gcal=error');

    // Re-initiate and finish with matching cookie
    const startRes2 = await t.call('/api/integrations/google-calendar/connect', { method: 'POST' }, ann.cookie);
    const { url: url2 } = (await startRes2.json()) as { url: string };
    const state2 = new URL(url2).searchParams.get('state')!;
    const bindCookie2 = extractCookiePair(startRes2, 'notes_oauth_google_calendar');
    const goodCb = await t.call(`/api/integrations/google-calendar/callback?code=ok&state=${state2}`, {}, bindCookie2);
    expect(goodCb.headers.get('location')).toBe('/settings/data?gcal=connected');

    const st1 = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as {
      connected: boolean;
      email: string | null;
    };
    expect(st1).toMatchObject({ connected: true, email: 'ann@example.com' });

    // List calendars (primary sorted first)
    const calRes = (await (await t.call('/api/integrations/google-calendar/calendars', {}, ann.cookie)).json()) as {
      calendars: { id: string; summary: string; primary: boolean }[];
    };
    expect(calRes.calendars.map((c) => c.summary)).toEqual(['Ann Personal', 'Work']);

    // Pull events
    const pullRes = (await (
      await t.call(
        '/api/integrations/google-calendar/pull',
        { method: 'POST', body: JSON.stringify({ calendarId: 'ann@example.com' }) },
        ann.cookie,
      )
    ).json()) as { events: { summary: string; startDate: string; startTime: string }[] };
    expect(pullRes.events).toHaveLength(1);
    expect(pullRes.events[0]).toMatchObject({ summary: 'Product Review', startDate: '2026-12-15', startTime: '14:00' });

    // ICS proxy: valid feed succeeds, private IP rejected
    const icsBad = await t.call(
      '/api/integrations/ics/fetch',
      { method: 'POST', body: JSON.stringify({ url: 'https://127.0.0.1/a.ics' }) },
      ann.cookie,
    );
    expect(icsBad.status).toBe(400);

    const icsOk = await t.call(
      '/api/integrations/ics/fetch',
      { method: 'POST', body: JSON.stringify({ url: 'webcal://calendar.example.com/public.ics' }) },
      ann.cookie,
    );
    expect(icsOk.status).toBe(200);
    const icsData = (await icsOk.json()) as { ics: string };
    expect(icsData.ics).toContain('Christmas Day');

    // Coordinator lease & links accept both google_calendar and ics
    const lease = await t.call(
      '/api/integrations/google_calendar/lease',
      { method: 'POST', body: JSON.stringify({ deviceId: 'mac-dev-1', platform: 'mac_desktop' }) },
      ann.cookie,
    );
    expect(lease.status).toBe(200);
    const icsLease = await t.call(
      '/api/integrations/ics/lease',
      { method: 'POST', body: JSON.stringify({ deviceId: 'web-dev-1', platform: 'web_desktop' }) },
      ann.cookie,
    );
    expect(icsLease.status).toBe(200);

    // Disconnect
    const delRes = await t.call('/api/integrations/google-calendar', { method: 'DELETE' }, ann.cookie);
    expect(delRes.status).toBe(200);
  });
});
