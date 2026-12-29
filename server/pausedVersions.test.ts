import { describe, expect, it } from 'vitest';
import type { UserFeaturesState } from '../src/domain/features';
import { rec, setup } from './testHarness';

const BAD = { 'X-App-Version': 'android 2026.12.29.6' };
const GOOD = { 'X-App-Version': 'android 2026.12.29.15' };

async function paused(body: Record<string, unknown> = { through: '2026.12.29.6', message: 'It posted old photos.' }, platform = 'android') {
  const t = setup({ owner: 'ann@example.com' });
  const ann = await t.signIn('ann');
  const res = await t.call(`/api/admin/paused-versions/${platform}`, { method: 'PUT', body: JSON.stringify(body) }, ann.cookie);
  expect(res.status).toBe(200);
  const push = (headers: Record<string, string>) => {
    return t.call('/api/sync/push', { method: 'POST', headers, body: JSON.stringify({ records: [rec(ann.vault, 'c1')] }) }, ann.cookie);
  };
  return { ...t, ann, push };
}

describe('pausing a bad version', () => {
  it('takes no changes from it, in a way that makes it keep them, and goes on with every other', async () => {
    const { push, db } = await paused();
    const refused = await push(BAD);
    // Never 4xx: installed apps drop a changed space's settings the server calls wrong.
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'version_paused', message: 'It posted old photos.' });
    expect(decodeURIComponent(refused.headers.get('X-App-Paused')!)).toBe('It posted old photos.');
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE id = 'c1'`).first()).toEqual({ n: 0 });

    const taken = await push(GOOD);
    expect(taken.status).toBe(200);
    expect(taken.headers.has('X-App-Paused')).toBe(false);
    expect((await push({ 'X-App-Version': 'mac 2026.12.29.1' })).status).toBe(200);
    expect((await push({})).status).toBe(200);
  });

  it('still lets it read, sign out and report a problem, and stops it writing to Telegram', async () => {
    const { call, ann } = await paused();
    const read = await call('/api/sync/pull?since=0', { headers: BAD }, ann.cookie);
    expect([read.status, read.headers.has('X-App-Paused')]).toEqual([200, true]);
    const features = async (headers: Record<string, string>) =>
      ((await (await call('/api/me/features', { headers }, ann.cookie)).json()) as UserFeaturesState).resolved.telegram_sync;
    expect(await features(BAD)).toBe(false);
    expect(await features(GOOD)).toBe(true);
    expect((await call('/api/me/features', { method: 'PUT', headers: BAD, body: '{"goals":[]}' }, ann.cookie)).status).toBe(200);
    expect((await call('/api/auth/logout', { method: 'POST', headers: BAD }, ann.cookie)).status).toBe(200);
  });

  it('is not a fault the owner is alerted of', async () => {
    const { push, db } = await paused();
    await push(BAD);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM server_errors_daily`).first()).toEqual({ n: 0 });
  });

  it('can hold back apps from before apps said their version', async () => {
    const { push } = await paused({}, 'older');
    expect((await push({})).status).toBe(503);
    expect((await push(BAD)).status).toBe(200);
  });

  it('is undone from a paused app itself', async () => {
    const { call, ann, push } = await paused({}, 'android');
    expect((await push(GOOD)).status).toBe(503);
    expect((await call('/api/admin/paused-versions/android', { method: 'DELETE', headers: GOOD }, ann.cookie)).status).toBe(200);
    expect((await push(GOOD)).status).toBe(200);
  });

  it('is only the owner’s, and turns down a range written wrong', async () => {
    const t = setup({ owner: 'ann@example.com' });
    const [ann, ben] = [await t.signIn('ann'), await t.signIn('ben')];
    const put = (cookie: string, body: unknown) => t.call('/api/admin/paused-versions/android', { method: 'PUT', body: JSON.stringify(body) }, cookie);
    expect((await put(ben.cookie, {})).status).toBe(403);
    expect((await t.call('/api/admin/paused-versions', {}, ben.cookie)).status).toBe(403);
    expect((await t.call('/api/admin/paused-versions/android', { method: 'DELETE' }, ben.cookie)).status).toBe(403);
    expect((await put(ann.cookie, { through: 'latest' })).status).toBe(400);
    expect(await (await t.call('/api/admin/paused-versions', {}, ann.cookie)).json()).toEqual({ paused: [] });
  });
});
