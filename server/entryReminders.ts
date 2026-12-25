import type { Hono } from 'hono';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { cardPayloadTitle } from '../src/domain/entryReminders';
import { parseLockedDisplay } from '../src/domain/lockedDisplay';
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
import { allows, CAN_WRITE_ACCESS, cardAccess, SHARED_WITH, writableVault } from './access';
import { notifyNewMessages } from './chatNotify';
import { jsonColumn, type AppEnv, type Bindings, type Database } from './db';
import { notifyVaultMembers, wakeUsers } from './live';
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
 *   (so it gets a normal `seq`, version history, live SSE wake, auto-translation, and chat notifications).
 * - Encrypted spaces never store plaintext reminder titles on the server and require `e1:` ciphertext for scheduled
 *   card payloads; PIN-locked / hidden / disguised spaces redact notification titles and tags per recipient.
 */

const MAX_ACTIVE_REMINDERS_PER_USER = 200;
const MAX_ACTIVE_SCHEDULED_PER_USER = 100;
const MAX_TITLE_CHARS = 180;
/** Allow up to 10 years ahead and 1 minute of clock skew in the past when scheduling. */
const MAX_FUTURE_MS = 10 * 365 * 86_400_000;
const PAST_GRACE_MS = 60_000;
const CRON_BATCH_LIMIT = 25;
const USER_DELIVER_LIMIT = 10;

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

interface PushRecipientRow extends PushTarget {
  id: string;
  encrypted: number;
  lock: string;
  member_pinned: number;
  is_hidden: number;
  locked_display: string | null;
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

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

function isConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('SQLITE_CONSTRAINT') || msg.includes('UNIQUE constraint failed') || msg.includes('PRIMARY KEY');
}

function isValidPlainScheduledPayload(payload: string): boolean {
  try {
    const parsed = parsePayload(payload) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const p = parsed as Record<string, unknown>;
    return (
      (p.type === 'note' || p.type === 'todo') &&
      typeof p.title === 'string' &&
      Array.isArray(p.tags) &&
      !!p.content &&
      typeof p.content === 'object' &&
      !Array.isArray(p.content)
    );
  } catch {
    return false;
  }
}

function titleFromPayload(payload: string): string {
  if (!payload || payload.startsWith('e1:')) return '';
  try {
    const parsed = parsePayload(payload);
    if (parsed.viewOnce) return 'View-once message';
    const t = cardPayloadTitle(parsed);
    return (t || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
  } catch {
    return '';
  }
}

/** Stamps a plaintext scheduled card's createdAt to its real publish time; leaves E2EE payloads untouched. */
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
      `SELECT id, name, (encryption IS NOT NULL) AS encrypted,
              (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = vaults.id) AS members
       FROM vaults WHERE id = ?`,
    )
    .bind(vaultId)
    .first<{
      id: string;
      name: string;
      encrypted: number;
      members: number;
    }>();
}

/** Checks whether `userId` currently has read access to `cardId` in `vaultId` (without accepting moved/deleted cards). */
async function hasCurrentCardReadAccess(db: Database, userId: string, cardId: string, vaultId: string): Promise<boolean> {
  const card = await db
    .prepare(`SELECT vault_id, deleted FROM cards WHERE id = ?`)
    .bind(cardId)
    .first<{ vault_id: string; deleted: number }>();
  if (card) {
    if (card.deleted || card.vault_id !== vaultId) return false;
    return allows(await cardAccess(db, userId, cardId), 'read');
  }
  const mem = await db
    .prepare(`SELECT 1 AS ok FROM vault_access WHERE vault_id = ? AND user_id = ? LIMIT 1`)
    .bind(vaultId, userId)
    .first<{ ok: number }>();
  return !!mem;
}

/**
 * Checks whether posting a new message in `vaultId` by `userId` is currently blocked by slow mode.
 * Returns the next allowed epoch ms if blocked, or null if clear.
 */
