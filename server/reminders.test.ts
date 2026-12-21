import { describe, expect, it } from 'vitest';
import type { CardPayload } from '../src/domain/types';
import { fireAt, localInstant, notification, reminderOf, sendReminders } from './reminders';
import { rec, setup } from './testHarness';
import { b64url, type PushTarget } from './webpush';

const todo = (over: Partial<CardPayload> & Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'todo', title: 'Pay rent', content: { type: 'doc' }, tags: [], status: 'open', due: '2026-11-20', completedAt: null, createdAt: 1, ...over });

const subscription = (endpoint = 'https://push.example.com/a') => ({ endpoint, keys: { p256dh: 'BKey', auth: 'auth' }, timeZone: 'Asia/Taipei', locale: 'en-US', remindAt: '08:30', lead: 10 });

describe('when a reminder goes off', () => {
  it('reads a local date and time in the browser’s time zone, across a clock change', () => {
    expect(new Date(localInstant('2026-11-20', '09:00', 'Asia/Taipei')).toISOString()).toBe('2026-11-20T01:00:00.000Z');
    expect(new Date(localInstant('2026-11-20', '09:00', 'America/New_York')).toISOString()).toBe('2026-11-20T14:00:00.000Z');
    expect(new Date(localInstant('2026-07-20', '09:00', 'America/New_York')).toISOString()).toBe('2026-07-20T13:00:00.000Z');
    expect(new Date(localInstant('2026-11-01', '01:30', 'America/New_York')).toISOString()).toMatch(/^2026-11-01T0[56]:30/);
  });

  it('is the due time less the lead, or for a date alone, the time picked for those', () => {
    const sub = { time_zone: 'UTC', remind_at: '08:30', lead_minutes: 10 };
    expect(new Date(fireAt({ title: 'A', due: '2026-11-20', due_time: '15:00' }, sub)).toISOString()).toBe('2026-11-20T14:50:00.000Z');
    expect(new Date(fireAt({ title: 'A', due: '2026-11-20', due_time: null }, sub)).toISOString()).toBe('2026-11-20T08:30:00.000Z');
  });

  it('is only for an open todo with a due date, not waiting, archived or a template', () => {
    const base = JSON.parse(todo()) as CardPayload;
    expect(reminderOf(base)).toEqual({ title: 'Pay rent', due: '2026-11-20', due_time: null });
    expect(reminderOf({ ...base, dueTime: '15:00' } as CardPayload)?.due_time).toBe('15:00');
    for (const over of [{ status: 'done' }, { waiting: true }, { archived: true }, { template: true }, { due: null }, { type: 'note' }]) expect(reminderOf({ ...base, ...over } as CardPayload)).toBeNull();
  });

  it('says when it’s due, in the browser’s language', () => {
    expect(notification('c1', { title: 'Pay rent', due: '2026-11-20', due_time: '15:00' }, { locale: 'en-US', time_zone: 'UTC' })).toEqual({ title: 'Pay rent', body: 'Due at 3:00 PM', url: '/journal/c1', tag: 'due:c1' });
    expect(notification('c1', { title: 'Pay rent', due: '2026-11-20', due_time: null }, { locale: 'en-US', time_zone: 'UTC' }).body).toBe('Due today');
  });
});

