import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import { rec, setup } from './testHarness';

function notePayload(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'note',
    title: '',
    tags: [],
    createdAt: Date.now(),
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    ...extra,
  });
}

describe('vault admin controls', () => {
  it('supports admin role, member management hierarchy, broadcast mode, slow mode, and pin restriction', async () => {
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const cara = await t.signIn('cara');

    const json = async <T>(res: Promise<Response> | Response) => (await (await res).json()) as T;
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);

    // Owner creates shared room, promotes Ben to admin, adds Cara as editor.
    const room = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Team' }));
    expect((await send(ann.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: ben.user.email, role: 'admin' })).status).toBe(200);
    expect((await send(ann.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'editor' })).status).toBe(200);

    // Ben sees role 'admin' on his vault list.
    const benMe = await json<{ vaults: { id: string; role: string }[] }>(send(ben.cookie, 'GET', '/api/me'));
    expect(benMe.vaults.find((v) => v.id === room.id)?.role).toBe('admin');

    // Admin (Ben) can change Cara's role to viewer and back, and can rename / update chat settings.
    expect((await send(ben.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'viewer' })).status).toBe(200);
    expect((await send(ben.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'editor' })).status).toBe(200);
    // Admin cannot promote someone to admin or modify owner.
    expect((await send(ben.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'admin' })).status).toBe(403);
    expect((await send(ben.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: ann.user.email, role: 'editor' })).status).toBe(400);

    // Editor (Cara) cannot update chat settings.
    expect((await send(cara.cookie, 'PATCH', `/api/vaults/${room.id}`, { chat: { onlyAdminsPost: true } })).status).toBe(400);

    // Admin (Ben) turns on broadcast mode (onlyAdminsPost) and sets description.
    const updated = await json<{ name: string; chat?: { description?: string; onlyAdminsPost?: boolean } }>(
      send(ben.cookie, 'PATCH', `/api/vaults/${room.id}`, { name: 'Team Announcements', chat: { description: 'Weekly updates', onlyAdminsPost: true } }),
    );
    expect(updated.name).toBe('Team Announcements');
    expect(updated.chat?.description).toBe('Weekly updates');
    expect(updated.chat?.onlyAdminsPost).toBe(true);

    // Broadcast mode: Cara (editor) is blocked from posting, while Ben (admin) can post.
    const caraBlocked = await t.push(cara.cookie, [rec(room.id, 'c1', { updated_at: startAt, payload: notePayload('Hi?') })]);
    expect(caraBlocked[0].status).toBe('forbidden');
    const benOk = await t.push(ben.cookie, [rec(room.id, 'b1', { updated_at: startAt, payload: notePayload('Welcome!') })]);
    expect(benOk[0].status).toBe('ok');

    // Switch to slow mode (30s) + onlyAdminsPin (disable broadcast mode).
    expect(
      (await send(ann.cookie, 'PATCH', `/api/vaults/${room.id}`, { chat: { description: 'Weekly updates', onlyAdminsPost: false, onlyAdminsPin: true, slowModeSeconds: 30 } })).status,
    ).toBe(200);

    // Cara can post her first message, but her second message 5 seconds later is blocked by slow mode.
    const c1 = await t.push(cara.cookie, [rec(room.id, 'c1', { updated_at: startAt + 1000, payload: notePayload('First!') })]);
    expect(c1[0].status).toBe('ok');
    t.advance(5_000);
    const c2 = await t.push(cara.cookie, [rec(room.id, 'c2', { updated_at: startAt + 6000, payload: notePayload('Too fast!') })]);
    expect(c2[0].status).toBe('forbidden');

    // Admin (Ben) bypasses slow mode completely.
    const b2 = await t.push(ben.cookie, [rec(room.id, 'b2', { updated_at: startAt + 6000, payload: notePayload('Admin rapid 1') })]);
    const b3 = await t.push(ben.cookie, [rec(room.id, 'b3', { updated_at: startAt + 6500, payload: notePayload('Admin rapid 2') })]);
    expect(b2[0].status).toBe('ok');
    expect(b3[0].status).toBe('ok');

    // After 30s passes, Cara can post again.
    t.advance(30_000);
    const c2Ok = await t.push(cara.cookie, [rec(room.id, 'c2', { updated_at: startAt + 36_000, payload: notePayload('Now ok!') })]);
    expect(c2Ok[0].status).toBe('ok');

    // Pin restriction: Cara cannot pin her own message, while Ben (admin) can.
    const c1Seq = c1[0].status === 'ok' ? c1[0].seq : 0;
    const caraPin = await t.push(cara.cookie, [
      rec(room.id, 'c1', { seq: c1Seq, updated_at: startAt + 40_000, payload: notePayload('First!', { pinnedAt: startAt + 40_000 }) }),
    ]);
    expect(caraPin[0].status).toBe('forbidden');
    const benPin = await t.push(ben.cookie, [
      rec(room.id, 'c1', { seq: c1Seq, updated_at: startAt + 41_000, payload: notePayload('First!', { pinnedAt: startAt + 41_000 }) }),
    ]);
    expect(benPin[0].status).toBe('ok');

    // Admin (Ben) can remove Cara, but cannot remove Ann (owner).
    expect((await send(ben.cookie, 'DELETE', `/api/vaults/${room.id}/members/${cara.user.id}`)).status).toBe(200);
    expect((await send(ben.cookie, 'DELETE', `/api/vaults/${room.id}/members/${ann.user.id}`)).status).toBe(404);

    // Custom chat folders save via PUT /api/chat-folders and return in GET /api/shared.
    const savedFolders = await json<{ folders: { id: string; name: string; vaultIds: string[] }[] }>(
      send(ann.cookie, 'PUT', '/api/chat-folders', { folders: [{ id: 'work', name: 'Work', vaultIds: [room.id] }] }),
    );
    expect(savedFolders.folders).toEqual([{ id: 'work', name: 'Work', vaultIds: [room.id] }]);
    const shared = await json<{ folders: { id: string; name: string; vaultIds: string[] }[] }>(send(ann.cookie, 'GET', '/api/shared'));
    expect(shared.folders).toEqual([{ id: 'work', name: 'Work', vaultIds: [room.id] }]);

    // Any member (owner or non-owner) can pin/unpin a vault independently for themselves.
    const annPinned = await json<Vault>(send(ann.cookie, 'PATCH', `/api/vaults/${room.id}`, { pinned_at: 123456 }));
    expect(annPinned.pinned_at).toBe(123456);
    const benPinned = await json<Vault>(send(ben.cookie, 'PATCH', `/api/vaults/${room.id}`, { pinned_at: 654321 }));
    expect(benPinned.pinned_at).toBe(654321);
    const annUnpinned = await json<Vault>(send(ann.cookie, 'PATCH', `/api/vaults/${room.id}`, { pinned_at: null }));
    expect(annUnpinned.pinned_at).toBeUndefined();
    const benAfter = (await json<{ vaults: Vault[] }>(send(ben.cookie, 'GET', '/api/me'))).vaults.find((v) => v.id === room.id)!;
    expect(benAfter.pinned_at).toBe(654321);
  });

  it("counts only messages in slow mode, and keeps a member's edit made while an admin pinned it", async () => {
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ startAt });
    const ann = await t.signIn('ann');
    const cara = await t.signIn('cara');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    const room = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Team' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'editor' });
    await send(ann.cookie, 'PATCH', `/api/vaults/${room.id}`, { chat: { onlyAdminsPin: true, slowModeSeconds: 60 } });

    // A message with a new tag, and a paste made into two entries, go in one save.
    const tag = JSON.stringify({ type: 'tag', title: 'plans', tags: [], createdAt: startAt, pinned: false, scope: 'vault', content: { type: 'doc', content: [] } });
    const first = await t.push(cara.cookie, [
      rec(room.id, 't1', { updated_at: startAt, payload: tag }),
      rec(room.id, 'c1', { updated_at: startAt, payload: notePayload('hello #plans') }),
      rec(room.id, 'c2', { updated_at: startAt + 1, payload: notePayload('and this') }),
    ]);
    expect(first.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
    // Another message a little later is still too soon.
    t.advance(5_000);
    expect((await t.push(cara.cookie, [rec(room.id, 'c3', { updated_at: startAt + 5_000, payload: notePayload('again') })]))[0].status).toBe('forbidden');

    // Ann pins Cara's message while Cara edits the copy she had.
    const c1Seq = first[1].status === 'ok' ? first[1].seq : 0;
    const pinned = await t.push(ann.cookie, [rec(room.id, 'c1', { seq: c1Seq, updated_at: startAt + 6_000, payload: notePayload('hello #plans', { pinnedAt: startAt + 6_000 }) })]);
    expect(pinned[0].status).toBe('ok');
    const edit = await t.push(cara.cookie, [rec(room.id, 'c1', { seq: c1Seq, updated_at: startAt + 7_000, payload: notePayload('hello #plans, edited') })]);
    expect(edit[0].status).toBe('conflict_client_won');
    const pull = (await (await t.call('/api/sync/pull?since=0', {}, ann.cookie)).json()) as { records: { id: string; payload: string }[] };
    const saved = JSON.parse(pull.records.find((r) => r.id === 'c1')!.payload) as { pinnedAt?: number; content: unknown };
    expect(saved.pinnedAt).toBe(startAt + 6_000);
    expect(JSON.stringify(saved.content)).toContain('edited');
  });

  it('enforces onlyAdminsPin and slowModeSeconds when moving or restoring cards', async () => {
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ startAt });
    const ann = await t.signIn('ann');
    const cara = await t.signIn('cara');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    const room = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Team' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${room.id}/members`, { email: cara.user.email, role: 'editor' });
    await send(ann.cookie, 'PATCH', `/api/vaults/${room.id}`, { chat: { onlyAdminsPin: true, slowModeSeconds: 60 } });

    // Cara cannot bypass onlyAdminsPin by pinning a card in her own space and moving it in.
    const [ownPinned] = await t.push(cara.cookie, [rec(cara.vault, 'p1', { updated_at: startAt, payload: notePayload('Sneaky pin', { pinnedAt: startAt }) })]);
    const p1Seq = ownPinned.status === 'ok' ? ownPinned.seq : 0;
    const movedPinned = await t.push(cara.cookie, [rec(room.id, 'p1', { seq: p1Seq, updated_at: startAt + 1000, payload: notePayload('Sneaky pin', { pinnedAt: startAt }) })]);
    expect(movedPinned[0].status).toBe('forbidden');

    // Moving an unpinned card in counts as a slow-mode post, blocking a second move or post right after.
    const [own1, own2] = await t.push(cara.cookie, [
      rec(cara.vault, 'm1', { updated_at: startAt, payload: notePayload('Moved 1') }),
      rec(cara.vault, 'm2', { updated_at: startAt, payload: notePayload('Moved 2') }),
    ]);
    const m1Seq = own1.status === 'ok' ? own1.seq : 0;
    const m2Seq = own2.status === 'ok' ? own2.seq : 0;
    expect((await t.push(cara.cookie, [rec(room.id, 'm1', { seq: m1Seq, updated_at: startAt + 2000, payload: notePayload('Moved 1') })]))[0].status).toBe('ok');
    t.advance(5_000);
    expect((await t.push(cara.cookie, [rec(room.id, 'm2', { seq: m2Seq, updated_at: startAt + 7000, payload: notePayload('Moved 2') })]))[0].status).toBe('forbidden');

    // Creating a card as deleted and immediately un-deleting it also respects slow mode.
    const [trashed] = await t.push(cara.cookie, [rec(room.id, 'd1', { updated_at: startAt + 7000, deleted: true, payload: notePayload('Hidden') })]);
    const d1Seq = trashed.status === 'ok' ? trashed.seq : 0;
    expect((await t.push(cara.cookie, [rec(room.id, 'd1', { seq: d1Seq, updated_at: startAt + 8000, deleted: false, payload: notePayload('Hidden') })]))[0].status).toBe('forbidden');
  });
});