async function slowModeBlockedUntil(db: Database, vaultId: string, userId: string, now: number): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT v.chat_settings, m.last_posted_at, (m.role = 'owner' OR (m.role = 'editor' AND m.is_admin = 1)) AS is_admin
       FROM vaults v
       JOIN vault_members m ON m.vault_id = v.id AND m.user_id = ?
       WHERE v.id = ?`,
    )
    .bind(userId, vaultId)
    .first<{ chat_settings: string | null; last_posted_at: number | null; is_admin: number }>();
  if (!row || row.is_admin) return null;
  const slowSec = jsonColumn(row.chat_settings, parseVaultChatSettings)?.slowModeSeconds ?? 0;
  if (slowSec <= 0 || row.last_posted_at == null) return null;
  const readyAt = row.last_posted_at + slowSec * 1000;
  return now < readyAt ? readyAt : null;
}

/** Formats a push payload with per-recipient PIN / E2EE / hidden / disguised space redaction (matching `chatNotify.ts`). */
function formatRedactedPush(
  sub: PushRecipientRow,
  { title, body, url, tag }: { title: string; body: string; url: string; tag: string },
) {
  const isPrivate = !!sub.encrypted || sub.lock === 'pin' || !!sub.member_pinned;
  if (!isPrivate) return { title, body, url, tag };
  const isHidden = !!sub.is_hidden;
  if (isHidden) {
    return { title: 'Notes', body: 'Reminder', url: '/vaults/hidden', tag: 'erem:private' };
  }
  const ld = jsonColumn(sub.locked_display, parseLockedDisplay);
  if (ld?.style === 'disguise' && ld.name) {
    return { title: ld.name, body: ld.preview || 'Reminder', url: '/journal', tag: 'erem:private' };
  }
  return { title: 'Private reminder', body: 'Open Notes to view.', url: '/journal', tag: 'erem:private' };
}

const MAX_SUBS_PER_REMINDER = 40;
const MAX_ENTRY_PUSHES_PER_RUN = 20;

/** Sends a push notification to either one user (`me`) or every member of `vaultId` (`everyone`). */
async function pushToTargets(
  db: Database,
  send: SendPush | null,
  {
    vaultId,
    cardId,
    userId,
    scope,
    title,
    body,
    url,
    tag,
    maxPushes,
  }: {
    vaultId: string;
    cardId?: string;
    userId: string;
    scope: EntryReminderScope;
    title: string;
    body: string;
    url: string;
    tag: string;
    maxPushes?: number;
  },
): Promise<{ attempted: number; sent: number; failed: number; deferred?: boolean }> {
  if (!send) return { attempted: 0, sent: 0, failed: 0 };
  const { results: subs } =
    scope === 'everyone'
      ? await db
          .prepare(
            `SELECT s.id, s.endpoint, s.p256dh, s.auth,
                    (v.encryption IS NOT NULL) AS encrypted, v.lock,
                    (vm.pin_hash IS NOT NULL OR vm.encryption IS NOT NULL) AS member_pinned,
                    (CASE WHEN vm.role = 'owner' THEN v.hidden ELSE COALESCE(vm.hidden, 0) END) AS is_hidden,
                    (CASE WHEN vm.role = 'owner' THEN v.locked_display ELSE vm.locked_display END) AS locked_display
             FROM vault_access a
             JOIN vaults v ON v.id = a.vault_id
             JOIN vault_members vm ON vm.vault_id = a.vault_id AND vm.user_id = a.user_id
             JOIN push_subscriptions s ON s.user_id = a.user_id
             WHERE a.vault_id = ?
             LIMIT ?`,
          )
          .bind(vaultId, MAX_SUBS_PER_REMINDER)
          .all<PushRecipientRow>()
      : await db
          .prepare(
            `SELECT s.id, s.endpoint, s.p256dh, s.auth,
                    (v.encryption IS NOT NULL) AS encrypted, v.lock,
                    (vm.pin_hash IS NOT NULL OR vm.encryption IS NOT NULL) AS member_pinned,
                    (CASE WHEN vm.role = 'owner' THEN v.hidden ELSE COALESCE(vm.hidden, 0) END) AS is_hidden,
                    (CASE WHEN vm.role = 'owner' THEN v.locked_display ELSE vm.locked_display END) AS locked_display
             FROM push_subscriptions s
             JOIN vaults v ON v.id = ?
             LEFT JOIN vault_access a ON a.vault_id = v.id AND a.user_id = s.user_id
             LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = s.user_id
             WHERE s.user_id = ?
               AND (
                 a.vault_id IS NOT NULL
                 ${cardId ? `OR EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = ? AND ((cs.target_type = 'user' AND cs.target_id = s.user_id) OR (cs.target_type = 'vault' AND cs.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = s.user_id))))` : ''}
               )
             LIMIT ?`,
          )
          .bind(...(cardId ? [vaultId, userId, cardId, MAX_SUBS_PER_REMINDER] : [vaultId, userId, MAX_SUBS_PER_REMINDER]))
          .all<PushRecipientRow>();

  // If this cron tick already spent push subrequests and this reminder's full fanout won't fit, defer it cleanly to the next tick instead of partially dropping recipients.
  if (maxPushes !== undefined && subs.length > maxPushes && maxPushes < MAX_ENTRY_PUSHES_PER_RUN) {
    return { attempted: 0, sent: 0, failed: 0, deferred: true };
  }

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  const gone = new Set<string>();
  for (const sub of subs) {
    if (gone.has(sub.id)) continue;
    attempted++;
    const payload = formatRedactedPush(sub, { title, body, url, tag });
    let outcome: 'sent' | 'gone' | 'failed';
    try {
      outcome = await send(sub, payload);
    } catch (err) {
      console.error('Entry reminder push failed for subscription', sub.id, err);
      failed++;
      continue;
    }
    if (outcome === 'gone') {
      gone.add(sub.id);
      continue;
    }
    if (outcome === 'sent') sent++;
    else failed++;
  }
  if (gone.size) {
    await db.batch([...gone].map((id) => db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(id)));
  }
  return { attempted, sent, failed };
}

type PublishResult =
  | { published: true; cardId: string }
  | { published: false; reason: 'already_sent' | 'conflict' | 'forbidden' | 'slow_mode' | 'retry'; retryAfterMs?: number };

/** Publishes one scheduled card atomically (safe under concurrent cron + client deliver-due). */
async function publishScheduledRow(
  db: Database,
  env: Bindings,
  row: ScheduledCardRow,
  now: number,
  send: SendPush | null,
  { deferOnSlowMode = true }: { deferOnSlowMode?: boolean } = {},
): Promise<PublishResult> {
  // Never overwrite an existing card if a client somehow scheduled a colliding ID.
  const collision = await db.prepare(`SELECT 1 AS yes FROM cards WHERE id = ? LIMIT 1`).bind(row.id).first<{ yes: number }>();
  if (collision) {
    await db.prepare(`UPDATE scheduled_cards SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL`).bind(now, now, row.id).run();
    return { published: false, reason: 'conflict' };
  }

  // Re-verify write access and encryption compatibility before claiming.
  const writable = await writableVault(db, row.vault_id, row.user_id);
  const isCipher = row.payload.startsWith('e1:');
  if (!writable || writable.encrypted !== isCipher) {
    await db.prepare(`UPDATE scheduled_cards SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL`).bind(now, now, row.id).run();
    return { published: false, reason: 'forbidden' };
  }

  // Respect slow mode without losing the scheduled message.
  const blockedUntil = await slowModeBlockedUntil(db, row.vault_id, row.user_id, now);
  if (blockedUntil !== null) {
    if (deferOnSlowMode) {
      await db
        .prepare(`UPDATE scheduled_cards SET send_at = MAX(send_at, ?), updated_at = ? WHERE id = ? AND sent_at IS NULL`)
        .bind(blockedUntil, now, row.id)
        .run();
    }
    return { published: false, reason: 'slow_mode', retryAfterMs: Math.max(1000, blockedUntil - now) };
  }

  const claimed = await db
    .prepare(`UPDATE scheduled_cards SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id`)
    .bind(now, now, row.id)
    .first<{ id: string }>();
  if (!claimed) return { published: false, reason: 'already_sent' };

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
  // Always wire notifyNewMessages so incoming auto-translation and chat pushes run on publish.
  const onWritten = (written: Parameters<typeof notifyNewMessages>[3]) =>
    notifyNewMessages(db, env, sender, written, now, send ?? undefined).then(() => undefined);

  let res: Awaited<ReturnType<typeof pushRecords>>[number] | undefined;
  try {
    [res] = await pushRecords(db, row.user_id, [record], now, null, null, onWritten);
  } catch {
    // Transient D1 error: unclaim so the next cron or client retry publishes it instead of losing data.
    await db.prepare(`UPDATE scheduled_cards SET sent_at = NULL WHERE id = ? AND sent_at = ?`).bind(row.id, now).run().catch(() => undefined);
    return { published: false, reason: 'retry' };
  }

  if (res?.status === 'retry') {
    await db.prepare(`UPDATE scheduled_cards SET sent_at = NULL WHERE id = ? AND sent_at = ?`).bind(row.id, now).run().catch(() => undefined);
    return { published: false, reason: 'retry' };
  }
  if (res?.status !== 'ok') {
    return { published: false, reason: 'forbidden' };
  }

  if (row.remind && send) {
    // `notifyNewMessages` already notifies other space members (with their mute/disguise/translation prefs);
    // send the sender's own reminder push here so nobody gets double-notified.
    const title = titleFromPayload(payload) || 'Scheduled reminder';
    await pushToTargets(db, send, {
      vaultId: row.vault_id,
      cardId,
      userId: row.user_id,
      scope: 'me',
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
        .prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND user_id = ? AND send_at <= ? ORDER BY send_at LIMIT ?`)
        .bind(onlyUserId, now, USER_DELIVER_LIMIT)
        .all<ScheduledCardRow>()
    : await db
        .prepare(`SELECT * FROM scheduled_cards WHERE sent_at IS NULL AND send_at <= ? ORDER BY send_at LIMIT ?`)
        .bind(now, CRON_BATCH_LIMIT)
        .all<ScheduledCardRow>();
  let published = 0;
  for (const row of results) {
    try {
      const out = await publishScheduledRow(db, env, row, now, send);
      if (out.published) published++;
    } catch (err) {
      console.error('Scheduled card delivery failed', row.id, err);
    }
  }
  return published;
}

