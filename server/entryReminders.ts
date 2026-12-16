import type { Hono } from 'hono';
import { cardPayloadTitle } from '../src/domain/entryReminders';
import { parsePayload } from '../src/domain/payload';
import { LATE } from '../src/domain/reminders';
import type { CardRecord } from '../src/domain/types';
import {
  MAX_PAYLOAD_BYTES,
  type EntryReminderItem,
  type EntryReminderScope,
  type EntryRemindersResponse,
  type ScheduledCardItem,
} from '../src/sync/protocol';
import { allows, cardAccess, SHARED_WITH, writableVault } from './access';
import { notifyNewMessages } from './chatNotify';
import type { AppEnv, Bindings, Database } from './db';
import { pushSubject, vapidKeys } from './reminders';
import { pushRecords } from './sync';
import { webPushSender, type PushTarget, type SendPush } from './webpush';

/**
 * Telegram-style per-entry reminders (`entry_reminders`) and scheduled messages (`scheduled_cards`).
 *
 * - Any space member with read access can set a personal reminder (`scope: 'me'`) on any entry, including other
 *   people's messages in shared or Telegram-linked chats, without mutating the card itself.
 * - Writers in a shared space can also set a reminder for `everyone`, notifying all space members.
 * - Scheduled messages hold a draft card payload until `send_at`, then atomically publish it through `pushRecords`
 *   (so it gets a normal `seq`, version history, live SSE wake, and chat notifications).
 * - Encrypted spaces never store plaintext reminder titles on the server and require `e1:` ciphertext for scheduled
 *   card payloads; PIN-locked / hidden / disguised spaces redact notification titles to "Private reminder".
 */

const MAX_ACTIVE_REMINDERS_PER_USER = 200;
const MAX_ACTIVE_SCHEDULED_PER_USER = 100;
const MAX_TITLE_CHARS = 180;
/** Allow up to 10 years ahead and 1 minute of clock skew in the past when scheduling. */
const MAX_FUTURE_MS = 10 * 365 * 86_400_000;
const PAST_GRACE_MS = 60_000;

interface EntryReminderRow {
  id: string;
  card_id: string;
  vault_id: string;
  user_id: string;
  scope: EntryReminderScope;
  remind_at: number;
  title: string;
  created_at: number;
  updated_at: number;
}

interface ScheduledCardRow {
  id: string;
  vault_id: string;
  user_id: string;
  send_at: number;
  payload: string;
  remind: number;
  remind_scope: EntryReminderScope;
  created_at: number;
  updated_at: number;
}

