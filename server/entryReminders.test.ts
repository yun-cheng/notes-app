import { describe, expect, it } from 'vitest';
import type { EntryReminderItem, EntryRemindersResponse, ScheduledCardItem } from '../src/sync/protocol';
import { deleteAccount } from './account';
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

  it('enforces member revocation, card moves, and anonymous alias masking', async () => {
    let clock = 1_700_000_000_000;
    const pushed: { endpoint: string; body: unknown }[] = [];
    const sendPush = async (target: PushTarget, body: unknown) => {
      pushed.push({ endpoint: target.endpoint, body });
      return 'sent' as const;
    };
    const { db, signIn, push, pull, call, advance } = setup({ startAt: clock, sendPush });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const team = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team' }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    // Give Ann an anonymous alias in Team.
    await db.prepare(`UPDATE vault_members SET alias = 'Fox', alias_id = 'alias-ann-fox' WHERE vault_id = ? AND user_id = ?`).bind(team.id, ann.user.id).run();

    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/bob')) }, bob.cookie);
    await push(ann.cookie, [
      rec(team.id, 'card-stay', { payload: notePayload('Stay here') }),
      rec(team.id, 'card-move', { payload: notePayload('Moving soon') }),
    ]);

    // Ann sets an `everyone` reminder; Bob should see Ann's alias_id, NOT Ann's real userId.
    await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'card-stay', vaultId: team.id, remindAt: clock + 600_000, scope: 'everyone' }) },
      ann.cookie,
    );
    const bobList = (await (await call(`/api/entry-reminders?vaultId=${team.id}`, {}, bob.cookie)).json()) as EntryRemindersResponse;
    expect(bobList.serverNow).toBe(clock);
    expect(bobList.reminders).toHaveLength(1);
    expect(bobList.reminders[0].userId).toBe('alias-ann-fox');

    // Bob sets a personal reminder on card-move and schedules a message in Team.
    await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'card-move', vaultId: team.id, remindAt: clock + 600_000, scope: 'me' }) },
      bob.cookie,
    );
    await call(
      '/api/scheduled-cards',
      { method: 'POST', body: JSON.stringify({ vaultId: team.id, sendAt: clock + 600_000, payload: notePayload('Bob sched') }) },
      bob.cookie,
    );

    // Moving card-move to Ann's private vault drops Bob's reminder on card-move.
    const pulled = await pull(ann.cookie, 0);
    const moveRec = pulled.records.find((r) => r.id === 'card-move')!;
    await push(ann.cookie, [rec(ann.vault, 'card-move', { payload: notePayload('Now private'), updated_at: clock + 1, seq: moveRec.seq })]);
    const bobAfterMove = (await (await call(`/api/entry-reminders?vaultId=${team.id}`, {}, bob.cookie)).json()) as EntryRemindersResponse;
    expect(bobAfterMove.reminders.some((r) => r.cardId === 'card-move')).toBe(false);

    // Removing Bob from Team purges his pending scheduled card and blocks him from seeing/receiving Team reminders.
    await call(`/api/vaults/${team.id}/members/${bob.user.id}`, { method: 'DELETE' }, ann.cookie);
    const bobAfterKick = (await (await call(`/api/entry-reminders?vaultId=${team.id}`, {}, bob.cookie)).json()) as EntryRemindersResponse;
    expect(bobAfterKick.reminders).toHaveLength(0);
    expect(bobAfterKick.scheduled).toHaveLength(0);

    clock = advance(600_000);
    await sendEntryReminders(db, sendPush, clock);
    expect(pushed.some((p) => p.endpoint === 'https://push.example.com/bob')).toBe(false);
  });

  it('rejects ID collisions, preserves scheduled cards under slow mode, and prevents PATCH/DELETE races', async () => {
    let clock = 1_700_000_000_000;
    const { db, env, signIn, push, call, advance } = setup({ startAt: clock });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const team = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'SlowSpace' }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${team.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    await call(`/api/vaults/${team.id}`, { method: 'PATCH', body: JSON.stringify({ chat: { slowModeSeconds: 60 } }) }, ann.cookie);

    await push(ann.cookie, [rec(team.id, 'existing-card-1', { payload: notePayload('Original') })]);

    // Scheduling with an existing card ID must return 409 and never overwrite it.
    const collide = await call(
      '/api/scheduled-cards',
      { method: 'POST', body: JSON.stringify({ id: 'existing-card-1', vaultId: team.id, sendAt: clock + 120_000, payload: notePayload('Evil overwrite') }) },
      ann.cookie,
    );
    expect(collide.status).toBe(409);

    // Bob posts once (triggering his 60s slow-mode timer), then schedules a message for +10s.
    await push(bob.cookie, [rec(team.id, 'bob-first-post', { payload: notePayload('First') })]);
    const schedRes = await call(
      '/api/scheduled-cards',
      { method: 'POST', body: JSON.stringify({ vaultId: team.id, sendAt: clock + 10_000, payload: notePayload('Second') }) },
      bob.cookie,
    );
    expect(schedRes.status).toBe(201);
    const { scheduled } = (await schedRes.json()) as { scheduled: ScheduledCardItem };

    // Clicking Send now during slow mode returns 429 and keeps the scheduled card intact!
    const earlySend = await call(`/api/scheduled-cards/${scheduled.id}/send-now`, { method: 'POST' }, bob.cookie);
    expect(earlySend.status).toBe(429);

    // Cron at +10s defers the scheduled card instead of silently dropping it.
    clock = advance(10_000);
    expect(await deliverDueScheduledCards(db, env, null, clock)).toBe(0);
    const stillPending = (await (await call('/api/entry-reminders', {}, bob.cookie)).json()) as EntryRemindersResponse;
    expect(stillPending.scheduled).toHaveLength(1);
    expect(stillPending.scheduled[0].sendAt).toBeGreaterThan(clock);

    // Once slow mode expires (+60s), cron publishes it cleanly; PATCH/DELETE afterward return 404.
    clock = advance(60_000);
    expect(await deliverDueScheduledCards(db, env, null, clock)).toBe(1);
    expect((await call(`/api/scheduled-cards/${scheduled.id}`, { method: 'PATCH', body: JSON.stringify({ sendAt: clock + 60_000 }) }, bob.cookie)).status).toBe(404);
    expect((await call(`/api/scheduled-cards/${scheduled.id}`, { method: 'DELETE' }, bob.cookie)).status).toBe(404);

    // PATCH on an already-sent reminder cannot resurrect it.
    const remRes = await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'existing-card-1', vaultId: team.id, remindAt: clock + 5_000, scope: 'everyone' }) },
      ann.cookie,
    );
    const { reminder } = (await remRes.json()) as { reminder: EntryReminderItem };
    // Non-creator Bob cannot convert Ann's `everyone` reminder to `me`.
    expect((await call(`/api/entry-reminders/${reminder.id}`, { method: 'PATCH', body: JSON.stringify({ scope: 'me' }) }, bob.cookie)).status).toBe(403);
    // Deliver via foreground trigger, then verify PATCH cannot resurrect it.
    clock = advance(5_000);
    await call('/api/entry-reminders/deliver-due', { method: 'POST' }, ann.cookie);
    expect((await call(`/api/entry-reminders/${reminder.id}`, { method: 'PATCH', body: JSON.stringify({ remindAt: clock + 60_000 }) }, ann.cookie)).status).toBe(404);
  });

  it('redacts hidden/disguised pushes, retries transient push failures, and cleans up on E2EE toggle & account delete', async () => {
    let clock = 1_700_000_000_000;
    let shouldFail = true;
    const pushed: { endpoint: string; body: { title: string; body: string; url: string; tag: string } }[] = [];
    const sendPush = async (target: PushTarget, body: unknown) => {
      if (shouldFail) return 'failed' as const;
      pushed.push({ endpoint: target.endpoint, body: body as { title: string; body: string; url: string; tag: string } });
      return 'sent' as const;
    };
    const { db, signIn, push, call, advance } = setup({ startAt: clock, sendPush });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    await call('/api/push/subscription', { method: 'PUT', body: JSON.stringify(subscription('https://push.example.com/ann')) }, ann.cookie);

    // Configure Ann's vault as PIN-locked + disguised.
    await db
      .prepare(`UPDATE vaults SET lock = 'pin', locked_display = ? WHERE id = ?`)
      .bind(JSON.stringify({ style: 'disguise', name: 'Groceries', preview: 'Check list' }), ann.vault)
      .run();
    await push(ann.cookie, [rec(ann.vault, 'secret-1', { payload: notePayload('Top secret') })]);
    await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'secret-1', vaultId: ann.vault, remindAt: clock + 60_000 }) },
      ann.cookie,
    );

    // First cron attempt fails transiently -> unclaimed, retried on next tick and delivered with disguise redaction!
    clock = advance(60_000);
    expect(await sendEntryReminders(db, sendPush, clock)).toBe(0);
    shouldFail = false;
    clock = advance(5_000);
    expect(await sendEntryReminders(db, sendPush, clock)).toBe(1);
    expect(pushed[0].body).toEqual({
      title: 'Groceries',
      body: 'Check list',
      url: '/journal',
      tag: 'erem:private',
    });

    // Account deletion cleans up reminders & scheduled cards left in another user's shared space.
    const shared = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Shared' }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    await push(ann.cookie, [rec(shared.id, 'shared-1', { payload: notePayload('Shared note') })]);
    await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'shared-1', vaultId: shared.id, remindAt: clock + 300_000, scope: 'everyone' }) },
      bob.cookie,
    );
    await call(
      '/api/scheduled-cards',
      { method: 'POST', body: JSON.stringify({ vaultId: shared.id, sendAt: clock + 300_000, payload: notePayload('Bob later') }) },
      bob.cookie,
    );
    await deleteAccount(db, null, bob.user.id);
    const annAfterBobDelete = (await (await call(`/api/entry-reminders?vaultId=${shared.id}`, {}, ann.cookie)).json()) as EntryRemindersResponse;
    expect(annAfterBobDelete.reminders).toHaveLength(0);
    const orphanedSched = await db.prepare(`SELECT COUNT(*) AS n FROM scheduled_cards WHERE user_id = ?`).bind(bob.user.id).first<{ n: number }>();
    expect(orphanedSched?.n).toBe(0);
  });

  it('updates user_id on PATCH of shared reminders in anonymous spaces and rejects malformed scheduled payloads', async () => {
    let clock = 1_700_000_000_000;
    const { db, signIn, push, call, advance } = setup({ startAt: clock });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const anon = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Anon', chat: { anonymous: true } }) }, ann.cookie)).json()) as { id: string };
    await call(`/api/vaults/${anon.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) }, ann.cookie);
    await push(ann.cookie, [rec(anon.id, 'anon-card-1', { payload: notePayload('Hello anon') })]);

    // Ann creates a shared reminder; Bob reschedules it: PATCH must NOT return Ann's raw user_id, and must assign ownership to Bob.
    const created = (await (await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: 'anon-card-1', vaultId: anon.id, remindAt: clock + 60_000, scope: 'everyone' }) },
      ann.cookie,
    )).json()) as { reminder: EntryReminderItem };
    const patched = (await (await call(
      `/api/entry-reminders/${created.reminder.id}`,
      { method: 'PATCH', body: JSON.stringify({ remindAt: clock + 120_000 }) },
      bob.cookie,
    )).json()) as { reminder: EntryReminderItem };
    expect(patched.reminder.userId).toBe(bob.user.id);
    expect(patched.reminder.userId).not.toBe(ann.user.id);

    // Malformed plaintext payloads are rejected with 400 on POST and PATCH /scheduled-cards.
    for (const bad of ['123', '{}', '[]', JSON.stringify({ type: 'tag', title: 'NotACard', tags: [], content: { type: 'doc', content: [] } }), JSON.stringify({ type: 'note' })]) {
      const res = await call('/api/scheduled-cards', { method: 'POST', body: JSON.stringify({ vaultId: ann.vault, sendAt: clock + 60_000, payload: bad }) }, ann.cookie);
      expect(res.status).toBe(400);
    }
    const goodRes = await call('/api/scheduled-cards', { method: 'POST', body: JSON.stringify({ vaultId: ann.vault, sendAt: clock + 60_000, payload: notePayload('Valid') }) }, ann.cookie);
    expect(goodRes.status).toBe(201);
    const { scheduled } = (await goodRes.json()) as { scheduled: { id: string } };
    expect((await call(`/api/scheduled-cards/${scheduled.id}`, { method: 'PATCH', body: JSON.stringify({ payload: '{}' }) }, ann.cookie)).status).toBe(400);
    clock = advance(1_000);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM scheduled_cards WHERE id = ?`).bind(scheduled.id).first<{ n: number }>()).toEqual({ n: 1 });
  });

  it('rejects view-once and expired cards on POST /entry-reminders and discards expired/view-once reminders on list and delivery', async () => {
    const startAt = Date.parse('2026-12-10T10:00:00Z');
    const { db, signIn, call, push } = setup({ startAt });
    const ann = await signIn('ann');
    await call(
      '/api/push/subscription',
      { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example/ann-er', keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) }, timeZone: 'UTC', locale: 'en-US', remindAt: '09:00', lead: 0 }) },
      ann.cookie,
    );
    await push(ann.cookie, [
      rec(ann.vault, 'c-vo-er', { payload: JSON.stringify({ type: 'note', title: 'Secret VO', viewOnce: true, tags: [], createdAt: startAt, content: { type: 'doc', content: [] } }) }),
      rec(ann.vault, 'c-exp-er', { expires_at: startAt + 30_000, payload: JSON.stringify({ type: 'note', title: 'Soon gone', expiresAt: startAt + 30_000, tags: [], createdAt: startAt, content: { type: 'doc', content: [] } }) }),
    ]);

    // View-once card cannot have a reminder created (400 for authorized reader, 404 for unauthorized user to avoid existence oracle).
    const bob = await signIn('bob');
    expect(
      (await call('/api/entry-reminders', { method: 'POST', body: JSON.stringify({ cardId: 'c-vo-er', vaultId: ann.vault, remindAt: startAt + 60_000 }) }, bob.cookie)).status,
    ).toBe(404);
    expect(
      (await call('/api/entry-reminders', { method: 'POST', body: JSON.stringify({ cardId: 'c-vo-er', vaultId: ann.vault, remindAt: startAt + 60_000 }) }, ann.cookie)).status,
    ).toBe(400);

    // Reminder created BEFORE c-exp-er expires succeeds, then is skipped once c-exp-er expires.
    expect(
      (await call('/api/entry-reminders', { method: 'POST', body: JSON.stringify({ cardId: 'c-exp-er', vaultId: ann.vault, remindAt: startAt + 60_000 }) }, ann.cookie)).status,
    ).toBe(201);

    const sent: unknown[] = [];
    await sendEntryReminders(db, async (_target, msg) => (sent.push(msg), 'sent'), startAt + 65_000);
    expect(sent).toEqual([]);
  });
});
