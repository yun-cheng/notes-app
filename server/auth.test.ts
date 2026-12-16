import { describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from './app';
import { googleVerifier, InvalidGoogleToken, SESSION_DAYS } from './auth';
import { createTestDb } from './testDb';
import type { SessionInfo, SignedInAccounts } from '../src/sync/protocol';
import { CLIENT_ID, DAY, setup } from './testHarness';

describe('sign-in', () => {
  it('creates a user with a default vault, a diary and Quick notes, and a locked-down cookie', async () => {
    const { signIn, db } = setup();
    const { user, vaults, res } = await signIn('ann');
    expect(user.email).toBe('ann@example.com');
    expect(vaults.map((v) => [v.id, v.name])).toEqual([[`vault-${user.id}`, 'Personal'], [`diary-${user.id}`, 'Diary'], [`notes-${user.id}`, 'Quick notes']]);
    expect(vaults[0]).toMatchObject({ owner_id: user.id, lock: 'none', ai_access: 'write' });
    expect(vaults[1]).toMatchObject({ owner_id: user.id, lock: 'none', ai_access: 'write', role: 'owner', members: 1 });
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api/);
    const token = cookie.split(';')[0].split('=')[1];
    const stored = db.raw.prepare('SELECT token_hash FROM sessions').all();
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).not.toBe(token);
  });
  it('reuses the same account and vault on later sign-ins', async () => {
    const { signIn, db } = setup();
    const a = await signIn('ann');
    const b = await signIn('ann');
    expect(b.user.id).toBe(a.user.id);
    expect(b.vault).toBe(a.vault);
    expect(db.raw.prepare('SELECT * FROM vaults').all()).toHaveLength(3);
  });
  it('gives an account from before the diary one at its next sign-in, keeping its name and lock after that', async () => {
    const { signIn, db } = setup();
    const a = await signIn('ann');
    db.raw.prepare(`DELETE FROM vault_members WHERE vault_id = ?`).run(`diary-${a.user.id}`);
    db.raw.prepare(`DELETE FROM vaults WHERE id = ?`).run(`diary-${a.user.id}`);
    expect((await signIn('ann')).vaults.map((v) => v.name)).toEqual(['Personal', 'Diary', 'Quick notes']);
    db.raw.prepare(`UPDATE vaults SET name = 'Journal' WHERE id = ?`).run(`diary-${a.user.id}`);
    expect((await signIn('ann')).vaults.map((v) => v.name)).toEqual(['Personal', 'Journal', 'Quick notes']);
  });
  it('rejects a bad or missing credential', async () => {
    const { call } = setup();
    expect((await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: 'bad' }) })).status).toBe(401);
    expect((await call('/api/auth/google', { method: 'POST', body: '{}' })).status).toBe(400);
  });
  it('gives a native app its session as a bearer token, with no cookie', async () => {
    const { call } = setup();
    const res = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: 'ann', token: true }) });
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = (await res.json()) as SessionInfo & { token: string };
    expect(body.user.name).toBe('ann');
    const me = await call('/api/me', { headers: { Authorization: `Bearer ${body.token}` } });
    expect(((await me.json()) as SessionInfo).user.name).toBe('ann');
  });
  it('refuses sign-in when no client ID is configured', async () => {
    const app = createApp();
    const res = await app.request('/api/auth/google', { method: 'POST', body: '{"credential":"x"}' }, { DB: createTestDb(), GOOGLE_CLIENT_ID: '' });
    expect(res.status).toBe(503);
  });
  it('publishes the client ID', async () => {
    const { call } = setup();
    expect(await (await call('/api/config')).json()).toEqual({ googleClientId: CLIENT_ID, googleAppleClientId: '' });
  });
});