const toReminderItem = (r: EntryReminderRow): EntryReminderItem => ({
  id: r.id,
  cardId: r.card_id,
  vaultId: r.vault_id,
  userId: r.user_id,
  scope: r.scope === 'everyone' ? 'everyone' : 'me',
  remindAt: r.remind_at,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toScheduledItem = (r: ScheduledCardRow): ScheduledCardItem => ({
  id: r.id,
  vaultId: r.vault_id,
  userId: r.user_id,
  sendAt: r.send_at,
  payload: r.payload,
  remind: r.remind !== 0,
  remindScope: r.remind_scope === 'everyone' ? 'everyone' : 'me',
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const isScope = (v: unknown): v is EntryReminderScope => v === 'me' || v === 'everyone';

const isValidFutureTime = (v: unknown, now: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= now - PAST_GRACE_MS && v <= now + MAX_FUTURE_MS;

function titleFromPayload(payload: string): string {
  if (!payload || payload.startsWith('e1:')) return '';
  try {
    const parsed = parsePayload(payload);
    const t = cardPayloadTitle(parsed);
    return (t || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
  } catch {
    return '';
  }
}

/** Stamps a plaintext scheduled card's createdAt/updatedAt to its real publish time; leaves E2EE payloads untouched. */
function stampScheduledPayload(payload: string, at: number): string {
  if (payload.startsWith('e1:')) return payload;
  try {
    const obj = JSON.parse(payload) as Record<string, unknown>;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return JSON.stringify({ ...obj, createdAt: at });
    }
  } catch {
    // Keep as-is.
  }
  return payload;
}

async function vaultPrivacyInfo(db: Database, vaultId: string) {
  return db
    .prepare(
      `SELECT id, name, (encryption IS NOT NULL) AS encrypted, lock, hidden, locked_display,
              (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = vaults.id) AS members
       FROM vaults WHERE id = ?`,
    )
    .bind(vaultId)
    .first<{
      id: string;
      name: string;
      encrypted: number;
      lock: string;
      hidden: number;
      locked_display: string | null;
      members: number;
    }>();
}

/** Removes pending entry reminders for deleted cards (called alongside `syncReminders`). */
export async function clearDeletedEntryReminders(db: Database, deletedCardIds: string[]): Promise<void> {
  if (!deletedCardIds.length) return;
  await db.batch(deletedCardIds.map((id) => db.prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND sent_at IS NULL`).bind(id)));
}

/** Sends a push notification to either one user (`me`) or every member of `vaultId` (`everyone`). */
async function pushToTargets(
  db: Database,
  send: SendPush | null,
  {
    vaultId,
    userId,
    scope,
    title,
    body,
    url,
    tag,
  }: {
    vaultId: string;
    userId: string;
    scope: EntryReminderScope;
    title: string;
    body: string;
    url: string;
    tag: string;
  },
): Promise<number> {
  if (!send) return 0;
  const { results: subs } =
    scope === 'everyone'
      ? await db
          .prepare(
            `SELECT s.id, s.endpoint, s.p256dh, s.auth, (v.encryption IS NOT NULL OR v.lock = 'pin' OR v.hidden = 1 OR vm.pin_hash IS NOT NULL) AS redact
             FROM vault_access a
             JOIN vaults v ON v.id = a.vault_id
             LEFT JOIN vault_members vm ON vm.vault_id = a.vault_id AND vm.user_id = a.user_id
             JOIN push_subscriptions s ON s.user_id = a.user_id
             WHERE a.vault_id = ?`,
          )
          .bind(vaultId)
          .all<PushTarget & { id: string; redact: number }>()
      : await db
          .prepare(
            `SELECT s.id, s.endpoint, s.p256dh, s.auth, (v.encryption IS NOT NULL OR v.lock = 'pin' OR v.hidden = 1 OR vm.pin_hash IS NOT NULL) AS redact
             FROM push_subscriptions s
             JOIN vaults v ON v.id = ?
             LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = s.user_id
             WHERE s.user_id = ?`,
          )
          .bind(vaultId, userId)
          .all<PushTarget & { id: string; redact: number }>();

  let sent = 0;
  const gone = new Set<string>();
  for (const sub of subs) {
    if (gone.has(sub.id)) continue;
    const payload = sub.redact
      ? { title: 'Private reminder', body: 'Open Notes to view.', url: '/journal', tag }
      : { title, body, url, tag };
    const outcome = await send(sub, payload);
    if (outcome === 'gone') {
      gone.add(sub.id);
      continue;
    }
    if (outcome === 'sent') sent++;
  }
  if (gone.size) {
    await db.batch([...gone].map((id) => db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(id)));
  }
  return sent;
}

/** Publishes one scheduled card atomically (safe under concurrent cron + client deliver-due). */
async function publishScheduledRow(
  db: Database,
  env: Bindings,
  row: ScheduledCardRow,
  now: number,
  send: SendPush | null,
): Promise<{ published: boolean; cardId?: string }> {
  const claimed = await db
    .prepare(`UPDATE scheduled_cards SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id`)
    .bind(now, now, row.id)
    .first<{ id: string }>();
  if (!claimed) return { published: false };

  const cardId = row.id;
  const payload = stampScheduledPayload(row.payload, now);
  const record: CardRecord = {
    id: cardId,
    vault_id: row.vault_id,
    updated_at: now,
    deleted: false,
    seq: 0,
    payload,
  };
  const sender =
    (await db.prepare(`SELECT id, name FROM users WHERE id = ?`).bind(row.user_id).first<{ id: string; name: string }>()) ??
    { id: row.user_id, name: 'Someone' };
  const onWritten = send
    ? (written: Parameters<typeof notifyNewMessages>[3]) => notifyNewMessages(db, env, sender, written, now, send).then(() => undefined)
    : undefined;
  const [res] = await pushRecords(db, row.user_id, [record], now, null, null, onWritten);
  if (res?.status !== 'ok') {
    // Permission lost or vault gone: leave marked sent so it doesn't loop forever.
    return { published: false };
  }
  if (row.remind && send) {
    const title = titleFromPayload(payload) || 'Scheduled reminder';
    await pushToTargets(db, send, {
      vaultId: row.vault_id,
      userId: row.user_id,
      scope: row.remind_scope === 'everyone' ? 'everyone' : 'me',
      title,
      body: 'Reminder',
      url: `/journal/${cardId}`,
      tag: `sched:${cardId}`,
    });
  }
  return { published: true, cardId };
}

/**
 * Publishes due scheduled cards (optionally scoped to one user when triggered on the exact minute by an open tab).
 */
export async function deliverDueScheduledCards(
  db: Database,
  env: Bindings,
  send: SendPush | null,
  now: number,
  onlyUserId?: string,
): Promise<number> {
  const { results } = onlyUserId
    ? await db
        .prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND user_id = ? AND send_at <= ? ORDER BY send_at LIMIT 50`)
        .bind(onlyUserId, now)
        .all<ScheduledCardRow>()
    : await db
        .prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND send_at <= ? ORDER BY send_at LIMIT 50`)
        .bind(now)
        .all<ScheduledCardRow>();
  let published = 0;
  for (const row of results) {
    const out = await publishScheduledRow(db, env, row, now, send);
    if (out.published) published++;
  }
  return published;
}

/**
 * Sends Web Push notifications for due per-entry reminders (`entry_reminders`).
 * When `onlyUserId` is passed (from an open client hitting exact-minute delivery), claims due reminders for that user
 * so the 5-minute cron doesn't send a duplicate push.
 */
export async function sendEntryReminders(
  db: Database,
  send: SendPush | null,
  now: number,
  onlyUserId?: string,
): Promise<number> {
  // Expire anything older than LATE so stale reminders never blast after long downtime.
  await db
    .prepare(
      onlyUserId
        ? `UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE sent_at IS NULL AND user_id = ? AND remind_at < ?`
        : `UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE sent_at IS NULL AND remind_at < ?`,
    )
    .bind(...(onlyUserId ? [now, now, onlyUserId, now - LATE] : [now, now, now - LATE]))
    .run();

  const { results } = onlyUserId
    ? await db
        .prepare(
          `SELECT r.*, c.deleted AS card_deleted, c.payload AS card_payload
           FROM entry_reminders r
           LEFT JOIN cards c ON c.id = r.card_id
           WHERE r.sent_at IS NULL AND r.remind_at <= ? AND r.remind_at >= ?
             AND (r.user_id = ? OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
           ORDER BY r.remind_at LIMIT 50`,
        )
        .bind(now, now - LATE, onlyUserId, onlyUserId)
        .all<EntryReminderRow & { card_deleted: number | null; card_payload: string | null }>()
    : await db
        .prepare(
          `SELECT r.*, c.deleted AS card_deleted, c.payload AS card_payload
           FROM entry_reminders r
           LEFT JOIN cards c ON c.id = r.card_id
           WHERE r.sent_at IS NULL AND r.remind_at <= ? AND r.remind_at >= ?
           ORDER BY r.remind_at LIMIT 50`,
        )
        .bind(now, now - LATE)
        .all<EntryReminderRow & { card_deleted: number | null; card_payload: string | null }>();

  let sent = 0;
  for (const row of results) {
    // Only claim & send if not deleted.
    if (row.card_deleted === 1) {
      await db.prepare(`UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL`).bind(now, now, row.id).run();
      continue;
    }
    const claimed = await db
      .prepare(`UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id`)
      .bind(now, now, row.id)
      .first<{ id: string }>();
    if (!claimed) continue;

    if (!send) continue;
    const title = row.title.trim() || (row.card_payload ? titleFromPayload(row.card_payload) : '') || 'Reminder';
    const delivered = await pushToTargets(db, send, {
      vaultId: row.vault_id,
      userId: row.user_id,
      scope: row.scope === 'everyone' ? 'everyone' : 'me',
      title,
      body: row.scope === 'everyone' ? 'Shared reminder' : 'Reminder',
      url: `/journal/${row.card_id}`,
      tag: `erem:${row.id}`,
    });
    sent += delivered;
  }
  return sent;
}

/** Runs both scheduled message publishing and entry reminder push delivery from the 5-minute Worker cron. */
export async function runEntryRemindersAndScheduled(
  env: Bindings,
  now: number,
  fetcher: typeof fetch = fetch,
): Promise<{ published: number; reminded: number }> {
  const keys = vapidKeys(env);
  const send = keys ? webPushSender(keys, pushSubject(env), () => now, fetcher) : null;
  const published = await deliverDueScheduledCards(env.DB, env, send, now);
  const reminded = await sendEntryReminders(env.DB, send, now);
  return { published, reminded };
}

export function entryReminderRoutes(app: Hono<AppEnv>, now: () => number, sendPush?: SendPush) {
  const pushFor = (env: Bindings): SendPush | null => {
    if (sendPush) return sendPush;
    const keys = vapidKeys(env);
    return keys ? webPushSender(keys, pushSubject(env), now) : null;
  };

  /** Lists all upcoming entry reminders (own + shared `everyone`) and the user's own upcoming scheduled cards. */
  app.get('/entry-reminders', async (c) => {
    const userId = c.get('user').id;
    const vaultId = c.req.query('vaultId')?.trim() || null;
    const [{ results: remRows }, { results: schedRows }] = await Promise.all([
      vaultId
        ? c.env.DB.prepare(
            `SELECT r.* FROM entry_reminders r
             WHERE r.sent_at IS NULL AND r.vault_id = ?
               AND (r.user_id = ? OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
               AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id AND c.deleted = 1)
             ORDER BY r.remind_at`,
          )
            .bind(vaultId, userId, userId)
            .all<EntryReminderRow>()
        : c.env.DB.prepare(
            `SELECT r.* FROM entry_reminders r
             WHERE r.sent_at IS NULL
               AND (
                 (r.user_id = ? AND (r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = r.card_id AND ${SHARED_WITH})))
                 OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?))
               )
               AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id AND c.deleted = 1)
             ORDER BY r.remind_at`,
          )
            .bind(userId, userId, userId, userId, userId)
            .all<EntryReminderRow>(),
      vaultId
        ? c.env.DB.prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND user_id = ? AND vault_id = ? ORDER BY send_at`)
            .bind(userId, vaultId)
            .all<ScheduledCardRow>()
        : c.env.DB.prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND user_id = ? ORDER BY send_at`)
            .bind(userId)
            .all<ScheduledCardRow>(),
    ]);
    return c.json<EntryRemindersResponse>({
      reminders: remRows.map(toReminderItem),
      scheduled: schedRows.map(toScheduledItem),
    });
  });

  /** Creates or updates a reminder on an existing entry (`scope: 'me'` or `'everyone'`). */
  app.post('/entry-reminders', async (c) => {
    const userId = c.get('user').id;
    const body = (await c.req.json().catch(() => null)) as {
      cardId?: unknown;
      vaultId?: unknown;
      remindAt?: unknown;
      scope?: unknown;
      title?: unknown;
    } | null;
    const at = now();
    const cardId = typeof body?.cardId === 'string' ? body.cardId.trim() : '';
    const vaultIdInput = typeof body?.vaultId === 'string' ? body.vaultId.trim() : '';
    const scope: EntryReminderScope = isScope(body?.scope) ? body.scope : 'me';
    if (!cardId || cardId.length > 120) return c.json({ error: 'Which entry?' }, 400);
    if (!isValidFutureTime(body?.remindAt, at)) return c.json({ error: 'Pick a reminder time in the future' }, 400);

    // Resolve card access & vault. Also supports an entry that exists locally before its background push lands if vaultId is writable/readable.
    const cardRow = await c.env.DB.prepare(`SELECT id, vault_id, deleted, payload FROM cards WHERE id = ?`)
      .bind(cardId)
      .first<{ id: string; vault_id: string; deleted: number; payload: string }>();
    let vaultId = cardRow?.vault_id ?? vaultIdInput;
    if (!vaultId) return c.json({ error: 'Entry not found' }, 404);
    if (cardRow) {
      if (cardRow.deleted) return c.json({ error: 'Entry not found' }, 404);
      const role = await cardAccess(c.env.DB, userId, cardId);
      if (!allows(role, 'read')) return c.json({ error: 'Entry not found' }, 404);
    } else {
      const mem = await c.env.DB.prepare(`SELECT role FROM vault_access WHERE vault_id = ? AND user_id = ?`)
        .bind(vaultId, userId)
        .first<{ role: string }>();
      if (!mem) return c.json({ error: 'Entry not found' }, 404);
    }

    const vault = await vaultPrivacyInfo(c.env.DB, vaultId);
    if (!vault) return c.json({ error: 'Space not found' }, 404);

    let effectiveScope: EntryReminderScope = scope;
    if (scope === 'everyone') {
      const writable = await writableVault(c.env.DB, vaultId, userId);
      if (!writable) return c.json({ error: 'Only members who can post here can remind everyone' }, 403);
      if ((vault.members ?? 1) <= 1) effectiveScope = 'me';
    }

    // Encrypted spaces never store plaintext reminder titles on the server.
    const rawTitle = typeof body?.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) : '';
    const title = vault.encrypted ? '' : rawTitle || (cardRow ? titleFromPayload(cardRow.payload) : '');

    // Upsert per (card_id, user_id, scope) — or for `everyone`, one shared reminder per card.
    const existing =
      effectiveScope === 'everyone'
        ? await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE card_id = ? AND scope = 'everyone' AND sent_at IS NULL LIMIT 1`)
            .bind(cardId)
            .first<EntryReminderRow>()
        : await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE card_id = ? AND user_id = ? AND scope = 'me' AND sent_at IS NULL LIMIT 1`)
            .bind(cardId, userId)
            .first<EntryReminderRow>();

    if (existing) {
      await c.env.DB.prepare(`UPDATE entry_reminders SET remind_at = ?, title = ?, user_id = ?, updated_at = ? WHERE id = ?`)
        .bind(body.remindAt, title, userId, at, existing.id)
        .run();
      return c.json<{ reminder: EntryReminderItem }>({
        reminder: toReminderItem({ ...existing, remind_at: body.remindAt, title, user_id: userId, updated_at: at }),
      });
    }

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM entry_reminders WHERE user_id = ? AND sent_at IS NULL`)
      .bind(userId)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_ACTIVE_REMINDERS_PER_USER) {
      return c.json({ error: `Too many active reminders (max ${MAX_ACTIVE_REMINDERS_PER_USER})` }, 409);
    }

    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, remind_at, title, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
      .bind(id, cardId, vaultId, userId, effectiveScope, body.remindAt, title, at, at)
      .run();

    return c.json<{ reminder: EntryReminderItem }>(
      {
        reminder: {
          id,
          cardId,
          vaultId,
          userId,
          scope: effectiveScope,
          remindAt: body.remindAt,
          title,
          createdAt: at,
          updatedAt: at,
        },
      },
      201,
    );
  });

  /** Reschedules / snoozes or updates scope on an existing entry reminder. */
  app.patch('/entry-reminders/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE id = ?`).bind(id).first<EntryReminderRow>();
    if (!row) return c.json({ error: 'Reminder not found' }, 404);
    const canManageEveryone = row.scope === 'everyone' && !!(await writableVault(c.env.DB, row.vault_id, userId));
    if (row.user_id !== userId && !canManageEveryone) return c.json({ error: 'Reminder not found' }, 404);

    const body = (await c.req.json().catch(() => null)) as { remindAt?: unknown; scope?: unknown } | null;
    const at = now();
    const nextRemindAt = body?.remindAt !== undefined ? body.remindAt : row.remind_at;
    if (!isValidFutureTime(nextRemindAt, at)) return c.json({ error: 'Pick a reminder time in the future' }, 400);
    let nextScope: EntryReminderScope = isScope(body?.scope) ? body.scope : row.scope;
    if (nextScope === 'everyone') {
      const writable = await writableVault(c.env.DB, row.vault_id, userId);
      if (!writable) return c.json({ error: 'Only members who can post here can remind everyone' }, 403);
      const vault = await vaultPrivacyInfo(c.env.DB, row.vault_id);
      if ((vault?.members ?? 1) <= 1) nextScope = 'me';
    }

    await c.env.DB.prepare(`UPDATE entry_reminders SET remind_at = ?, scope = ?, sent_at = NULL, updated_at = ? WHERE id = ?`)
      .bind(nextRemindAt, nextScope, at, id)
      .run();
    return c.json<{ reminder: EntryReminderItem }>({
      reminder: toReminderItem({ ...row, remind_at: nextRemindAt, scope: nextScope, updated_at: at }),
    });
  });

  /** Cancels/deletes an entry reminder. */
  app.delete('/entry-reminders/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE id = ?`).bind(id).first<EntryReminderRow>();
    if (!row) return c.json({ error: 'Reminder not found' }, 404);
    const canManageEveryone = row.scope === 'everyone' && !!(await writableVault(c.env.DB, row.vault_id, userId));
    if (row.user_id !== userId && !canManageEveryone) return c.json({ error: 'Reminder not found' }, 404);
    await c.env.DB.prepare(`DELETE FROM entry_reminders WHERE id = ?`).bind(id).run();
    return c.json({ ok: true });
  });

  /** Schedules a new message/entry to be published automatically at `sendAt`. */
  app.post('/scheduled-cards', async (c) => {
    const userId = c.get('user').id;
    const body = (await c.req.json().catch(() => null)) as {
      id?: unknown;
      vaultId?: unknown;
      sendAt?: unknown;
      payload?: unknown;
      remind?: unknown;
      remindScope?: unknown;
    } | null;
    const at = now();
    const vaultId = typeof body?.vaultId === 'string' ? body.vaultId.trim() : '';
    const payload = typeof body?.payload === 'string' ? body.payload : '';
    if (!vaultId) return c.json({ error: 'Which space?' }, 400);
    if (!payload || payload.length > MAX_PAYLOAD_BYTES) return c.json({ error: 'Invalid scheduled entry' }, 400);
    if (!isValidFutureTime(body?.sendAt, at)) return c.json({ error: 'Pick a time in the future' }, 400);

    const writable = await writableVault(c.env.DB, vaultId, userId);
    if (!writable) return c.json({ error: 'You cannot schedule messages in this space' }, 403);
    const isCipher = payload.startsWith('e1:');
    if (writable.encrypted && !isCipher) return c.json({ error: 'Encrypted spaces require encrypted scheduled messages' }, 400);
    if (!writable.encrypted && isCipher) return c.json({ error: 'Plain spaces cannot store encrypted payloads' }, 400);
    if (!isCipher) {
      try {
        parsePayload(payload);
      } catch {
        return c.json({ error: 'Invalid scheduled entry payload' }, 400);
      }
    }

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM scheduled_cards WHERE user_id = ? AND sent_at IS NULL`)
      .bind(userId)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_ACTIVE_SCHEDULED_PER_USER) {
      return c.json({ error: `Too many scheduled messages (max ${MAX_ACTIVE_SCHEDULED_PER_USER})` }, 409);
    }

    const vault = await vaultPrivacyInfo(c.env.DB, vaultId);
    const remind = body?.remind === true;
    const rawScope: EntryReminderScope = isScope(body?.remindScope) ? body.remindScope : 'me';
    const remindScope: EntryReminderScope = rawScope === 'everyone' && (vault?.members ?? 1) > 1 ? 'everyone' : 'me';
    const id = typeof body?.id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(body.id) ? body.id : crypto.randomUUID();

    await c.env.DB.prepare(
      `INSERT INTO scheduled_cards (id, vault_id, user_id, send_at, payload, remind, remind_scope, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
      .bind(id, vaultId, userId, body.sendAt, payload, remind ? 1 : 0, remindScope, at, at)
      .run();

    return c.json<{ scheduled: ScheduledCardItem }>(
      {
        scheduled: {
          id,
          vaultId,
          userId,
          sendAt: body.sendAt,
          payload,
          remind,
          remindScope,
          createdAt: at,
          updatedAt: at,
        },
      },
      201,
    );
  });

  /** Reschedules or updates a pending scheduled message (creator only). */
  app.patch('/scheduled-cards/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL`)
      .bind(id, userId)
      .first<ScheduledCardRow>();
    if (!row) return c.json({ error: 'Scheduled message not found' }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      sendAt?: unknown;
      payload?: unknown;
      remind?: unknown;
      remindScope?: unknown;
    } | null;
    const at = now();
    const nextSendAt = body?.sendAt !== undefined ? body.sendAt : row.send_at;
    if (!isValidFutureTime(nextSendAt, at)) return c.json({ error: 'Pick a time in the future' }, 400);
    const nextPayload = typeof body?.payload === 'string' ? body.payload : row.payload;
    if (!nextPayload || nextPayload.length > MAX_PAYLOAD_BYTES) return c.json({ error: 'Invalid scheduled entry' }, 400);
    const writable = await writableVault(c.env.DB, row.vault_id, userId);
    if (!writable) return c.json({ error: 'You cannot schedule messages in this space' }, 403);
    const isCipher = nextPayload.startsWith('e1:');
    if (writable.encrypted && !isCipher) return c.json({ error: 'Encrypted spaces require encrypted scheduled messages' }, 400);
    if (!writable.encrypted && isCipher) return c.json({ error: 'Plain spaces cannot store encrypted payloads' }, 400);
    if (!isCipher) {
      try {
        parsePayload(nextPayload);
      } catch {
        return c.json({ error: 'Invalid scheduled entry payload' }, 400);
      }
    }

    const nextRemind = typeof body?.remind === 'boolean' ? body.remind : row.remind !== 0;
    const nextScope: EntryReminderScope = isScope(body?.remindScope) ? body.remindScope : row.remind_scope;

    await c.env.DB.prepare(
      `UPDATE scheduled_cards SET send_at = ?, payload = ?, remind = ?, remind_scope = ?, updated_at = ? WHERE id = ? AND user_id = ? AND sent_at IS NULL`,
    )
      .bind(nextSendAt, nextPayload, nextRemind ? 1 : 0, nextScope, at, id, userId)
      .run();

    return c.json<{ scheduled: ScheduledCardItem }>({
      scheduled: toScheduledItem({
        ...row,
        send_at: nextSendAt,
        payload: nextPayload,
        remind: nextRemind ? 1 : 0,
        remind_scope: nextScope,
        updated_at: at,
      }),
    });
  });

  /** Publishes a scheduled message immediately ("Send now"). */
  app.post('/scheduled-cards/:id/send-now', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL`)
      .bind(id, userId)
      .first<ScheduledCardRow>();
    if (!row) return c.json({ error: 'Scheduled message not found' }, 404);
    const out = await publishScheduledRow(c.env.DB, c.env, row, now(), pushFor(c.env));
    if (!out.published) return c.json({ error: 'Could not publish scheduled message' }, 409);
    return c.json({ ok: true, cardId: out.cardId });
  });

  /** Cancels/deletes a pending scheduled message. */
  app.delete('/scheduled-cards/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT id FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL`)
      .bind(id, userId)
      .first<{ id: string }>();
    if (!row) return c.json({ error: 'Scheduled message not found' }, 404);
    await c.env.DB.prepare(`DELETE FROM scheduled_cards WHERE id = ? AND user_id = ?`).bind(id, userId).run();
    return c.json({ ok: true });
  });

  /**
   * Exact-minute delivery trigger called by an open tab when a scheduled message or reminder hits its timestamp,
   * so users don't wait for the 5-minute Worker cron.
   */
  app.post('/entry-reminders/deliver-due', async (c) => {
    const userId = c.get('user').id;
    const at = now();
    const send = pushFor(c.env);
    const published = await deliverDueScheduledCards(c.env.DB, c.env, send, at, userId);
    const reminded = await sendEntryReminders(c.env.DB, send, at, userId);
    return c.json({ published, reminded });
  });
}
