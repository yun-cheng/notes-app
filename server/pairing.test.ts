import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../src/sync/protocol';
import { setup } from './testHarness';

describe('signing in the app through a browser', () => {
  it('gives the app a session once the browser approves the same code', async () => {
    const { call, signIn, advance } = setup();
    const ann = await signIn('ann');
    const start = (await (await call('/api/auth/pair/start', { method: 'POST', body: '{}' })).json()) as { pair: string; code: string };
    expect(start.code).toMatch(/^[A-Z2-9]{4}$/);
    const claim = () => call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair: start.pair }) });
    expect((await claim()).status).toBe(202);

    expect(await (await call(`/api/auth/pair/code?pair=${start.pair}`, {}, ann.cookie)).json()).toEqual({ code: start.code });
    expect((await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair: start.pair }) }, ann.cookie)).status).toBe(200);

    const done = await claim();
    expect(done.status).toBe(200);
    expect(((await done.json()) as SessionInfo).user.name).toBe('ann');
    const cookie = done.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/api/me', {}, cookie)).status).toBe(200);
    expect((await claim()).status).toBe(404);
    advance(1);
  });
  it('gives a native app a bearer token instead of a cookie, which signs out on its own', async () => {
    const { call, signIn } = setup();
    const ann = await signIn('ann');
    const { pair } = (await (await call('/api/auth/pair/start', { method: 'POST', body: '{}' })).json()) as { pair: string };
    await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }) }, ann.cookie);

    const done = await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair, token: true }) });
    expect(done.headers.get('set-cookie')).toBeNull();
    const { token, user } = (await done.json()) as SessionInfo & { token: string };
    expect(user.name).toBe('ann');
    const bearer = { headers: { authorization: `Bearer ${token}` } };
    expect((await call('/api/me', bearer)).status).toBe(200);
    expect((await call('/api/me', { headers: { authorization: 'Bearer nope' } })).status).toBe(401);

    expect((await call('/api/auth/logout', { method: 'POST', body: '{}', ...bearer })).status).toBe(200);
    expect((await call('/api/me', bearer)).status).toBe(401);
    expect((await call('/api/me', {}, ann.cookie)).status).toBe(200);
  });
  it('needs a signed-in browser to approve, and expires', async () => {
    const { call, signIn, advance } = setup();
    const ann = await signIn('ann');
    const { pair } = (await (await call('/api/auth/pair/start', { method: 'POST', body: '{}' })).json()) as { pair: string };
    expect((await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }) })).status).toBe(401);
    advance(11 * 60_000);
    expect((await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }) }, ann.cookie)).status).toBe(404);
    expect((await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }) })).status).toBe(404);
  });

  it('blocks login CSRF via non-JSON content-type or cross-site Origin/Sec-Fetch-Site, and prunes expired rows on start', async () => {
    const { call, signIn, advance, db } = setup();
    const ann = await signIn('ann');

    // Non-JSON content-type rejected with 415 (blocks form-based login CSRF).
    expect((await call('/api/auth/pair/start', { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } })).status).toBe(415);

    const { pair } = (await (await call('/api/auth/pair/start', { method: 'POST', body: '{}' })).json()) as { pair: string };
    expect(
      (await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }), headers: { 'content-type': 'text/plain' } }, ann.cookie)).status,
    ).toBe(415);
    expect(
      (await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }), headers: { origin: 'https://evil.example' } }, ann.cookie)).status,
    ).toBe(403);
    expect((await call('/api/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }) }, ann.cookie)).status).toBe(200);

    // Cross-site cookie claim is rejected without consuming the pairing row.
    expect(
      (await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }), headers: { 'content-type': 'text/plain' } })).status,
    ).toBe(415);
    expect(
      (await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }), headers: { origin: 'https://evil.example' } })).status,
    ).toBe(403);
    expect(
      (await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }), headers: { 'sec-fetch-site': 'cross-site' } })).status,
    ).toBe(403);

    // Short malformed tokens are rejected cleanly.
    expect((await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair: 'short' }) })).status).toBe(404);

    // Legitimate same-origin claim still succeeds once, and a second replay gets 404.
    const ok = await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }) });
    expect(ok.status).toBe(200);
    expect((await call('/api/auth/pair/claim', { method: 'POST', body: JSON.stringify({ pair }) })).status).toBe(404);

    // Opportunistic cleanup removes expired pairings when a new pairing starts.
    await call('/api/auth/pair/start', { method: 'POST', body: '{}' });
    advance(11 * 60_000);
    await call('/api/auth/pair/start', { method: 'POST', body: '{}' });
    const count = await db.prepare('SELECT COUNT(*) AS n FROM device_pairings').first<{ n: number }>();
    expect(count).toEqual({ n: 1 });
  });
});