describe('reminders on the server', () => {
  it('keeps a note of open todos as they’re pushed, and lets them go when done or encrypted', async () => {
    const { db, signIn, push } = setup();
    const ann = await signIn('ann');
    const rows = async () => (await db.prepare(`SELECT card_id, due, due_time FROM reminders`).all<{ card_id: string; due: string; due_time: string | null }>()).results;
    await push(ann.cookie, [rec(ann.vault, 't1', { payload: todo({ dueTime: '15:00' }) }), rec(ann.vault, 'n1')]);
    expect(await rows()).toEqual([{ card_id: 't1', due: '2026-11-20', due_time: '15:00' }]);
    await push(ann.cookie, [rec(ann.vault, 't1', { seq: 1, updated_at: 200, payload: todo({ status: 'done' }) })]);
    expect(await rows()).toEqual([]);
    await push(ann.cookie, [rec(ann.vault, 't2', { payload: 'e1:sealed' })]);
    expect(await rows()).toEqual([]);
  });

  it('takes a browser’s subscription, its settings checked, and lets it go', async () => {
    const { db, signIn, call } = setup();
    const ann = await signIn('ann');
    expect(await (await call('/api/push/key', {}, ann.cookie)).json()).toEqual({ key: null });
    const put = (body: unknown) => call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(body) }, ann.cookie);
    expect((await put({ ...subscription(), endpoint: 'http://insecure.example' })).status).toBe(400);
    expect((await put({ ...subscription(), endpoint: 'https://127.0.0.1/push' })).status).toBe(400);
    expect((await put({ ...subscription(), endpoint: 'https://169.254.169.254/latest' })).status).toBe(400);
    expect((await put({ ...subscription(), endpoint: 'https://user:pass@push.example.com/a' })).status).toBe(400);
    expect((await put({ ...subscription(), endpoint: 'https://push.example.com:8443/a' })).status).toBe(400);
    expect((await put({ ...subscription(), timeZone: 'Mars/Base', lead: 7 })).status).toBe(200);
    const row = await db.prepare(`SELECT time_zone, remind_at, lead_minutes FROM push_subscriptions`).first();
    expect(row).toEqual({ time_zone: 'UTC', remind_at: '08:30', lead_minutes: 0 });
    await put(subscription());
    expect(await db.prepare(`SELECT time_zone, lead_minutes FROM push_subscriptions`).all()).toEqual({ results: [{ time_zone: 'Asia/Taipei', lead_minutes: 10 }] });
    await call('/api/push/subscription', { method: 'DELETE', body: JSON.stringify({ endpoint: subscription().endpoint }) }, ann.cookie);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions`).first<{ n: number }>())!.n).toBe(0);
    expect((await call('/api/push/test', { method: 'POST' }, ann.cookie)).status).toBe(503);
  });

  it('sends each due reminder once to the browsers of those who can change it, and forgets a browser that’s gone', async () => {
    const { db, signIn, call, push } = setup();
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const cat = await signIn('cat');
    await call(`/api/vaults/${ann.vault}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    await call(`/api/vaults/${ann.vault}/members`, { method: 'POST', body: JSON.stringify({ email: 'cat@example.com', role: 'viewer' }) }, ann.cookie);
    for (const [who, endpoint] of [
      [ann, 'https://push.example.com/ann'],
      [ben, 'https://push.example.com/ben'],
      [cat, 'https://push.example.com/cat'],
    ] as const) {
      await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription(endpoint), timeZone: 'UTC', lead: 0 }) }, who.cookie);
    }
    await push(ann.cookie, [rec(ann.vault, 't1', { payload: todo({ title: 'Call the bank', dueTime: '15:00' }) }), rec(ann.vault, 't2', { payload: todo({ due: '2026-11-21' }) })]);

    const sent: [string, unknown][] = [];
    let outcome: 'sent' | 'gone' = 'sent';
    const send = async (target: PushTarget, message: unknown) => (sent.push([target.endpoint, message]), outcome);
    const at = (iso: string) => Date.parse(iso);

    expect(await sendReminders(db, send, at('2026-11-20T14:59:00Z'))).toBe(0);
    expect(await sendReminders(db, send, at('2026-11-20T15:02:00Z'))).toBe(2);
    expect(sent.map(([to]) => to).sort()).toEqual(['https://push.example.com/ann', 'https://push.example.com/ben']);
    expect(sent[0][1]).toMatchObject({ title: 'Call the bank', url: '/journal/t1' });
    // Not again; and a reminder hours late isn't sent at all.
    expect(await sendReminders(db, send, at('2026-11-20T15:07:00Z'))).toBe(0);
    expect(await sendReminders(db, send, at('2026-11-21T20:00:00Z'))).toBe(0);
    // A new due date reminds again; a browser gone for good is forgotten.
    await push(ann.cookie, [rec(ann.vault, 't1', { seq: 1, updated_at: 200, payload: todo({ title: 'Call the bank', due: '2026-11-22', dueTime: '09:00' }) })]);
    outcome = 'gone';
    expect(await sendReminders(db, send, at('2026-11-22T09:01:00Z'))).toBe(0);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions`).first<{ n: number }>())!.n).toBe(1);
  });

  it('keeps the reminders a device sealed for an encrypted vault, and sends them as they are', async () => {
    const { db, signIn, call, push } = setup();
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
    const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };
    const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
    const diary = await json<{ id: string }>(call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Diary', pin, encryption }) }, ann.cookie));
    await push(ann.cookie, [rec(diary.id, 's1', { payload: 'e1:sealed' })]);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/ann')) }, ann.cookie);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/ben')) }, ben.cookie);

    const { subscriptions } = await json<{ subscriptions: { id: string; p256dh: string; time_zone: string; lead_minutes: number }[] }>(call('/api/push/subscriptions', {}, ann.cookie));
    expect(subscriptions).toEqual([expect.objectContaining({ p256dh: 'BKey', auth: 'auth', time_zone: 'Asia/Taipei', locale: 'en-US', remind_at: '08:30', lead_minutes: 10 })]);
    const mine = subscriptions[0].id;
    const bens = (await db.prepare(`SELECT id FROM push_subscriptions WHERE user_id = ?`).bind(ben.user.id).first<{ id: string }>())!.id;

    const fire = Date.parse('2026-11-20T07:00:00Z');
    const body = b64url.encode(new Uint8Array([1, 2, 3, 4]));
    const put = (vault: string, reminders: unknown, cookie = ann.cookie) => call(`/api/vaults/${vault}/sealed-reminders`, { method: 'PUT', body: JSON.stringify({ reminders }) }, cookie);
    // Only for an encrypted vault, by someone who can change it, in a shape that's sealed reminders.
    expect((await put(ann.vault, [])).status).toBe(400);
    expect((await put(diary.id, [], ben.cookie)).status).toBe(404);
    expect((await put(diary.id, [{ card_id: 's1', subscription_id: mine, fire_at: 'soon', body }])).status).toBe(400);
    // A card that isn't in the vault, or someone else's browser, is left out.
    const kept = await json<{ kept: number }>(
      put(diary.id, [
        { card_id: 's1', subscription_id: mine, fire_at: fire, body },
        { card_id: 'elsewhere', subscription_id: mine, fire_at: fire, body },
        { card_id: 's1', subscription_id: bens, fire_at: fire, body },
      ]),
    );
    expect(kept).toEqual({ kept: 1 });

    const sent: [string, unknown][] = [];
    const send = async (target: PushTarget, message: unknown) => (sent.push([target.endpoint, message]), 'sent' as const);
    expect(await sendReminders(db, send, fire - 60_000)).toBe(0);
    expect(await sendReminders(db, send, fire + 60_000)).toBe(1);
    expect(sent).toEqual([['https://push.example.com/ann', new Uint8Array([1, 2, 3, 4])]]);
    expect(await sendReminders(db, send, fire + 120_000)).toBe(0);

    // Replaced as a whole; and gone once the card is.
    const count = async () => (await db.prepare(`SELECT COUNT(*) AS n FROM sealed_reminders`).first<{ n: number }>())!.n;
    await put(diary.id, [{ card_id: 's1', subscription_id: mine, fire_at: fire + 86_400_000, body }]);
    expect(await count()).toBe(1);
    await put(diary.id, []);
    expect(await count()).toBe(0);
    await put(diary.id, [{ card_id: 's1', subscription_id: mine, fire_at: fire + 86_400_000, body }]);
    await push(ann.cookie, [rec(diary.id, 's1', { seq: 1, updated_at: 200, deleted: true, payload: 'e1:sealed' })]);
    expect(await count()).toBe(0);
  });

  it('masks reminder titles in PIN-locked spaces and clears stale sealed reminders when a shared browser changes account', async () => {
    const { db, signIn, call, push } = setup();
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
    const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };
    const locked = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Health', pin }) }, ann.cookie)).json()) as { id: string };
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription('https://push.example.com/shared'), timeZone: 'UTC', lead: 0 }) }, ann.cookie);
    await push(ann.cookie, [rec(locked.id, 't-pin', { payload: todo({ title: 'Doctor appointment', dueTime: '15:00' }) })]);

    const sent: unknown[] = [];
    await sendReminders(db, async (_target, message) => (sent.push(message), 'sent'), Date.parse('2026-11-20T15:01:00Z'));
    expect(sent).toEqual([expect.objectContaining({ title: 'Private reminder', url: '/journal/t-pin' })]);

    // Switching the same browser endpoint to Ben clears Ann's sealed reminders on that subscription.
    const diary = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Diary', pin, encryption }) }, ann.cookie)).json()) as { id: string };
    await push(ann.cookie, [rec(diary.id, 's1', { payload: 'e1:sealed' })]);
    const subId = (await db.prepare(`SELECT id FROM push_subscriptions WHERE user_id = ?`).bind(ann.user.id).first<{ id: string }>())!.id;
    await call(`/api/vaults/${diary.id}/sealed-reminders`, { method: 'PUT', body: JSON.stringify({ reminders: [{ card_id: 's1', subscription_id: subId, fire_at: Date.parse('2026-11-20T07:00:00Z'), body: b64url.encode(new Uint8Array([1, 2])) }] }) }, ann.cookie);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM sealed_reminders`).first<{ n: number }>())!.n).toBe(1);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription('https://push.example.com/shared'), timeZone: 'UTC', lead: 0 }) }, ben.cookie);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM sealed_reminders`).first<{ n: number }>())!.n).toBe(0);
  });

  it('redacts hidden/disguised PIN reminders and excludes non-admin editors in onlyAdminsPost spaces', async () => {
    const { db, signIn, call, push } = setup();
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription('https://push.example.com/ann'), timeZone: 'UTC', lead: 0 }) }, ann.cookie);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription('https://push.example.com/ben'), timeZone: 'UTC', lead: 0 }) }, ben.cookie);

    const hidden = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Hidden', pin, hidden: true }) }, ann.cookie)).json()) as { id: string };
    const disguised = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Secret', pin }) }, ann.cookie)).json()) as { id: string };
    await db
      .prepare(`UPDATE vaults SET locked_display = ? WHERE id = ?`)
      .bind(JSON.stringify({ style: 'disguise', name: 'Groceries', preview: 'Check list' }), disguised.id)
      .run();
    const adminOnly = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Announce', chat: { onlyAdminsPost: true } }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${adminOnly.id}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);

    await push(ann.cookie, [
      rec(hidden.id, 't-hid', { payload: todo({ title: 'Secret hidden task', dueTime: '15:00' }) }),
      rec(disguised.id, 't-dis', { payload: todo({ title: 'Secret disguised task', dueTime: '15:00' }) }),
      rec(adminOnly.id, 't-adm', { payload: todo({ title: 'Admin announcement', dueTime: '15:00' }) }),
    ]);

    const sent: { endpoint: string; msg: unknown }[] = [];
    await sendReminders(db, async (target, message) => (sent.push({ endpoint: target.endpoint, msg: message }), 'sent'), Date.parse('2026-11-20T15:01:00Z'));

    // Hidden space masks title, body, url, and tag (no card_id or dueTime leak).
    expect(sent.map((s) => s.msg)).toContainEqual({ title: 'Notes', body: 'Reminder', url: '/vaults/hidden', tag: 'due:private' });
    // Disguised space uses disguised name and preview.
    expect(sent.map((s) => s.msg)).toContainEqual({ title: 'Groceries', body: 'Check list', url: '/journal', tag: 'due:private' });
    // Non-admin editor Ben in onlyAdminsPost space receives no push, while owner Ann does.
    expect(sent.filter((s) => s.endpoint === 'https://push.example.com/ben')).toEqual([]);
    expect(sent.some((s) => s.endpoint === 'https://push.example.com/ann' && (s.msg as { title?: string }).title === 'Admin announcement')).toBe(true);
  });

  it('never reminds on view-once todos or expired disappearing cards', async () => {
    const { db, signIn, call, push } = setup();
    const ann = await signIn('ann');
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ ...subscription('https://push.example.com/ann-ephem'), timeZone: 'UTC', lead: 0 }) }, ann.cookie);
    const fireMs = Date.parse('2026-11-20T15:01:00Z');
    await push(ann.cookie, [
      rec(ann.vault, 't-vo', { payload: JSON.stringify({ type: 'todo', title: 'Secret VO todo', status: 'open', due: '2026-11-20', dueTime: '15:00', viewOnce: true, content: { type: 'doc', content: [] }, tags: [], createdAt: 1 }) }),
      rec(ann.vault, 't-exp', { expires_at: fireMs - 10_000, payload: JSON.stringify({ type: 'todo', title: 'Expired todo', status: 'open', due: '2026-11-20', dueTime: '15:00', expiresAt: fireMs - 10_000, content: { type: 'doc', content: [] }, tags: [], createdAt: 1 }) }),
    ]);
    // viewOnce todo is never even indexed into reminders.
    expect(await db.prepare(`SELECT 1 FROM reminders WHERE card_id = 't-vo'`).first()).toBeNull();
    // Expired disappearing todo is skipped by sendReminders even before cron prunes it.
    const sent: unknown[] = [];
    await sendReminders(db, async (_target, message) => (sent.push(message), 'sent'), fireMs);
    expect(sent).toEqual([]);
  });
});
