import { describe, expect, it } from 'vitest';
import { CALENDAR_READONLY_SCOPE, normalizeGoogleCalendarEvent, normalizeIcsFeedUrl } from './googleCalendar';
import { setup } from './testHarness';

function extractCookiePair(res: Response, name: string): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = new RegExp(`(?:^|,\\s*)(${name}=[^;]+)`).exec(header);
  return match ? match[1] : '';
}

describe('server Google Calendar & ICS integration', () => {
  it('normalizes webcal/webcals/https feed URLs and blocks private/SSRF targets', () => {
    expect(normalizeIcsFeedUrl('webcal://calendar.example.com/team.ics')).toBe('https://calendar.example.com/team.ics');
    expect(normalizeIcsFeedUrl('webcals://calendar.example.com/team.ics')).toBe('https://calendar.example.com/team.ics');
    expect(normalizeIcsFeedUrl('https://calendar.google.com/calendar/ical/abc/basic.ics')).toBe(
      'https://calendar.google.com/calendar/ical/abc/basic.ics',
    );
    expect(normalizeIcsFeedUrl('http://calendar.example.com/team.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://127.0.0.1/secret.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
    expect(normalizeIcsFeedUrl('https://localhost/feed.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://localhost./feed.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://router.lan/feed.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://nas.home/feed.ics')).toBeNull();
    expect(normalizeIcsFeedUrl('https://10.0.0.5/internal.ics')).toBeNull();
    expect(normalizeIcsFeedUrl(`https://calendar.example.com/${'a'.repeat(2100)}.ics`)).toBeNull();
  });

  it('normalizes Google Calendar all-day, timed, recurring instances, midnight-end, and cancelled events', () => {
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
      uid: 'ev-1',
      summary: 'Offsite',
      startDate: '2026-06-10',
      endDate: '2026-06-12',
      allDay: true,
      startTime: null,
      location: 'Tokyo',
      cancelled: false,
    });

    // Expanded recurring instances share iCalUID but must produce distinct uids from raw.id
    const occ1 = normalizeGoogleCalendarEvent({
      id: 'series_20260610T090000Z',
      iCalUID: 'series@google.com',
      summary: 'Weekly Sync',
      start: { dateTime: '2026-06-10T09:00:00Z' },
      end: { dateTime: '2026-06-10T09:30:00Z' },
    });
    const occ2 = normalizeGoogleCalendarEvent({
      id: 'series_20260617T090000Z',
      iCalUID: 'series@google.com',
      summary: 'Weekly Sync',
      start: { dateTime: '2026-06-17T09:00:00Z' },
      end: { dateTime: '2026-06-17T09:30:00Z' },
    });
    expect(occ1?.uid).toBe('series_20260610T090000Z');
    expect(occ2?.uid).toBe('series_20260617T090000Z');

    // Timed event ending at midnight on the next day stays on startDate
    const midnightEnd = normalizeGoogleCalendarEvent({
      id: 'ev-mid',
      summary: 'Late Shift',
      start: { dateTime: '2026-06-10T22:00:00-07:00' },
      end: { dateTime: '2026-06-11T00:00:00-07:00' },
    });
    expect(midnightEnd).toMatchObject({
      startDate: '2026-06-10',
      startTime: '22:00',
      endDate: '2026-06-10',
      endTime: '00:00',
      allDay: false,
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
    expect(cancelled).toMatchObject({ id: 'ev-3', uid: 'ev-3', cancelled: true });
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

    let revokedToken: string | null = null;
    let lastPullUrl = '';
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
        if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
          revokedToken = new URL(url).searchParams.get('token');
          return new Response('', { status: 200 });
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
          lastPullUrl = url;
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
        if (url === 'https://calendar.example.com/redirect-private.ics') {
          return new Response('', { status: 302, headers: { location: 'https://127.0.0.1/secret.ics' } });
        }
        if (url === 'https://calendar.example.com/not-a-cal.ics') {
          return new Response('<html>not a calendar</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        if (url === 'https://calendar.example.com/too-large.ics') {
          return new Response('x', { status: 200, headers: { 'content-length': String(6 * 1024 * 1024) } });
        }
        if (url === 'https://calendar.example.com/timeout.ics') {
          throw new Error('aborted');
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const st0 = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as {
      connected: boolean;
      configured: boolean;
      hasLinks: boolean;
    };
    expect(st0).toMatchObject({ connected: false, configured: true, hasLinks: false });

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

    // Native Bearer OAuth flow returns a one-time /launch ticket that binds the external browser via HttpOnly cookie
    const annBearer = ann.cookie.replace(/^session=/, '');
    const nativeStart = await t.call('/api/integrations/google-calendar/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${annBearer}` },
    });
    expect(nativeStart.status).toBe(200);
    const { url: nativeLaunchUrl } = (await nativeStart.json()) as { url: string };
    const launchParsed = new URL(nativeLaunchUrl);
    expect(launchParsed.pathname).toBe('/api/integrations/google-calendar/launch');
    const launchRes = await t.call(`${launchParsed.pathname}${launchParsed.search}`);
    expect(launchRes.status).toBe(302);
    const nativeAuthUrl = launchRes.headers.get('location')!;
    const nativeState = new URL(nativeAuthUrl).searchParams.get('state')!;
    const nativeBindCookie = extractCookiePair(launchRes, 'notes_oauth_google_calendar');
    expect(nativeBindCookie).toContain('notes_oauth_google_calendar=');
    // Launch ticket is single-use
    const replayLaunch = await t.call(`${launchParsed.pathname}${launchParsed.search}`);
    expect(replayLaunch.headers.get('location')).toBe('/settings/data?gcal=error');
    // Callback without the launch-bound cookie -> rejected
    const nativeNoCookie = await t.call(`/api/integrations/google-calendar/callback?code=ok&state=${nativeState}`);
    expect(nativeNoCookie.headers.get('location')).toBe('/settings/data?gcal=error');
    // Different user's session cookie without launch binding cookie -> rejected
    const nativeWrongUser = await t.call(
      `/api/integrations/google-calendar/callback?code=ok&state=${nativeState}`,
      {},
      ben.cookie,
    );
    expect(nativeWrongUser.headers.get('location')).toBe('/settings/data?gcal=error');
    // Same external browser with launch binding cookie (even with NO Notes web session cookie!) -> accepted
    const nativeSameUser = await t.call(
      `/api/integrations/google-calendar/callback?code=ok&state=${nativeState}`,
      {},
      nativeBindCookie,
    );
    expect(nativeSameUser.headers.get('location')).toBe('/settings/data?gcal=connected');

    // Re-initiate browser flow and finish with matching cookie
    const startRes2 = await t.call('/api/integrations/google-calendar/connect', { method: 'POST' }, ann.cookie);
    const { url: url2 } = (await startRes2.json()) as { url: string };
    const state2 = new URL(url2).searchParams.get('state')!;
    const bindCookie2 = extractCookiePair(startRes2, 'notes_oauth_google_calendar');
    const goodCb = await t.call(`/api/integrations/google-calendar/callback?code=ok&state=${state2}`, {}, bindCookie2);
    expect(goodCb.headers.get('location')).toBe('/settings/data?gcal=connected');

    const st1 = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as {
      connected: boolean;
      email: string | null;
      hasLinks: boolean;
    };
    expect(st1).toMatchObject({ connected: true, email: 'ann@example.com', hasLinks: false });

    // List calendars (primary sorted first)
    const calRes = (await (await t.call('/api/integrations/google-calendar/calendars', {}, ann.cookie)).json()) as {
      calendars: { id: string; summary: string; primary: boolean }[];
    };
    expect(calRes.calendars.map((c) => c.summary)).toEqual(['Ann Personal', 'Work']);

    // Pull events with valid IANA timeZone forwarded to Google Calendar API
    const pullRes = (await (
      await t.call(
        '/api/integrations/google-calendar/pull',
        { method: 'POST', body: JSON.stringify({ calendarId: 'ann@example.com', timeZone: 'America/Los_Angeles' }) },
        ann.cookie,
      )
    ).json()) as { events: { uid: string; summary: string; startDate: string; startTime: string }[] };
    expect(lastPullUrl).toContain('timeZone=America%2FLos_Angeles');
    expect(pullRes.events).toHaveLength(1);
    expect(pullRes.events[0]).toMatchObject({ uid: 'ev-100', summary: 'Product Review', startDate: '2026-12-15', startTime: '14:00' });

    // ICS proxy: private IP, redirect to private IP, non-VCALENDAR, >5MB, timeout, and valid webcal feed
    expect(
      (await t.call('/api/integrations/ics/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://127.0.0.1/a.ics' }) }, ann.cookie)).status,
    ).toBe(400);
    expect(
      (await t.call('/api/integrations/ics/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://calendar.example.com/redirect-private.ics' }) }, ann.cookie)).status,
    ).toBe(400);
    expect(
      (await t.call('/api/integrations/ics/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://calendar.example.com/not-a-cal.ics' }) }, ann.cookie)).status,
    ).toBe(400);
    expect(
      (await t.call('/api/integrations/ics/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://calendar.example.com/too-large.ics' }) }, ann.cookie)).status,
    ).toBe(413);
    expect(
      (await t.call('/api/integrations/ics/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://calendar.example.com/timeout.ics' }) }, ann.cookie)).status,
    ).toBe(502);

    const icsOk = await t.call(
      '/api/integrations/ics/fetch',
      { method: 'POST', body: JSON.stringify({ url: 'webcal://calendar.example.com/public.ics' }) },
      ann.cookie,
    );
    expect(icsOk.status).toBe(200);
    const icsData = (await icsOk.json()) as { ics: string };
    expect(icsData.ics).toContain('Christmas Day');

    // Coordinator lease & links accept both google_calendar and ics, reject oversized meta, and flip status.hasLinks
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

    const bigMeta = await t.call(
      '/api/integrations/ics/links/ics:abc',
      {
        method: 'PUT',
        body: JSON.stringify({ sourceType: 'feed', title: 'Big', vaultId: ann.vault, lastSyncedAt: 1, meta: { blob: 'x'.repeat(2500) } }),
      },
      ann.cookie,
    );
    expect(bigMeta.status).toBe(400);

    const linkPut = await t.call(
      '/api/integrations/ics/links/ics:abc',
      {
        method: 'PUT',
        body: JSON.stringify({ sourceType: 'feed', title: 'Holidays', vaultId: ann.vault, lastSyncedAt: 1, meta: { sourceKey: 'https://calendar.example.com/public.ics' } }),
      },
      ann.cookie,
    );
    expect(linkPut.status).toBe(200);
    const st2 = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as { hasLinks: boolean };
    expect(st2.hasLinks).toBe(true);

    // Disconnect revokes refresh token at Google
    const delRes = await t.call('/api/integrations/google-calendar', { method: 'DELETE' }, ann.cookie);
    expect(delRes.status).toBe(200);
    expect(revokedToken).toBe('gcal-refresh-1');
  });

  it('retries 401 with forced token refresh, preserves connection on transient 5xx refresh, and handles stale web cookie in native callback', async () => {
    let refreshMode: 'ok' | '500' = 'ok';
    let refreshCount = 0;
    let listCalls = 0;

    const t = setup({
      clientSecret: 'test-google-secret',
      googleFetch: async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          const body = String(init?.body ?? '');
          if (body.includes('grant_type=refresh_token')) {
            refreshCount++;
            if (refreshMode === '500') return new Response('upstream error', { status: 500 });
            return new Response(JSON.stringify({ access_token: `gcal-refreshed-${refreshCount}`, expires_in: 3600 }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              access_token: 'gcal-stale-initial',
              refresh_token: 'gcal-refresh-keep',
              expires_in: 3600,
              scope: `${CALENDAR_READONLY_SCOPE} openid email`,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/calendar/v3/users/me/calendarList')) {
          listCalls++;
          const auth = (init?.headers as Record<string, string>)?.Authorization;
          if (auth === 'Bearer gcal-stale-initial') return new Response('unauthorized', { status: 401 });
          return new Response(JSON.stringify({ items: [{ id: 'primary', summary: 'Primary', primary: true }] }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const annBearer = ann.cookie.replace(/^session=/, '');
    const nativeStart = await t.call('/api/integrations/google-calendar/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${annBearer}` },
    });
    const { url: nativeLaunchUrl } = (await nativeStart.json()) as { url: string };
    const launchParsed = new URL(nativeLaunchUrl);
    // Launch overwrites any stale web binding cookie with a fresh one bound to this browser.
    const launchRes = await t.call(
      `${launchParsed.pathname}${launchParsed.search}`,
      {},
      `${ann.cookie}; notes_oauth_google_calendar=stale-hash`,
    );
    const nativeState = new URL(launchRes.headers.get('location')!).searchParams.get('state')!;
    const freshBindCookie = extractCookiePair(launchRes, 'notes_oauth_google_calendar');
    const cbRes = await t.call(
      `/api/integrations/google-calendar/callback?code=ok&state=${nativeState}`,
      {},
      `${ann.cookie}; ${freshBindCookie}`,
    );
    expect(cbRes.headers.get('location')).toBe('/settings/data?gcal=connected');

    // First calendarList gets 401 -> forces token refresh and retries seamlessly.
    const listRes = await t.call('/api/integrations/google-calendar/calendars', {}, ann.cookie);
    expect(listRes.status).toBe(200);
    expect(listCalls).toBe(2);
    expect(refreshCount).toBe(1);

    // Transient 5xx during token refresh returns 502 (NOT 409) and leaves connection intact.
    t.advance(3600 * 1000);
    refreshMode = '500';
    const transientRes = await t.call('/api/integrations/google-calendar/calendars', {}, ann.cookie);
    expect(transientRes.status).toBe(502);
    const st = (await (await t.call('/api/integrations/google-calendar/status', {}, ann.cookie)).json()) as { connected: boolean };
    expect(st.connected).toBe(true);
  });

  it('forwards pageToken and reports nextPageToken/truncated on Google Calendar pull', async () => {
    const seenTokens: (string | null)[] = [];
    const t = setup({
      clientSecret: 'secret',
      googleFetch: async (url) => {
        const u = new URL(String(url));
        if (u.pathname.includes('/events')) {
          const pt = u.searchParams.get('pageToken');
          seenTokens.push(pt);
          const idx = pt ? Number(pt.replace('p', '')) : 1;
          return new Response(
            JSON.stringify({
              items: [{ id: `ev-${idx}`, summary: `Event ${idx}`, start: { date: '2026-12-20' }, end: { date: '2026-12-21' } }],
              nextPageToken: idx < 12 ? `p${idx + 1}` : undefined,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    const ann = await t.signIn('ann');
    await t.db
      .prepare(
        `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, connected_at)
         VALUES (?, 'google_calendar', 'tok-1', 'ref-1', ?, 'ann@example.com', 1000)`,
      )
      .bind(ann.user.id, 9_999_999_999)
      .run();

    // First pull hits MAX_PULL_PAGES (10) and signals truncated + nextPageToken.
    const page1 = (await (
      await t.call('/api/integrations/google-calendar/pull', { method: 'POST', body: JSON.stringify({ calendarId: 'primary' }) }, ann.cookie)
    ).json()) as { events: { uid: string }[]; nextPageToken: string | null; truncated: boolean };
    expect(page1.events).toHaveLength(10);
    expect(page1.truncated).toBe(true);
    expect(page1.nextPageToken).toBe('p11');

    // Second pull resumes cleanly from pageToken='p11' until exhausted.
    const page2 = (await (
      await t.call(
        '/api/integrations/google-calendar/pull',
        { method: 'POST', body: JSON.stringify({ calendarId: 'primary', pageToken: page1.nextPageToken }) },
        ann.cookie,
      )
    ).json()) as { events: { uid: string }[]; nextPageToken: string | null; truncated: boolean };
    expect(page2.events.map((e) => e.uid)).toEqual(['ev-11', 'ev-12']);
    expect(page2.truncated).toBe(false);
    expect(page2.nextPageToken).toBeNull();
    expect(seenTokens[10]).toBe('p11');
  });
});
