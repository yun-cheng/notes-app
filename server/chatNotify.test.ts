import { describe, expect, it } from 'vitest';
import type { SendPush } from './webpush';
import { rec, setup } from './testHarness';

interface PushMessage {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

function notePayload(text: string, author: { id: string; name: string }, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'note',
    title: '',
    tags: [],
    createdAt: Date.now(),
    author,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    ...extra,
  });
}

describe('chat push notifications & per-vault notification settings', () => {
  it('pushes notifications for new shared-vault messages & replies and respects per-vault settings', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    const sendPush: SendPush = async (target, message) => {
      if (!(message instanceof Uint8Array)) sent.push({ endpoint: target.endpoint, msg: message as PushMessage });
      return 'sent';
    };
    // 2026-12-03T12:00:00Z (Thursday noon UTC)
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ sendPush, startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    const json = async <T>(res: Promise<Response> | Response) => (await (await res).json()) as T;
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);

    // Subscribe both Ann and Ben to Web Push.
    const subscribe = (cookie: string, who: string, timeZone = 'UTC') =>
      send(cookie, 'PUT', '/api/push/subscription', {
        endpoint: `https://push.example/${who}`,
        keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
        timeZone,
        locale: 'en-US',
        remindAt: '09:00',
        lead: 0,
      });
    expect((await subscribe(ann.cookie, 'ann')).status).toBe(200);
    expect((await subscribe(ben.cookie, 'ben')).status).toBe(200);

    // Create a shared vault Family with Ben as editor.
    const family = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    expect((await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: ben.user.email, role: 'editor' })).status).toBe(200);

    // 1. Ann posts in Family -> Ben gets a push, Ann does not.
    await t.push(ann.cookie, [
      rec(family.id, 'm1', { updated_at: startAt, payload: notePayload('Dinner at 6?', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('https://push.example/ben');
    expect(sent[0].msg.title).toBe('Ann in Family');
    expect(sent[0].msg.body).toBe('Dinner at 6?');
    expect(sent[0].msg.url).toBe(`/journal?vault=${encodeURIComponent(family.id)}`);
    sent.length = 0;

    // Editing m1 does NOT send another push.
    await t.push(ann.cookie, [
      rec(family.id, 'm1', { seq: 1, updated_at: startAt + 1000, payload: notePayload('Dinner at 6:30?', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(0);

    // 2. Ben (non-owner) sets mode = 'replies' and throttle = 60s on Family.
    const patched = await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, {
      notify: { mode: 'replies', throttleSeconds: 60 },
    });
    expect(patched.status).toBe(200);
    const updatedVault = (await patched.json()) as { notify?: { mode?: string; throttleSeconds?: number } };
    expect(updatedVault.notify).toEqual({ mode: 'replies', throttleSeconds: 60 });

    // Ben writes a message so Ann can reply to it (Ann gets notified since Ann's mode is default 'all').
    t.advance(10_000);
    await t.push(ben.cookie, [
      rec(family.id, 'b1', { updated_at: startAt + 10_000, payload: notePayload('Sounds good!', { id: ben.user.id, name: 'Ben' }) }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('https://push.example/ann');
    sent.length = 0;

    // Ann sends a normal message -> Ben is on 'replies' only, so Ben gets nothing.
    t.advance(120_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm2', { updated_at: startAt + 130_000, payload: notePayload('Picking up bread', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(0);

    // Ann replies to Ben's entry b1 -> Ben gets notified!
    t.advance(5_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm3', {
        updated_at: startAt + 135_000,
        payload: notePayload('Want sourdough?', { id: ann.user.id, name: 'Ann' }, { replyTo: { id: 'b1', authorName: 'Ben', preview: 'Sounds good!' } }),
      }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('https://push.example/ben');
    expect(sent[0].msg.title).toBe('Ann replied in Family');
    sent.length = 0;

    // 3. Throttle: another reply 10s later is suppressed by Ben's 60s throttle.
    t.advance(10_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm4', {
        updated_at: startAt + 145_000,
        payload: notePayload('Or baguette?', { id: ann.user.id, name: 'Ann' }, { replyTo: { id: 'b1', authorName: 'Ben', preview: 'Sounds good!' } }),
      }),
    ]);
    expect(sent).toHaveLength(0);

    // After 60s, a comment on Ben's entry b1 notifies Ben!
    t.advance(60_000);
    const commentRes = await send(ann.cookie, 'POST', '/api/cards/b1/comments', { body: 'Grabbing both!' });
    expect(commentRes.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.title).toBe('ann commented in Family');
    expect(sent[0].msg.body).toBe('Grabbing both!');
    sent.length = 0;

    // 4. Temporary mute & scheduled quiet hours: Ben mutes for 1 hour.
    const nowMs = startAt + 205_000;
    expect((await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, { notify: { mutedUntil: nowMs + 3_600_000 } })).status).toBe(200);
    t.advance(100_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm5', { updated_at: nowMs + 100_000, payload: notePayload('On my way', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(0);

    // After 1 hour passes, Ben gets notified again.
    t.advance(3_600_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm6', { updated_at: nowMs + 3_700_000, payload: notePayload('Home!', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(1);
    sent.length = 0;

    // 5. Scheduled quiet hours (12:00–15:00 UTC) silences notifications at ~13:05 UTC.
    expect(
      (await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, { notify: { quiet: { start: '12:00', end: '15:00' }, timeZone: 'UTC' } })).status,
    ).toBe(200);
    t.advance(60_000);
    await t.push(ann.cookie, [
      rec(family.id, 'm7', { updated_at: nowMs + 3_760_000, payload: notePayload('Quiet time test', { id: ann.user.id, name: 'Ann' }) }),
    ]);
    expect(sent).toHaveLength(0);
  });

  it('tells of a reply to an entry from before entries named their author, by who saved it first', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    const sendPush: SendPush = async (target, message) => {
      if (!(message instanceof Uint8Array)) sent.push({ endpoint: target.endpoint, msg: message as PushMessage });
      return 'sent';
    };
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ sendPush, startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    await send(ann.cookie, 'PUT', '/api/push/subscription', {
      endpoint: 'https://push.example/ann',
      keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
      timeZone: 'UTC',
      locale: 'en-US',
      remindAt: '09:00',
      lead: 0,
    });
    const family = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: ben.user.email, role: 'editor' });
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { notify: { mode: 'replies' } });
    const old = JSON.stringify({ type: 'note', title: 'Old plan', tags: [], createdAt: startAt, content: { type: 'doc', content: [] } });
    await t.push(ann.cookie, [rec(family.id, 'old-1', { updated_at: startAt, payload: old })]);
    sent.length = 0;
    await t.push(ben.cookie, [
      rec(family.id, 'reply-1', { updated_at: startAt + 1000, payload: notePayload('Still on?', { id: ben.user.id, name: 'Ben' }, { replyTo: { id: 'old-1', authorName: '', preview: 'Old plan' } }) }),
    ]);
    expect(sent.map((s) => s.endpoint)).toEqual(['https://push.example/ann']);
  });

  it('follows the account default for a space with no mode of its own, and the space’s own over it', async () => {
    const sent: string[] = [];
    const sendPush: SendPush = async (target, message) => {
      if (!(message instanceof Uint8Array)) sent.push(target.endpoint);
      return 'sent';
    };
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ sendPush, startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    await send(ben.cookie, 'PUT', '/api/push/subscription', {
      endpoint: 'https://push.example/ben',
      keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
      timeZone: 'UTC',
      locale: 'en-US',
      remindAt: '09:00',
      lead: 0,
    });
    const family = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: ben.user.email, role: 'editor' });
    // Ben's default is off: nothing comes.
    expect((await send(ben.cookie, 'PUT', '/api/notify-default', { mode: 'off' })).status).toBe(200);
    expect(((await (await send(ben.cookie, 'GET', '/api/shared')).json()) as { notify_default: string }).notify_default).toBe('off');
    await t.push(ann.cookie, [rec(family.id, 'm1', { updated_at: startAt, payload: notePayload('Dinner?', { id: ann.user.id, name: 'Ann' }) })]);
    expect(sent).toEqual([]);
    // Family's own, every message, wins over it.
    await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, { notify: { mode: 'all' } });
    await t.push(ann.cookie, [rec(family.id, 'm2', { updated_at: startAt + 1000, payload: notePayload('Now?', { id: ann.user.id, name: 'Ann' }) })]);
    expect(sent).toEqual(['https://push.example/ben']);
    expect((await send(ben.cookie, 'PUT', '/api/notify-default', { mode: 'loud' })).status).toBe(400);
  });

  it('masks message and comment push snippets in PIN-locked or personal-PIN spaces', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    const sendPush: SendPush = async (target, message) => {
      if (!(message instanceof Uint8Array)) sent.push({ endpoint: target.endpoint, msg: message as PushMessage });
      return 'sent';
    };
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({ sendPush, startAt });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    await send(ben.cookie, 'PUT', '/api/push/subscription', {
      endpoint: 'https://push.example/ben',
      keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
      timeZone: 'UTC',
      locale: 'en-US',
      remindAt: '09:00',
      lead: 0,
    });
    const family = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: ben.user.email, role: 'editor' });
    // Ben locks Family with a personal PIN -> push bodies must not leak plaintext snippets (discreet by default).
    t.db.raw.exec(`UPDATE vault_members SET pin_hash = 'hash', pin_salt = 'salt', pin_iterations = 300000 WHERE vault_id = '${family.id}' AND user_id = '${ben.user.id}'`);
    await t.push(ann.cookie, [rec(family.id, 'p1', { updated_at: startAt, payload: notePayload('Top secret plan', { id: ann.user.id, name: 'Ann' }) })]);
    expect(sent.map((s) => s.msg.body)).toEqual(['New message']);
    sent.length = 0;
    await send(ann.cookie, 'POST', '/api/cards/p1/comments', { body: 'Secret comment' });
    expect(sent.map((s) => s.msg.body)).toEqual(['New comment']);

    // Hidden space sends neutral title/body/url/tag with no vaultId leak.
    sent.length = 0;
    t.db.raw.exec(`UPDATE vault_members SET hidden = 1 WHERE vault_id = '${family.id}' AND user_id = '${ben.user.id}'`);
    await t.push(ann.cookie, [rec(family.id, 'p2', { updated_at: startAt + 1000, payload: notePayload('Hidden note', { id: ann.user.id, name: 'Ann' }) })]);
    expect(sent).toHaveLength(1);
    expect(sent[0].msg).toMatchObject({ title: 'Notes', body: 'New message', url: '/vaults/hidden', tag: 'chat:private' });

    // Disguised space sends cover name & preview without sender identity.
    sent.length = 0;
    t.db.raw.exec(
      `UPDATE vault_members SET hidden = 0, locked_display = '{"style":"disguise","name":"Groceries","preview":"Milk"}' WHERE vault_id = '${family.id}' AND user_id = '${ben.user.id}'`,
    );
    await t.push(ann.cookie, [rec(family.id, 'p3', { updated_at: startAt + 2000, payload: notePayload('Real secret', { id: ann.user.id, name: 'Ann' }) })]);
    expect(sent).toHaveLength(1);
    expect(sent[0].msg).toMatchObject({ title: 'Groceries', body: 'Milk' });
    expect(sent[0].msg.title).not.toContain('Ann');
  });

  it('never sends comment push snippets to Workers AI when cloud_translate is disabled on the space', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    let aiCalls = 0;
    const sendPush: SendPush = async (target, message) => {
      if (!(message instanceof Uint8Array)) sent.push({ endpoint: target.endpoint, msg: message as PushMessage });
      return 'sent';
    };
    const startAt = new Date('2026-12-03T12:00:00Z').getTime();
    const t = setup({
      sendPush,
      startAt,
      ai: {
        run: async () => {
          aiCalls++;
          return { response: JSON.stringify({ from: 'ja', pieces: ['Translated secret'] }) };
        },
      },
    });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);
    await send(ben.cookie, 'PUT', '/api/push/subscription', {
      endpoint: 'https://push.example/ben',
      keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
      timeZone: 'UTC',
      locale: 'en-US',
      remindAt: '09:00',
      lead: 0,
    });
    const noCloud = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Private AI Off' })).json()) as { id: string };
    await send(ann.cookie, 'PATCH', `/api/vaults/${noCloud.id}`, { cloud_translate: false });
    await send(ann.cookie, 'POST', `/api/vaults/${noCloud.id}/members`, { email: ben.user.email, role: 'editor' });
    await t.db
      .prepare(`INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES (?, 'translate', ?, ?, ?)`)
      .bind(ben.user.id, noCloud.id, JSON.stringify({ enabled: true, to: 'en' }), startAt)
      .run();
    await t.push(ann.cookie, [rec(noCloud.id, 'c-nocloud', { updated_at: startAt, payload: notePayload('Hello', { id: ann.user.id, name: 'Ann' }) })]);
    sent.length = 0;
    aiCalls = 0;

    await send(ann.cookie, 'POST', '/api/cards/c-nocloud/comments', { body: '秘密のコメント' });
    expect(aiCalls).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.body).toBe('秘密のコメント');
  });
});