/**
 * Sends Web Push notifications for due per-entry reminders (`entry_reminders`).
 * Re-verifies current card/vault access at delivery time, expires stale reminders past `LATE`,
 * and unclaims rows if all push attempts transiently fail on cron so they retry until `LATE`.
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
        ? `UPDATE entry_reminders SET sent_at = ?, updated_at = ?
           WHERE sent_at IS NULL AND remind_at < ?
             AND (user_id = ? OR (scope = 'everyone' AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))`
        : `UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE sent_at IS NULL AND remind_at < ?`,
    )
    .bind(...(onlyUserId ? [now, now, now - LATE, onlyUserId, onlyUserId] : [now, now, now - LATE]))
    .run();

  const { results } = onlyUserId
    ? await db
        .prepare(
          `SELECT r.*, c.deleted AS card_deleted, c.vault_id AS card_vault_id, c.payload AS card_payload,
                  c.expires_at AS card_expires_at, v.chat_settings AS vault_chat_settings
           FROM entry_reminders r
           LEFT JOIN cards c ON c.id = r.card_id
           LEFT JOIN vaults v ON v.id = c.vault_id
           WHERE r.sent_at IS NULL AND r.remind_at <= ? AND r.remind_at >= ?
             AND (r.user_id = ? OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
           ORDER BY r.remind_at LIMIT ?`,
        )
        .bind(now, now - LATE, onlyUserId, onlyUserId, USER_DELIVER_LIMIT)
        .all<
          EntryReminderRow & {
            card_deleted: number | null;
            card_vault_id: string | null;
            card_payload: string | null;
            card_expires_at: number | null;
            vault_chat_settings: string | null;
          }
        >()
    : await db
        .prepare(
          `SELECT r.*, c.deleted AS card_deleted, c.vault_id AS card_vault_id, c.payload AS card_payload,
                  c.expires_at AS card_expires_at, v.chat_settings AS vault_chat_settings
           FROM entry_reminders r
           LEFT JOIN cards c ON c.id = r.card_id
           LEFT JOIN vaults v ON v.id = c.vault_id
           WHERE r.sent_at IS NULL AND r.remind_at <= ? AND r.remind_at >= ?
           ORDER BY CASE WHEN r.updated_at > r.remind_at THEN 1 ELSE 0 END, r.updated_at ASC, r.remind_at ASC
           LIMIT ?`,
        )
        .bind(now, now - LATE, CRON_BATCH_LIMIT)
        .all<
          EntryReminderRow & {
            card_deleted: number | null;
            card_vault_id: string | null;
            card_payload: string | null;
            card_expires_at: number | null;
            vault_chat_settings: string | null;
          }
        >();

  let sent = 0;
  let remainingPushBudget = onlyUserId ? undefined : MAX_ENTRY_PUSHES_PER_RUN;
  for (const row of results) {
    if (remainingPushBudget !== undefined && remainingPushBudget <= 0) break;
    try {
      // Discard reminders for deleted, moved, expired disappearing, or view-once cards.
      let cardExpiredOrViewOnce = row.card_expires_at !== null && row.card_expires_at <= now;
      if (!cardExpiredOrViewOnce && row.card_payload && !row.card_payload.startsWith('e1:')) {
        try {
          const parsed = parsePayload(row.card_payload);
          const chat = jsonColumn(row.vault_chat_settings, parseVaultChatSettings);
          const exp = effectiveExpiresAt(parsed, chat);
          if (parsed.viewOnce || (exp !== null && exp <= now)) cardExpiredOrViewOnce = true;
        } catch {
          // Ignore malformed payloads.
        }
      }
      if (row.card_deleted === 1 || cardExpiredOrViewOnce || (row.card_vault_id !== null && row.card_vault_id !== row.vault_id)) {
        await db.prepare(`UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL`).bind(now, now, row.id).run();
        continue;
      }

      // Re-verify access at delivery time: removed/demoted users must never receive or broadcast reminders.
      const scope: EntryReminderScope = row.scope === 'everyone' ? 'everyone' : 'me';
      const allowed =
        scope === 'everyone'
          ? !!(await writableVault(db, row.vault_id, row.user_id))
          : await hasCurrentCardReadAccess(db, row.user_id, row.card_id, row.vault_id);
      if (!allowed) {
        await db.prepare(`UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL`).bind(now, now, row.id).run();
        continue;
      }

      // On cron with VAPID unconfigured, leave pending so foreground tabs can still deliver it.
      if (!send && !onlyUserId) continue;

      const claimed = await db
        .prepare(`UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id`)
        .bind(now, now, row.id)
        .first<{ id: string }>();
      if (!claimed) continue;

      if (!send) {
        if (scope === 'everyone') await notifyVaultMembers(db, [row.vault_id]);
        continue;
      }
      const title = row.title.trim() || (row.card_payload ? titleFromPayload(row.card_payload) : '') || 'Reminder';
      try {
        const result = await pushToTargets(db, send, {
          vaultId: row.vault_id,
          cardId: row.card_id,
          userId: row.user_id,
          scope,
          title,
          body: scope === 'everyone' ? 'Shared reminder' : 'Reminder',
          url: `/journal/${row.card_id}`,
          tag: `erem:${row.id}`,
          maxPushes: remainingPushBudget,
        });
        if (result.deferred) {
          // Unclaim and restore original updated_at so this reminder stays next in queue on the next cron tick.
          await db
            .prepare(`UPDATE entry_reminders SET sent_at = NULL, updated_at = ? WHERE id = ? AND sent_at = ?`)
            .bind(row.updated_at, row.id, now)
            .run()
            .catch(() => undefined);
          break;
        }
        if (remainingPushBudget !== undefined) {
          remainingPushBudget = Math.max(0, remainingPushBudget - result.attempted);
        }
        // Transient push failure on cron (e.g. network hiccup or subrequest limit): unclaim and bump updated_at so it
        // rotates behind freshly due reminders instead of starving other users for 6 hours.
        if (!onlyUserId && result.failed > 0 && result.sent === 0) {
          await db.prepare(`UPDATE entry_reminders SET sent_at = NULL, updated_at = ? WHERE id = ? AND sent_at = ?`).bind(now, row.id, now).run().catch(() => undefined);
          continue;
        }
        sent += result.sent;
      } catch (err) {
        console.error('Entry reminder push failed', row.id, err);
        if (!onlyUserId) {
          await db.prepare(`UPDATE entry_reminders SET sent_at = NULL, updated_at = ? WHERE id = ? AND sent_at = ?`).bind(now, row.id, now).run().catch(() => undefined);
        }
      }
    } catch (err) {
      console.error('Entry reminder processing failed', row.id, err);
    }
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
    const serverNow = now();
    const [{ results: remRows }, { results: schedRows }] = await Promise.all([
      vaultId
        ? c.env.DB.prepare(
            `SELECT r.id, r.card_id, r.vault_id,
                    CASE WHEN r.user_id = ? THEN r.user_id ELSE COALESCE(m.alias_id, r.user_id) END AS user_id,
                    r.scope, r.remind_at, r.title, r.created_at, r.updated_at
             FROM entry_reminders r
             LEFT JOIN vault_members m ON m.vault_id = r.vault_id AND m.user_id = r.user_id
             WHERE r.sent_at IS NULL AND r.vault_id = ?
               AND (
                 (r.user_id = ? AND (r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = r.card_id AND ${SHARED_WITH})))
                 OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?))
               )
               AND NOT EXISTS (
                 SELECT 1 FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = r.card_id
                   AND (
                     c.deleted = 1 OR c.vault_id != r.vault_id OR (c.expires_at IS NOT NULL AND c.expires_at <= ?)
                     OR (
                       substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
                       AND (
                         COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
                         OR (json_extract(c.payload, '$.expiresAt') IS NOT NULL AND json_extract(c.payload, '$.expiresAt') > 0 AND json_extract(c.payload, '$.expiresAt') <= ?)
                         OR (
                           COALESCE(json_extract(v.chat_settings, '$.autoDeleteSeconds'), 0) > 0
                           AND COALESCE(json_extract(c.payload, '$.type'), '') != 'tag'
                           AND COALESCE(json_extract(c.payload, '$.pinnedAt'), 0) = 0
                           AND COALESCE(json_extract(c.payload, '$.archived'), 0) = 0
                           AND COALESCE(json_extract(c.payload, '$.template'), 0) = 0
                           AND json_extract(c.payload, '$.service') IS NULL
                           AND json_extract(c.payload, '$.createdAt') IS NOT NULL
                           AND (json_extract(c.payload, '$.createdAt') + json_extract(v.chat_settings, '$.autoDeleteSeconds') * 1000) <= ?
                         )
                       )
                     )
                   )
               )
             ORDER BY r.remind_at`,
          )
            .bind(userId, vaultId, userId, userId, userId, userId, userId, serverNow, serverNow, serverNow)
            .all<EntryReminderRow>()
        : c.env.DB.prepare(
            `SELECT r.id, r.card_id, r.vault_id,
                    CASE WHEN r.user_id = ? THEN r.user_id ELSE COALESCE(m.alias_id, r.user_id) END AS user_id,
                    r.scope, r.remind_at, r.title, r.created_at, r.updated_at
             FROM (
               SELECT id, card_id, vault_id, user_id, scope, remind_at, title, created_at, updated_at
               FROM entry_reminders
               WHERE sent_at IS NULL AND user_id = ?
                 AND (vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = entry_reminders.card_id AND ${SHARED_WITH}))
               UNION
               SELECT id, card_id, vault_id, user_id, scope, remind_at, title, created_at, updated_at
               FROM entry_reminders
               WHERE sent_at IS NULL AND scope = 'everyone'
                 AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
             ) r
             LEFT JOIN vault_members m ON m.vault_id = r.vault_id AND m.user_id = r.user_id
             WHERE NOT EXISTS (
                 SELECT 1 FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = r.card_id
                   AND (
                     c.deleted = 1 OR c.vault_id != r.vault_id OR (c.expires_at IS NOT NULL AND c.expires_at <= ?)
                     OR (
                       substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
                       AND (
                         COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
                         OR (json_extract(c.payload, '$.expiresAt') IS NOT NULL AND json_extract(c.payload, '$.expiresAt') > 0 AND json_extract(c.payload, '$.expiresAt') <= ?)
                         OR (
                           COALESCE(json_extract(v.chat_settings, '$.autoDeleteSeconds'), 0) > 0
                           AND COALESCE(json_extract(c.payload, '$.type'), '') != 'tag'
                           AND COALESCE(json_extract(c.payload, '$.pinnedAt'), 0) = 0
                           AND COALESCE(json_extract(c.payload, '$.archived'), 0) = 0
                           AND COALESCE(json_extract(c.payload, '$.template'), 0) = 0
                           AND json_extract(c.payload, '$.service') IS NULL
                           AND json_extract(c.payload, '$.createdAt') IS NOT NULL
                           AND (json_extract(c.payload, '$.createdAt') + json_extract(v.chat_settings, '$.autoDeleteSeconds') * 1000) <= ?
                         )
                       )
                     )
                   )
               )
             ORDER BY r.remind_at`,
          )
            .bind(userId, userId, userId, userId, userId, userId, serverNow, serverNow, serverNow)
            .all<EntryReminderRow>(),
      vaultId
        ? c.env.DB.prepare(
            `SELECT sc.* FROM scheduled_cards sc
             JOIN vault_access a ON a.vault_id = sc.vault_id AND a.user_id = sc.user_id AND ${CAN_WRITE_ACCESS('a')}
             WHERE sc.sent_at IS NULL AND sc.user_id = ? AND sc.vault_id = ?
             ORDER BY sc.send_at`,
          )
            .bind(userId, vaultId)
            .all<ScheduledCardRow>()
        : c.env.DB.prepare(
            `SELECT sc.* FROM scheduled_cards sc
             JOIN vault_access a ON a.vault_id = sc.vault_id AND a.user_id = sc.user_id AND ${CAN_WRITE_ACCESS('a')}
             WHERE sc.sent_at IS NULL AND sc.user_id = ?
             ORDER BY sc.send_at`,
          )
            .bind(userId)
            .all<ScheduledCardRow>(),
    ]);
    return c.json<EntryRemindersResponse>({
      reminders: remRows.map(toReminderItem),
      scheduled: schedRows.map(toScheduledItem),
      serverNow,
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
    const remindAt = body.remindAt;

    // Resolve card access & vault. Supports an entry that exists locally before its background push lands if vaultId is readable.
    const cardRow = await c.env.DB.prepare(
      `SELECT c.id, c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings
       FROM cards c JOIN vaults v ON v.id = c.vault_id
       WHERE c.id = ?`,
    )
      .bind(cardId)
      .first<{ id: string; vault_id: string; deleted: number; payload: string; expires_at: number | null; chat_settings: string | null }>();
    let vaultId = cardRow?.vault_id ?? vaultIdInput;
    if (!vaultId) return c.json({ error: 'Entry not found' }, 404);
    if (cardRow) {
      // Verify read access BEFORE inspecting deleted/expired/viewOnce state so unauthorized callers never get a 400 vs 404 oracle.
      const role = await cardAccess(c.env.DB, userId, cardId);
      if (!allows(role, 'read')) return c.json({ error: 'Entry not found' }, 404);
      if (cardRow.deleted) return c.json({ error: 'Entry not found' }, 404);
      if (cardRow.expires_at !== null && cardRow.expires_at <= at) return c.json({ error: 'Entry not found' }, 404);
      if (!cardRow.payload.startsWith('e1:')) {
        try {
          const parsed = parsePayload(cardRow.payload);
          if (parsed.viewOnce) return c.json({ error: 'View-once entries can’t have reminders' }, 400);
          const chat = jsonColumn(cardRow.chat_settings, parseVaultChatSettings);
          const exp = effectiveExpiresAt(parsed, chat);
          if (exp !== null && exp <= at) return c.json({ error: 'Entry not found' }, 404);
        } catch {
          // Ignore malformed payloads.
        }
      }
    } else {
      const writable = await writableVault(c.env.DB, vaultId, userId);
      if (!writable) return c.json({ error: 'Entry not found' }, 404);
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

    const wake = () =>
      effectiveScope === 'everyone' ? notifyVaultMembers(c.env.DB, [vaultId]) : wakeUsers(c.env.DB, [userId]);

    // When the card already exists in `vaultId`, drop any stale pending reminders left behind from a prior vault move.
    if (cardRow) {
      await c.env.DB.prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND vault_id != ? AND sent_at IS NULL`)
        .bind(cardId, vaultId)
        .run();
    }

    // Upsert per (card_id, vault_id, user_id, scope) — or for `everyone`, one shared reminder per (card_id, vault_id).
    const updateExisting = async () => {
      const existing =
        effectiveScope === 'everyone'
          ? await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND scope = 'everyone' AND sent_at IS NULL LIMIT 1`)
              .bind(cardId, vaultId)
              .first<EntryReminderRow>()
          : await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND user_id = ? AND scope = 'me' AND sent_at IS NULL LIMIT 1`)
              .bind(cardId, vaultId, userId)
              .first<EntryReminderRow>();
      if (!existing) return null;
      const updated = await c.env.DB.prepare(
        `UPDATE entry_reminders SET remind_at = ?, title = ?, user_id = ?, updated_at = ? WHERE id = ? AND vault_id = ? AND sent_at IS NULL RETURNING id`,
      )
        .bind(remindAt, title, userId, at, existing.id, vaultId)
        .first<{ id: string }>();
      if (!updated) return null;
      return toReminderItem({ ...existing, remind_at: remindAt, title, user_id: userId, updated_at: at });
    };

    const updated = await updateExisting();
    if (updated) {
      await wake();
      return c.json<{ reminder: EntryReminderItem }>({ reminder: updated });
    }

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM entry_reminders WHERE user_id = ? AND sent_at IS NULL`)
      .bind(userId)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_ACTIVE_REMINDERS_PER_USER) {
      return c.json({ error: `Too many active reminders (max ${MAX_ACTIVE_REMINDERS_PER_USER})` }, 409);
    }

    const id = crypto.randomUUID();
    try {
      await c.env.DB.prepare(
        `INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, remind_at, title, sent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
        .bind(id, cardId, vaultId, userId, effectiveScope, body.remindAt, title, at, at)
        .run();
    } catch (err) {
      // Concurrent upsert raced against our INSERT, or an unpushed cardId already has a pending reminder in another space.
      if (isConstraintError(err)) {
        const retried = await updateExisting();
        if (retried) {
          await wake();
          return c.json<{ reminder: EntryReminderItem }>({ reminder: retried });
        }
        return c.json({ error: 'A reminder for this entry already exists in another space' }, 409);
      }
      throw err;
    }

    await wake();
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

  /** Reschedules / snoozes or updates scope on an active entry reminder. */
  app.patch('/entry-reminders/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE id = ? AND sent_at IS NULL`)
      .bind(id)
      .first<EntryReminderRow>();
    if (!row) return c.json({ error: 'Reminder not found' }, 404);

    // Verify current access to the entry/space (removed or demoted users cannot mutate reminders).
    if (row.scope === 'everyone') {
      const writable = await writableVault(c.env.DB, row.vault_id, userId);
      if (!writable) return c.json({ error: 'Reminder not found' }, 404);
    } else {
      if (row.user_id !== userId) return c.json({ error: 'Reminder not found' }, 404);
      if (!(await hasCurrentCardReadAccess(c.env.DB, userId, row.card_id, row.vault_id))) {
        return c.json({ error: 'Reminder not found' }, 404);
      }
    }

    // Ensure the underlying card wasn't deleted or moved.
    const card = await c.env.DB.prepare(`SELECT vault_id, deleted FROM cards WHERE id = ?`)
      .bind(row.card_id)
      .first<{ vault_id: string; deleted: number }>();
    if (card && (card.deleted || card.vault_id !== row.vault_id)) {
      return c.json({ error: 'Entry not found' }, 404);
    }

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
    // Only the creator of an `everyone` reminder can convert it back to a personal (`me`) reminder.
    if (row.scope === 'everyone' && nextScope === 'me' && row.user_id !== userId) {
      return c.json({ error: 'Set your own personal reminder instead of changing this shared one' }, 403);
    }

    // If scope changes, remove any colliding pending row in the SAME vault & target scope inside one batch so the unique index stays clean.
    const stmts = [];
    if (nextScope !== row.scope) {
      if (nextScope === 'everyone') {
        stmts.push(
          c.env.DB.prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND scope = 'everyone' AND sent_at IS NULL AND id != ?`).bind(
            row.card_id,
            row.vault_id,
            id,
          ),
        );
      } else {
        stmts.push(
          c.env.DB.prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND user_id = ? AND scope = 'me' AND sent_at IS NULL AND id != ?`).bind(
            row.card_id,
            row.vault_id,
            userId,
            id,
          ),
        );
      }
    }
    stmts.push(
      c.env.DB.prepare(`UPDATE entry_reminders SET user_id = ?, remind_at = ?, scope = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id`).bind(
        userId,
        nextRemindAt,
        nextScope,
        at,
        id,
      ),
    );
    let outcomes: { results?: { id: string }[] }[];
    try {
      outcomes = await c.env.DB.batch<{ id: string }>(stmts);
    } catch (err) {
      if (isConstraintError(err)) {
        return c.json({ error: 'A reminder for this entry already exists in another space' }, 409);
      }
      throw err;
    }
    const updated = outcomes[outcomes.length - 1]?.results?.[0];
    if (!updated) return c.json({ error: 'Reminder was already delivered' }, 409);

    if (row.scope === 'everyone' || nextScope === 'everyone') {
      await notifyVaultMembers(c.env.DB, [row.vault_id]);
    } else {
      await wakeUsers(c.env.DB, [userId]);
    }

    return c.json<{ reminder: EntryReminderItem }>({
      reminder: toReminderItem({ ...row, user_id: userId, remind_at: nextRemindAt, scope: nextScope, updated_at: at }),
    });
  });

  /** Cancels/deletes an active entry reminder. */
  app.delete('/entry-reminders/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT * FROM entry_reminders WHERE id = ? AND sent_at IS NULL`)
      .bind(id)
      .first<EntryReminderRow>();
    if (!row) return c.json({ error: 'Reminder not found' }, 404);
    if (row.scope === 'everyone') {
      const writable = await writableVault(c.env.DB, row.vault_id, userId);
      if (!writable) return c.json({ error: 'Reminder not found' }, 404);
    } else {
      if (row.user_id !== userId) return c.json({ error: 'Reminder not found' }, 404);
    }
    const deleted = await c.env.DB.prepare(`DELETE FROM entry_reminders WHERE id = ? AND sent_at IS NULL RETURNING id`)
      .bind(id)
      .first<{ id: string }>();
    if (!deleted) return c.json({ error: 'Reminder not found' }, 404);

    if (row.scope === 'everyone') {
      await notifyVaultMembers(c.env.DB, [row.vault_id]);
    } else {
      await wakeUsers(c.env.DB, [userId]);
    }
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
    if (!payload || utf8Bytes(payload) > MAX_PAYLOAD_BYTES) return c.json({ error: 'Invalid scheduled entry' }, 400);
    if (!isValidFutureTime(body?.sendAt, at)) return c.json({ error: 'Pick a time in the future' }, 400);

    const writable = await writableVault(c.env.DB, vaultId, userId);
    if (!writable) return c.json({ error: 'You cannot schedule messages in this space' }, 403);
    const isCipher = payload.startsWith('e1:');
    if (writable.encrypted && !isCipher) return c.json({ error: 'Encrypted spaces require encrypted scheduled messages' }, 400);
    if (!writable.encrypted && isCipher) return c.json({ error: 'Plain spaces cannot store encrypted payloads' }, 400);
    if (!isCipher && !isValidPlainScheduledPayload(payload)) {
      return c.json({ error: 'Invalid scheduled entry payload' }, 400);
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
    const clientId = typeof body?.id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(body.id) ? body.id : null;
    const id = clientId ?? crypto.randomUUID();

    if (clientId) {
      const clash = await c.env.DB.prepare(
        `SELECT 1 AS yes FROM cards WHERE id = ? UNION ALL SELECT 1 AS yes FROM scheduled_cards WHERE id = ? LIMIT 1`,
      )
        .bind(id, id)
        .first<{ yes: number }>();
      if (clash) return c.json({ error: 'Scheduled message ID already exists' }, 409);
    }

    try {
      await c.env.DB.prepare(
        `INSERT INTO scheduled_cards (id, vault_id, user_id, send_at, payload, remind, remind_scope, sent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
        .bind(id, vaultId, userId, body.sendAt, payload, remind ? 1 : 0, remindScope, at, at)
        .run();
    } catch (err) {
      if (isConstraintError(err)) return c.json({ error: 'Scheduled message ID already exists' }, 409);
      throw err;
    }

    await wakeUsers(c.env.DB, [userId]);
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
    if (!nextPayload || utf8Bytes(nextPayload) > MAX_PAYLOAD_BYTES) return c.json({ error: 'Invalid scheduled entry' }, 400);
    const writable = await writableVault(c.env.DB, row.vault_id, userId);
    if (!writable) return c.json({ error: 'You cannot schedule messages in this space' }, 403);
    const isCipher = nextPayload.startsWith('e1:');
    if (writable.encrypted && !isCipher) return c.json({ error: 'Encrypted spaces require encrypted scheduled messages' }, 400);
    if (!writable.encrypted && isCipher) return c.json({ error: 'Plain spaces cannot store encrypted payloads' }, 400);
    if (!isCipher && !isValidPlainScheduledPayload(nextPayload)) {
      return c.json({ error: 'Invalid scheduled entry payload' }, 400);
    }

    const vault = await vaultPrivacyInfo(c.env.DB, row.vault_id);
    const nextRemind = typeof body?.remind === 'boolean' ? body.remind : row.remind !== 0;
    const rawScope: EntryReminderScope = isScope(body?.remindScope) ? body.remindScope : row.remind_scope;
    const nextScope: EntryReminderScope = rawScope === 'everyone' && (vault?.members ?? 1) > 1 ? 'everyone' : 'me';

    const updated = await c.env.DB.prepare(
      `UPDATE scheduled_cards SET send_at = ?, payload = ?, remind = ?, remind_scope = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND sent_at IS NULL RETURNING id`,
    )
      .bind(nextSendAt, nextPayload, nextRemind ? 1 : 0, nextScope, at, id, userId)
      .first<{ id: string }>();
    if (!updated) return c.json({ error: 'Scheduled message was already sent' }, 409);

    await wakeUsers(c.env.DB, [userId]);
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
    const out = await publishScheduledRow(c.env.DB, c.env, row, now(), pushFor(c.env), { deferOnSlowMode: false });
    if (!out.published) {
      if (out.reason === 'slow_mode') {
        const secs = Math.ceil((out.retryAfterMs ?? 1000) / 1000);
        return c.json({ error: `Slow mode is on — try again in ${secs}s` }, 429);
      }
      if (out.reason === 'forbidden') return c.json({ error: 'You can no longer post in this space' }, 403);
      return c.json({ error: 'Could not publish scheduled message' }, 409);
    }
    return c.json({ ok: true, cardId: out.cardId });
  });

  /** Cancels/deletes a pending scheduled message atomically. */
  app.delete('/scheduled-cards/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const deleted = await c.env.DB.prepare(`DELETE FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL RETURNING id`)
      .bind(id, userId)
      .first<{ id: string }>();
    if (!deleted) return c.json({ error: 'Scheduled message not found' }, 404);
    await wakeUsers(c.env.DB, [userId]);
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