describe('sessions', () => {
  it('requires a session for every data route', async () => {
    const { call } = setup();
    for (const [path, init] of [['/api/me', {}], ['/api/sync/pull?since=0', {}], ['/api/sync/push', { method: 'POST', body: '{"records":[]}' }]] as const) {
      expect((await call(path, init)).status).toBe(401);
      expect((await call(path, init, 'session=forged')).status).toBe(401);
    }
  });
  it('stops working after logout', async () => {
    const { call, signIn } = setup();
    const { cookie } = await signIn('ann');
    expect((await call('/api/me', {}, cookie)).status).toBe(200);
    await call('/api/auth/logout', { method: 'POST' }, cookie);
    expect((await call('/api/me', {}, cookie)).status).toBe(401);
  });
  it('expires, and renews only when past half its life', async () => {
    const { call, signIn, advance } = setup();
    const { cookie } = await signIn('ann');
    advance(DAY);
    expect((await call('/api/me', {}, cookie)).headers.get('set-cookie')).toBeNull();
    advance(((SESSION_DAYS / 2) + 1) * DAY);
    expect((await call('/api/me', {}, cookie)).headers.get('set-cookie')).toMatch(/session=/);
    advance((SESSION_DAYS - 1) * DAY);
    expect((await call('/api/me', {}, cookie)).status).toBe(200);
    advance((SESSION_DAYS + 1) * DAY);
    expect((await call('/api/me', {}, cookie)).status).toBe(401);
  });
  it('stays signed in to several accounts on one browser, each request naming its own', async () => {
    const { call } = setup();
    const signIn = async (name: string, cookie?: string) => {
      const res = await call('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential: name }) }, cookie);
      return { user: ((await res.json()) as SessionInfo).user, cookie: res.headers.get('set-cookie')!.split(';')[0] };
    };
    const ann = await signIn('ann');
    expect(ann.user.picture).toBe('https://photos.example/ann.jpg');
    const both = await signIn('bob', ann.cookie);
    const me = async (account?: string) => {
      const res = await call('/api/me', { headers: account ? { 'X-Account': account } : {} }, both.cookie);
      return res.status === 200 ? ((await res.json()) as SessionInfo).user.name : res.status;
    };
    // The newest sign-in answers when the request names no account.
    expect(await me()).toBe('bob');
    expect(await me(ann.user.id)).toBe('ann');
    expect(await me(both.user.id)).toBe('bob');
    expect(await me('someone-else')).toBe(401);
    // A video player can't send the header, so a GET may name its account in the address.
    expect(((await (await call(`/api/me?account=${ann.user.id}`, {}, both.cookie)).json()) as SessionInfo).user.name).toBe('ann');
    expect((await call('/api/me?account=someone-else', {}, both.cookie)).status).toBe(401);
    const accounts = async (cookie: string) => ((await (await call('/api/auth/accounts', {}, cookie)).json()) as SignedInAccounts).accounts.map((a) => a.name);
    expect(await accounts(both.cookie)).toEqual(['bob', 'ann']);

    // Signing in to an account again replaces and revokes its previous session rather than listing it twice.
    const again = await signIn('ann', both.cookie);
    expect(await accounts(again.cookie)).toEqual(['ann', 'bob']);
    expect((await call('/api/me', {}, ann.cookie)).status).toBe(401);

    // Signing out of one leaves the other signed in.
    const out = await call('/api/auth/logout', { method: 'POST', headers: { 'X-Account': again.user.id } }, again.cookie);
    expect(((await out.json()) as SignedInAccounts).accounts.map((a) => a.name)).toEqual(['bob']);
    const left = out.headers.get('set-cookie')!.split(';')[0];
    expect(await accounts(left)).toEqual(['bob']);
    expect((await call('/api/me', { headers: { 'X-Account': again.user.id } }, left)).status).toBe(401);
  });
  it('forgets an ended session from the cookie, deduplicates tokens, and caps oversized cookies', async () => {
    const { call, signIn } = setup();
    const ann = await signIn('ann');
    const tok = ann.cookie.split('=')[1];
    const cookie = `${ann.cookie}.ended-token`;
    const res = await call('/api/auth/accounts', {}, cookie);
    expect(((await res.json()) as SignedInAccounts).accounts.map((a) => a.name)).toEqual(['ann']);
    expect(res.headers.get('set-cookie')!.split(';')[0]).toBe(ann.cookie);

    // Duplicates are collapsed and huge dot-separated cookies stay within D1's bind limit.
    const dup = await call('/api/auth/accounts', {}, `session=${tok}.${tok}`);
    expect(((await dup.json()) as SignedInAccounts).accounts.map((a) => a.name)).toEqual(['ann']);
    expect(dup.headers.get('set-cookie')!.split(';')[0]).toBe(ann.cookie);
    const huge = `session=${tok}.${Array.from({ length: 150 }, (_, i) => `fake${i}`).join('.')}`;
    expect((await call('/api/me', {}, huge)).status).toBe(200);
  });
  it('marks responses uncacheable', async () => {
    const { call } = setup();
    expect((await call('/api/config')).headers.get('cache-control')).toBe('no-store');
  });
});

describe('google token verification', () => {
  async function keys() {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256', use: 'sig' };
    const sign = (claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
      new SignJWT({ email: 'a@b.c', email_verified: true, name: 'A', ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k' })
        .setSubject('google-1')
        .setIssuer(opts.iss ?? 'https://accounts.google.com')
        .setAudience(opts.aud ?? CLIENT_ID)
        .setExpirationTime(opts.exp ?? '1h')
        .sign(opts.key ?? privateKey);
    return { verify: googleVerifier(createLocalJWKSet({ keys: [jwk] })), sign };
  }
  it('accepts a valid token', async () => {
    const { verify, sign } = await keys();
    expect(await verify(await sign({}), CLIENT_ID)).toEqual({ sub: 'google-1', email: 'a@b.c', name: 'A', picture: null });
  });
  it("accepts a token for any of the app's own clients, the native apps' too", async () => {
    const { verify, sign } = await keys();
    const apple = 'apple-client';
    expect((await verify(await sign({}, { aud: apple }), [CLIENT_ID, apple])).email).toBe('a@b.c');
    await expect(verify(await sign({}, { aud: apple }), CLIENT_ID)).rejects.toBeInstanceOf(InvalidGoogleToken);
  });
  it('keeps the profile photo only from an https address', async () => {
    const { verify, sign } = await keys();
    expect((await verify(await sign({ picture: 'https://lh3.googleusercontent.com/a/x' }), CLIENT_ID)).picture).toBe('https://lh3.googleusercontent.com/a/x');
    expect((await verify(await sign({ picture: 'http://example.com/x.jpg' }), CLIENT_ID)).picture).toBeNull();
  });
  it('rejects a token for another app, issuer, expired, unverified or wrongly signed', async () => {
    const { verify, sign } = await keys();
    const other = await generateKeyPair('RS256');
    const bad = [
      await sign({}, { aud: 'someone-else' }),
      await sign({}, { iss: 'https://evil.example' }),
      await sign({}, { exp: '1s ago' }),
      await sign({ email_verified: false }),
      await sign({}, { key: other.privateKey as CryptoKey }),
      'not-a-token',
    ];
    for (const token of bad) await expect(verify(token, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGoogleToken);
  });
});
