import { describe, expect, it } from 'vitest';
import type { FeedReadsResponse } from '../src/sync/protocol';
import { removeExpired } from './cleanup';
import { MAX_READS_PER_REQUEST } from './feedReads';
import { DAY, people, rec } from './testHarness';

const NOW = 1_000_000;

async function withFeed() {
  const t = await people();
  await t.push(t.ann.cookie, ['p1', 'p2', 'p3'].map((id) => rec(t.ann.vault, id)));
  await t.push(t.ben.cookie, [rec(t.ben.vault, 'bens')]);
  const put = (cookie: string, reads: unknown) => t.send(cookie, 'PUT', '/api/feeds/reads', { reads });
  const get = (cookie: string, since?: number) => t.json<FeedReadsResponse>(t.send(cookie, 'GET', `/api/feeds/reads${since === undefined ? '' : `?since=${since}`}`));
  const mark = async (userId: string) => (await t.db.prepare('SELECT read_mark FROM users WHERE id = ?').bind(userId).first<{ read_mark: number }>())!.read_mark;
  return { ...t, put, get, mark };
}

describe('which feed posts an account has read', () => {
  it('gives an account’s other devices what was read or marked unread since they last asked', async () => {
    const { ann, put, get, advance } = await withFeed();
    expect(await get(ann.cookie)).toEqual({ reads: [], at: 0 });
    expect((await put(ann.cookie, [{ cardId: 'p1', at: NOW - 20, read: true }, { cardId: 'p2', at: NOW - 10, read: true }])).status).toBe(200);
    const first = await get(ann.cookie);
    expect(first.reads).toHaveLength(2);
    expect(first.reads).toContainEqual({ cardId: 'p1', at: NOW - 20, read: true });
    expect(first.at).toBe(NOW);

    advance(1000);
    await put(ann.cookie, [{ cardId: 'p1', at: NOW + 500, read: false }]);
    const next = await get(ann.cookie, first.at);
    expect(next).toEqual({ reads: [{ cardId: 'p1', at: NOW + 500, read: false }], at: NOW + 1000 });
    expect(await get(ann.cookie, next.at)).toEqual({ reads: [], at: next.at });
  });

  it('keeps the latest action on a post, whichever device reports last', async () => {
    const { ann, put, get, mark } = await withFeed();
    await put(ann.cookie, [{ cardId: 'p1', at: NOW - 10, read: false }]);
    const before = await mark(ann.user.id);
    // A device back from offline, with an older reading.
    await put(ann.cookie, [{ cardId: 'p1', at: NOW - 500, read: true }]);
    expect((await get(ann.cookie)).reads).toEqual([{ cardId: 'p1', at: NOW - 10, read: false }]);
    // Nothing changed, so the other devices aren't told.
    expect(await mark(ann.user.id)).toBe(before);

    await put(ann.cookie, [{ cardId: 'p1', at: NOW - 5, read: true }]);
    expect((await get(ann.cookie)).reads).toEqual([{ cardId: 'p1', at: NOW - 5, read: true }]);
    expect(await mark(ann.user.id)).toBe(before + 1);
  });

  it('holds a clock running ahead to now, so its marks don’t win for good', async () => {
    const { ann, put, get, advance } = await withFeed();
    await put(ann.cookie, [{ cardId: 'p1', at: NOW + 30 * DAY, read: true }]);
    expect((await get(ann.cookie)).reads[0].at).toBe(NOW);
    advance(1000);
    await put(ann.cookie, [{ cardId: 'p1', at: NOW + 900, read: false }]);
    expect((await get(ann.cookie)).reads).toEqual([{ cardId: 'p1', at: NOW + 900, read: false }]);
  });

  it('puts right a clock that’s off, either way, so the latest action still wins', async () => {
    const { ann, put, get, advance, send } = await withFeed();
    const from = (clock: number, read: boolean, at = clock) => send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'p1', at, read }], now: clock });
    const state = async () => (await get(ann.cookie)).reads[0];
    // Two minutes slow, a second after another device marked it unread.
    await put(ann.cookie, [{ cardId: 'p1', at: NOW, read: false }]);
    advance(1000);
    await from(NOW + 1000 - 120_000, true);
    expect(await state()).toEqual({ cardId: 'p1', at: NOW + 1000, read: true });
    // Five minutes fast, sent a second after it was read: another device's action in between still wins.
    advance(1000);
    await put(ann.cookie, [{ cardId: 'p1', at: NOW + 1800, read: false }]);
    await from(NOW + 2000 + 300_000, true, NOW + 1500 + 300_000);
    expect(await state()).toEqual({ cardId: 'p1', at: NOW + 1800, read: false });
  });

  it('doesn’t take a slow request for a clock that’s off', async () => {
    const { ann, get, advance, send } = await withFeed();
    const from = (sentAt: number, read: boolean, at: number) => send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'p1', at, read }], now: sentAt });
    // Read, five seconds on its way; marked unread two seconds after reading, sent at once after.
    advance(6000);
    await from(NOW + 1000, true, NOW);
    advance(50);
    await from(NOW + 6000, false, NOW + 2000);
    expect((await get(ann.cookie)).reads[0]).toEqual({ cardId: 'p1', at: NOW + 2000, read: false });
  });

  it('leaves out posts that are gone or out of reach, and keeps the rest', async () => {
    const { ann, ben, put, get } = await withFeed();
    const at = NOW - 1;
    const res = await put(ann.cookie, [{ cardId: 'gone', at, read: true }, { cardId: 'bens', at, read: true }, { cardId: 'p3', at, read: true }]);
    expect(res.status).toBe(200);
    expect((await get(ann.cookie)).reads.map((r) => r.cardId)).toEqual(['p3']);
    expect((await get(ben.cookie)).reads).toEqual([]);
  });

  it('keeps each member’s own in a shared space, a viewer’s too', async () => {
    const { ann, ben, put, get, send, json, push, mark } = await withFeed();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'viewer' });
    await push(ann.cookie, [rec(shared.id, 'ours')]);
    const annsMark = await mark(ann.user.id);
    expect((await put(ben.cookie, [{ cardId: 'ours', at: NOW - 1, read: true }])).status).toBe(200);
    expect((await get(ben.cookie)).reads.map((r) => r.cardId)).toEqual(['ours']);
    expect((await get(ann.cookie)).reads).toEqual([]);
    expect(await mark(ann.user.id)).toBe(annsMark);
  });

  it('turns down what it can’t keep, and needs a session', async () => {
    const { ann, put, call } = await withFeed();
    const ok = { cardId: 'p1', at: 5, read: true };
    for (const bad of [[], 'p1', [{ ...ok, at: 0 }], [{ ...ok, at: 1.5 }], [{ ...ok, cardId: '' }], [{ ...ok, read: 1 }], [null], Array.from({ length: MAX_READS_PER_REQUEST + 1 }, () => ok)]) {
      expect((await put(ann.cookie, bad)).status).toBe(400);
    }
    expect((await call('/api/feeds/reads')).status).toBe(401);
  });

  it('forgets a post with its card, and any mark after half a year', async () => {
    const { ann, put, get, db } = await withFeed();
    await put(ann.cookie, [{ cardId: 'p1', at: NOW - 1, read: true }, { cardId: 'p2', at: NOW - 1, read: true }]);
    await db.prepare('DELETE FROM cards WHERE id = ?').bind('p1').run();
    expect((await get(ann.cookie)).reads.map((r) => r.cardId)).toEqual(['p2']);
    const left = async () => (await db.prepare('SELECT card_id FROM feed_reads').all<{ card_id: string }>()).results.map((r) => r.card_id);
    await removeExpired(db, NOW + 179 * DAY);
    expect(await left()).toEqual(['p2']);
    await removeExpired(db, NOW + 181 * DAY);
    expect(await left()).toEqual([]);
  });
});
