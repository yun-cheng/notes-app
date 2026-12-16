import { describe, expect, it } from 'vitest';
import type { EntryReminderItem, EntryRemindersResponse, ScheduledCardItem } from '../src/sync/protocol';
import { deliverDueScheduledCards, sendEntryReminders } from './entryReminders';
import { rec, setup } from './testHarness';
import type { PushTarget } from './webpush';

const notePayload = (title = 'Call dentist', text = 'At 3pm') =>
  JSON.stringify({
    type: 'note',
    title,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    tags: [],
    createdAt: 1000,
  });

const subscription = (endpoint: string) => ({
  endpoint,
  keys: { p256dh: 'BKey', auth: 'auth' },
  timeZone: 'UTC',
  locale: 'en-US',
  remindAt: '09:00',
  lead: 0,
});

describe('entry reminders and scheduled send on the server', () => {
  it('supports personal (me) and shared (everyone) reminders on any entry with role enforcement and push delivery', async () => {
    let clock = 1_700_000_000_000;
    const pushed: { endpoint: string; body: unknown }[] = [];
    const sendPush = async (target: PushTarget, body: unknown) => {
      pushed.push({ endpoint: target.endpoint, body });
      return 'sent' as const;
    };
    const { db, signIn, push, call, advance } = setup({ startAt: clock, sendPush });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    // Create shared space owned by Ann, add Bob as viewer.
    const createVaultRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team' }) }, ann.cookie);
    const team = (await createVaultRes.json()) as { id: string };
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'viewer' }) }, ann.cookie);

    // Subscribe both users to push.
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/ann')) }, ann.cookie);
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/bob')) }, bob.cookie);

    // Ann posts an entry in Team.
    await push(ann.cookie, [rec(team.id, 'card-1', { payload: notePayload('Launch checklist', 'Ship Friday') })]);

    // Bob (viewer) CANNOT remind everyone, but CAN set a personal reminder on Ann's message.
    const bobEveryone = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'card-1', vaultId: team.id, remindAt: clock + 600_000, scope: 'everyone' }) },
      bob.cookie,
    );
    expect(bobEveryone.status).toBe(403);

    const bobMe = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'card-1', vaultId: team.id, remindAt: clock + 600_000, scope: 'me' }) },
      bob.cookie,
    );
    expect(bobMe.status).toBe(201);
    const { reminder: bobRem } = (await bobMe.json()) as { reminder: EntryReminderItem };
    expect(bobRem.scope).toBe('me');
    expect(bobRem.title).toBe('Launch checklist');

    // Ann (owner) sets an `everyone` reminder on the same entry.
    const annAll = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'card-1', vaultId: team.id, remindAt: clock + 1_200_000, scope: 'everyone' }) },
      ann.cookie,
    );
    expect(annAll.status).toBe(201);

    // Bob sees both his own `me` reminder and Ann's `everyone` reminder; Ann only sees `everyone`.
    const bobList = (await (await call('/api/entry-reminders', {}, bob.cookie)).json()) as EntryRemindersResponse;
    expect(bobList.reminders).toHaveLength(2);
    const annList = (await (await call('/api/entry-reminders', {}, ann.cookie)).json()) as EntryRemindersResponse;
    expect(annList.reminders).toHaveLength(1);
    expect(annList.reminders[0].scope).toBe('everyone');

    // Advance clock to Bob's reminder: only Bob gets pushed, and re-running doesn't duplicate.
    clock = advance(600_000);
    expect(await sendEntryReminders(db, sendPush, clock)).toBe(1);
    expect(await sendEntryReminders(db, sendPush, clock)).toBe(0);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].endpoint).toBe('https://push.example.com/bob');

    // Advance clock to Ann's `everyone` reminder: both Ann and Bob get pushed.
    clock = advance(600_000);
    expect(await sendEntryReminders(db, sendPush, clock)).toBe(2);
    expect(pushed.slice(1).map((p) => p.endpoint).sort()).toEqual([
      'https://push.example.com/ann',
      'https://push.example.com/bob',
    ]);
  });

  it('schedules messages, enforces E2EE payload rules, publishes on sendAt / send-now, and clears reminders on card delete', async () => {
    let clock = 1_700_000_000_000;
    const pushed: { endpoint: string; body: unknown }[] = [];
    const sendPush = async (target: PushTarget, body: unknown) => {
      pushed.push({ endpoint: target.endpoint, body });
      return 'sent' as const;
    };
    const { db, env, signIn, push, pull, call, advance } = setup({ startAt: clock, sendPush });
    const ann = await signIn('ann');
    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/ann')) }, ann.cookie);

    // Create a scheduled message with remind: true.
    const createRes = await call(
      '/api/scheduled-cards',
      {
        method: 'POST',
        body: JSON.stringify({
          vaultId: ann.vault,
          sendAt: clock + 300_000,
          payload: notePayload('Morning standup', 'Share updates'),
          remind: true,
          remindScope: 'me',
        }),
      },
      ann.cookie,
    );
    expect(createRes.status).toBe(201);
    const { scheduled } = (await createRes.json()) as { scheduled: ScheduledCardItem };

    // Create a second scheduled message and send it immediately via send-now.
    const secondRes = await call(
      '/api/scheduled-cards',
      {
        method: 'POST',
        body: JSON.stringify({
          vaultId: ann.vault,
          sendAt: clock + 900_000,
          payload: notePayload('Send immediately'),
        }),
      },
      ann.cookie,
    );
    const { scheduled: second } = (await secondRes.json()) as { scheduled: ScheduledCardItem };
    const nowRes = await call(`/api/scheduled-cards/${second.id}/send-now`, { method: 'POST' }, ann.cookie);
    expect(nowRes.status).toBe(200);

    // Before sendAt, first scheduled card is NOT in cards yet; second IS.
    let pulled = await pull(ann.cookie, 0);
    expect(pulled.records.map((r) => r.id)).toContain(second.id);
    expect(pulled.records.map((r) => r.id)).not.toContain(scheduled.id);

    // Advance clock to sendAt and deliver: publishes once + pushes reminder.
    clock = advance(300_000);
    expect(await deliverDueScheduledCards(db, env, sendPush, clock)).toBe(1);
    expect(await deliverDueScheduledCards(db, env, sendPush, clock)).toBe(0);
    pulled = await pull(ann.cookie, 0);
    const publishedRec = pulled.records.find((r) => r.id === scheduled.id);
    expect(publishedRec).toBeTruthy();
    expect(JSON.parse(publishedRec!.payload).createdAt).toBe(clock);
    expect(pushed.some((p) => (p.body as { title?: string }).title === 'Morning standup')).toBe(true);

    // Setting a reminder on a card then deleting the card cleans up the pending reminder.
    const remRes = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: second.id, vaultId: ann.vault, remindAt: clock + 600_000 }) },
      ann.cookie,
    );
    expect(remRes.status).toBe(201);
    const secondRec = pulled.records.find((r) => r.id === second.id)!;
    await push(ann.cookie, [rec(ann.vault, second.id, { deleted: true, updated_at: clock + 1, seq: secondRec.seq })]);
    const listAfterDelete = (await (await call('/api/entry-reminders', {}, ann.cookie)).json()) as EntryRemindersResponse;
    expect(listAfterDelete.reminders).toHaveLength(0);

    // Encrypted vault rejects plaintext scheduled payloads and never stores plaintext reminder titles.
    await db.prepare(`UPDATE vaults SET encryption = '{"v":1}' WHERE id = ?`).bind(ann.vault).run();
    const badEnc = await call(
      '/api/scheduled-cards',
      { method: 'POST', body: JSON.stringify({ vaultId: ann.vault, sendAt: clock + 300_000, payload: notePayload('Leak') }) },
      ann.cookie,
    );
    expect(badEnc.status).toBe(400);

    const encRem = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: scheduled.id, vaultId: ann.vault, remindAt: clock + 300_000, title: 'Secret text' }) },
      ann.cookie,
    );
    expect(encRem.status).toBe(201);
    const { reminder: storedEncRem } = (await encRem.json()) as { reminder: EntryReminderItem };
    expect(storedEncRem.title).toBe('');
  });
});
