import { describe, expect, it } from 'vitest';
import { isAllowedGooglePhotosRedirectUrl, isAllowedGooglePhotosUrl, PHOTOS_PICKER_SCOPE } from './googlePhotos';
import { setup } from './testHarness';

function extractCookiePair(res: Response, name: string): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = new RegExp(`(?:^|,\\s*)(${name}=[^;]+)`).exec(header);
  return match ? match[1] : '';
}

describe('server Google Photos Picker integration', () => {
  it('enforces strict Photos CDN allowlists and blocks GCE *.bc.googleusercontent.com', () => {
    expect(isAllowedGooglePhotosUrl('https://lh3.googleusercontent.com/lr/abc')).toBe(true);
    expect(isAllowedGooglePhotosUrl('https://1.2.3.4.bc.googleusercontent.com/steal')).toBe(false);
    expect(isAllowedGooglePhotosUrl('https://lh3.googleusercontent.com:8443/lr/abc')).toBe(false);
    expect(isAllowedGooglePhotosUrl('https://user@lh3.googleusercontent.com/lr/abc')).toBe(false);
    expect(isAllowedGooglePhotosUrl('https://lh3.googleusercontent.com/lr/abc?evil=1')).toBe(false);
    expect(isAllowedGooglePhotosUrl('http://lh3.googleusercontent.com/lr/abc')).toBe(false);
    expect(isAllowedGooglePhotosUrl('https://evil.com/googleusercontent.com')).toBe(false);

    // Redirect hops allow googlevideo.com & video-downloads.googleusercontent.com, still blocking evil hosts.
    expect(
      isAllowedGooglePhotosRedirectUrl(
        'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1',
        'https://lh3.googleusercontent.com/lr/vid=dv',
      ),
    ).toBe(true);
    expect(
      isAllowedGooglePhotosRedirectUrl(
        'https://1.2.3.4.bc.googleusercontent.com/steal',
        'https://lh3.googleusercontent.com/lr/vid=dv',
      ),
    ).toBe(false);
  });

  it('enforces OAuth CSRF cookie binding, refreshes tokens, polls & downloads safely without leaking Bearer on redirects', async () => {
    let refreshFailInvalidGrant = false;
    let redirectSawAuthHeader = false;

    const t = setup({
      clientSecret: 'test-google-secret',
      googleFetch: async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          const bodyStr = String(init?.body ?? '');
          if (bodyStr.includes('grant_type=refresh_token')) {
            if (refreshFailInvalidGrant) {
              return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
            }
            return new Response(JSON.stringify({ access_token: 'gp-access-2', expires_in: 3600 }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              access_token: 'gp-access-1',
              refresh_token: 'gp-refresh-1',
              expires_in: 3600,
              scope: `openid email ${PHOTOS_PICKER_SCOPE}`,
            }),
            { status: 200 },
          );
        }
        if (url === 'https://photospicker.googleapis.com/v1/sessions' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({ id: 'sess_1234', pickerUri: 'https://photospicker.google.com/s/sess_1234', pollingConfig: { pollInterval: '2s' } }),
            { status: 200 },
          );
        }
        if (url === 'https://photospicker.googleapis.com/v1/sessions/sess_1234' && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ id: 'sess_1234', mediaItemsSet: true }), { status: 200 });
        }
        if (url.startsWith('https://photospicker.googleapis.com/v1/mediaItems?')) {
          return new Response(
            JSON.stringify({
              mediaItems: [
                {
                  id: 'item1',
                  type: 'PHOTO',
                  createTime: '2026-11-01T12:00:00Z',
                  mediaFile: {
                    baseUrl: 'https://lh3.googleusercontent.com/lr/photo1',
                    mimeType: 'image/jpeg',
                    filename: 'IMG_001.jpg',
                    mediaFileMetadata: { width: 1200, height: 900 },
                  },
                },
                {
                  id: 'vid1',
                  type: 'VIDEO',
                  mediaFile: {
                    baseUrl: 'https://lh3.googleusercontent.com/lr/vid1',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url === 'https://lh3.googleusercontent.com/lr/photo1=d') {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        if (url === 'https://lh3.googleusercontent.com/lr/vid1=dv') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1' },
          });
        }
        if (url === 'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1') {
          const headers = init?.headers as Record<string, string> | undefined;
          if (headers?.Authorization) redirectSawAuthHeader = true;
          return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), { status: 200, headers: { 'content-type': 'video/mp4' } });
        }
        if (url === 'https://photospicker.googleapis.com/v1/sessions/sess_1234' && init?.method === 'DELETE') {
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const connectRes = await t.call('/api/integrations/google-photos/connect', { method: 'POST' }, ann.cookie);
    expect(connectRes.status).toBe(200);
    const oauthCookie = extractCookiePair(connectRes, 'notes_oauth_google_photos');
    expect(oauthCookie).toBeTruthy();

    const connect = (await connectRes.json()) as { url: string };
    const authUrl = new URL(connect.url);
    expect(authUrl.searchParams.get('include_granted_scopes')).toBeNull();
    const state = authUrl.searchParams.get('state')!;

    // Callback WITHOUT the browser-binding cookie is rejected (blocks cross-account OAuth CSRF).
    const csrfCb = await t.call(`/api/integrations/google-photos/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(csrfCb.status).toBe(302);
    expect(csrfCb.headers.get('location')).toBe('/settings/data?gphotos=error');

    // Callback WITH the browser-binding cookie succeeds.
    const cb = await t.call(`/api/integrations/google-photos/callback?code=abc&state=${encodeURIComponent(state)}`, {}, oauthCookie);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/settings/data?gphotos=connected');

    // Replaying the same state fails.
    const replay = await t.call(`/api/integrations/google-photos/callback?code=abc&state=${encodeURIComponent(state)}`, {}, oauthCookie);
    expect(replay.headers.get('location')).toBe('/settings/data?gphotos=error');

    // Advance clock past access token expiry -> auto-refreshes transparently.
    t.advance(3600 * 1000);
    const sess = (await (await t.call('/api/integrations/google-photos/session', { method: 'POST' }, ann.cookie)).json()) as {
      id: string;
      pickerUri: string;
      pollingIntervalMs: number;
    };
    expect(sess).toEqual({ id: 'sess_1234', pickerUri: 'https://photospicker.google.com/s/sess_1234', pollingIntervalMs: 2000 });

    const polled = (await (await t.call('/api/integrations/google-photos/session/sess_1234', {}, ann.cookie)).json()) as {
      ready: boolean;
      items: { id: string; filename: string; mimeType: string; type: string }[];
      nextPageToken: string | null;
    };
    expect(polled.ready).toBe(true);
    expect(polled.items).toHaveLength(2);
    expect(polled.items[1]).toMatchObject({ id: 'vid1', mimeType: 'video/mp4', filename: 'vid1.mp4', type: 'VIDEO' });

    // Download blocks *.bc.googleusercontent.com, proxies photo, and follows googlevideo redirect WITHOUT leaking Bearer.
    expect(
      (
        await t.call(
          '/api/integrations/google-photos/download',
          { method: 'POST', body: JSON.stringify({ baseUrl: 'https://1.2.3.4.bc.googleusercontent.com/x', type: 'PHOTO' }) },
          ann.cookie,
        )
      ).status,
    ).toBe(400);

    const dlVid = await t.call(
      '/api/integrations/google-photos/download',
      { method: 'POST', body: JSON.stringify({ baseUrl: 'https://lh3.googleusercontent.com/lr/vid1', type: 'VIDEO' }) },
      ann.cookie,
    );
    expect(dlVid.status).toBe(200);
    expect(redirectSawAuthHeader).toBe(false);
    expect(new Uint8Array(await dlVid.arrayBuffer())).toEqual(new Uint8Array([0x00, 0x00, 0x00, 0x18]));

    // When refresh returns invalid_grant, row is cleared and endpoint returns 409 (not 401).
    t.advance(3600 * 1000);
    refreshFailInvalidGrant = true;
    expect((await t.call('/api/integrations/google-photos/session', { method: 'POST' }, ann.cookie)).status).toBe(409);
    expect(((await (await t.call('/api/integrations/google-photos/status', {}, ann.cookie)).json()) as { connected: boolean }).connected).toBe(false);
  });

  it('retries 401 with forced token refresh, returns 502 without disconnecting on transient 5xx, and revokes token on disconnect', async () => {
    let refreshMode: 'ok' | '500' = 'ok';
    let refreshCount = 0;
    let sessionCalls = 0;
    let revokedToken: string | null = null;

    const t = setup({
      clientSecret: 'test-google-secret',
      googleFetch: async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          const bodyStr = String(init?.body ?? '');
          if (bodyStr.includes('grant_type=refresh_token')) {
            refreshCount++;
            if (refreshMode === '500') return new Response('unavailable', { status: 503 });
            return new Response(JSON.stringify({ access_token: `gp-fresh-${refreshCount}`, expires_in: 3600 }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              access_token: 'gp-stale-token',
              refresh_token: 'gp-refresh-revoke-me',
              expires_in: 3600,
              scope: `openid email ${PHOTOS_PICKER_SCOPE}`,
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
          revokedToken = new URL(url).searchParams.get('token');
          return new Response('', { status: 200 });
        }
        if (url === 'https://photospicker.googleapis.com/v1/sessions' && init?.method === 'POST') {
          sessionCalls++;
          const auth = (init?.headers as Record<string, string>)?.Authorization;
          if (auth === 'Bearer gp-stale-token') return new Response('expired', { status: 401 });
          return new Response(
            JSON.stringify({ id: 'sess_retry', pickerUri: 'https://photospicker.google.com/s/sess_retry', pollingConfig: { pollInterval: '2s' } }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const connectRes = await t.call('/api/integrations/google-photos/connect', { method: 'POST' }, ann.cookie);
    const oauthCookie = extractCookiePair(connectRes, 'notes_oauth_google_photos');
    const { url } = (await connectRes.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    await t.call(`/api/integrations/google-photos/callback?code=abc&state=${encodeURIComponent(state)}`, {}, oauthCookie);

    // 401 on session creation triggers forced refresh + single retry.
    const sessRes = await t.call('/api/integrations/google-photos/session', { method: 'POST' }, ann.cookie);
    expect(sessRes.status).toBe(200);
    expect(sessionCalls).toBe(2);
    expect(refreshCount).toBe(1);

    // Transient 503 on token refresh returns 502 and preserves connected status.
    t.advance(3600 * 1000);
    refreshMode = '500';
    expect((await t.call('/api/integrations/google-photos/session', { method: 'POST' }, ann.cookie)).status).toBe(502);
    expect(((await (await t.call('/api/integrations/google-photos/status', {}, ann.cookie)).json()) as { connected: boolean }).connected).toBe(true);

    // Disconnect revokes refresh_token at Google.
    expect((await t.call('/api/integrations/google-photos', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    expect(revokedToken).toBe('gp-refresh-revoke-me');
  });
});
