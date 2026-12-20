import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import type { ViewOnceResponse } from '../src/sync/protocol';
import { notePayload as note, people, rec } from './testHarness';

describe('view-once consumption hardening', () => {
  it('rejects non-viewOnce, expired, and sender self-consume in shared spaces, and avoids duplicate SSE wakeups', async () => {
    const { ann, ben, db, push, send, json, advance } = await people();
    const room = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Secret Chat' }));
    await send(ann.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: ben.user.email, role: 'viewer' });

    await push(ann.cookie, [
      rec(room.id, 'normal-1', { payload: note('Regular note') }),
      rec(room.id, 'vo-1', { payload: note('One time', { viewOnce: true, author: { id: ann.user.id, name: ann.user.name } }) }),
      rec(room.id, 'vo-exp', {
        expires_at: 1_005_000,
        payload: note('Expiring VO', { viewOnce: true, expiresAt: 1_005_000, author: { id: ann.user.id, name: ann.user.name } }),
      }),
    ]);

    // Non-viewOnce card is rejected with 400.
    expect((await send(ben.cookie, 'POST', '/api/cards/normal-1/view-once')).status).toBe(400);

    // Sender cannot consume own view-once card in a shared space (would spoof viewedByOther).
    expect((await send(ann.cookie, 'POST', '/api/cards/vo-1/view-once')).status).toBe(403);

    // Recipient first open inserts row, bumps live_mark once, and returns alreadyViewed: false.
    const markBefore = (await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>())!.live_mark;
    const first = await json<{ ok: boolean; viewedAt: number; alreadyViewed: boolean }>(send(ben.cookie, 'POST', '/api/cards/vo-1/view-once'));
    expect(first).toMatchObject({ ok: true, alreadyViewed: false });
    const markAfterFirst = (await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>())!.live_mark;
    expect(markAfterFirst).toBe(markBefore + 1);

    // Repeat/concurrent open returns alreadyViewed: true WITHOUT spamming live_mark / SSE wakeups.
    const second = await json<{ ok: boolean; viewedAt: number; alreadyViewed: boolean }>(send(ben.cookie, 'POST', '/api/cards/vo-1/view-once'));
    expect(second).toMatchObject({ ok: true, viewedAt: first.viewedAt, alreadyViewed: true });
    const markAfterSecond = (await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>())!.live_mark;
    expect(markAfterSecond).toBe(markAfterFirst);

    // Expired view-once card cannot be opened and disappears from GET /api/view-once.
    expect((await send(ben.cookie, 'POST', '/api/cards/vo-exp/view-once')).status).toBe(200);
    advance(10_000);
    expect((await send(ben.cookie, 'POST', '/api/cards/vo-exp/view-once')).status).toBe(404);
    const viewed = await json<ViewOnceResponse>(send(ben.cookie, 'GET', '/api/view-once'));
    expect(viewed.viewed['vo-1']?.viewedAt).toBe(first.viewedAt);
    expect(viewed.viewed['vo-exp']).toBeUndefined();
  });
});
