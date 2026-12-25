import type { Context, Hono } from 'hono';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { isTimeKey } from '../src/domain/dates';
import { parseLockedDisplay } from '../src/domain/lockedDisplay';
import { parsePayload } from '../src/domain/payload';
import { dueKey, fireAt, LATE, notification, reminderOf, type Reminder, type ReminderSettings } from '../src/domain/reminders';
import type { CardRecord } from '../src/domain/types';
import { CAN_WRITE_ACCESS, writableVault } from './access';
import { jsonColumn, type AppEnv, type Bindings, type Database } from './db';
import { isPublicWebUrl } from './unfurl';
import { b64url, validVapidKeys, webPushSender, type PushTarget, type SendPush, type VapidKeys } from './webpush';

/**
 * Due-date reminders. A browser that asks for them leaves a push subscription here, with its time zone and when it
 * wants them. As cards are pushed, open todos with a due date are noted (`syncReminders`); every few minutes the
 * scheduled run sends each one that's come due to the browsers of the people who can change it (`sendReminders`):
 * at its due time (or some minutes before), or for a todo with only a date, at a set time that day. The server
 * can't read an encrypted vault, so a device with it open works out its reminders and seals each for each browser
 * (src/reminders/sealed.ts), and the server sends those as they are (`sealed_reminders`).
 */

export { fireAt, localInstant, notification, reminderOf } from '../src/domain/reminders';

const DAY = 86_400_000;
/** How many browsers one account can have reminders on. */
const MAX_SUBSCRIPTIONS = 20;
/** How many sealed reminders a device may leave for one vault at once: the nearest, as it sends them. */
export const MAX_SEALED = 500;
/** A sealed notification, base64url: a reminder's few hundred bytes, with room to spare. */
const MAX_SEALED_BODY = 6000;

/** Keeps the reminders in step with cards just written: noted, changed, or gone. */
export async function syncReminders(db: Database, records: CardRecord[]): Promise<void> {
  if (!records.length) return;
  const statements = records.map((r) => {
    let reminder: Reminder | null = null;
    if (!r.deleted && !r.payload.startsWith('e1:')) {
      try {
        reminder = reminderOf(parsePayload(r.payload));
      } catch {
        // Not a card this server can read.
      }
    }
    // One the server can read now, or gone, has no sealed reminders left.
    const unsealed = r.deleted || !r.payload.startsWith('e1:') ? [db.prepare(`DELETE FROM sealed_reminders WHERE card_id = ?`).bind(r.id)] : [];
    const kept = reminder
      ? db
          .prepare(
            `INSERT INTO reminders (card_id, vault_id, title, due, due_time) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(card_id) DO UPDATE SET vault_id = excluded.vault_id, title = excluded.title, due = excluded.due, due_time = excluded.due_time`,
          )
          .bind(r.id, r.vault_id, reminder.title.slice(0, 200), reminder.due, reminder.due_time)
      : db.prepare(`DELETE FROM reminders WHERE card_id = ?`).bind(r.id);
    const dropEntryReminders = r.deleted ? [db.prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND sent_at IS NULL`).bind(r.id)] : [];
    return [kept, ...unsealed, ...dropEntryReminders];
  });
  await db.batch(statements.flat());
}

export const isTimeZone = (zone: unknown): zone is string => {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

interface Subscription extends PushTarget, ReminderSettings {
  id: string;
  user_id: string;
}

const dateKeyUtc = (at: number) => new Date(at).toISOString().slice(0, 10);
/** Cap push subrequests per 5-minute cron invocation to stay well inside Cloudflare Workers' 50-subrequest limit. */
const MAX_PUSHES_PER_RUN = 25;
const REMINDER_PAGE_SIZE = 200;
const MAX_SCAN_PAGES = 10;

/**
 * Sends the reminders that have come due and not been sent, to the browsers of the people who can change each todo
 * (owners and editors of its vault). A browser that's gone for good is forgotten. Gives how many were sent.
 */
export async function sendReminders(db: Database, send: SendPush, now: number): Promise<number> {
  // Fast exit when no device has subscribed to push notifications (avoids scanning due reminders 288x/day).
  const hasSub = await db.prepare(`SELECT 1 AS yes FROM push_subscriptions LIMIT 1`).first<{ yes: number }>();
  if (!hasSub) return 0;

  let sent = 0;
  let pushes = 0;
  const gone = new Set<string>();
  const sentRows: { cardId: string; subId: string; dueKey: string }[] = [];
  const corruptSealed: { cardId: string; subId: string }[] = [];

  // Due dates are local days; [now - DAY - LATE, now + DAY] covers UTC-12..UTC+14 plus the LATE grace window.
  const minDue = dateKeyUtc(now - DAY - LATE);
  const maxDue = dateKeyUtc(now + DAY);

  try {
    let cursorDue = '';
    let cursorCard = '';
    let cursorSub = '';
    for (let page = 0; page < MAX_SCAN_PAGES && pushes < MAX_PUSHES_PER_RUN; page++) {
      const { results } = await db
        .prepare(
          `SELECT r.card_id, r.title, r.due, r.due_time, c.payload AS card_payload, v.chat_settings,
                  (v.lock = 'pin' OR vm.pin_hash IS NOT NULL OR vm.encryption IS NOT NULL) AS pinned,
                  (CASE WHEN vm.role = 'owner' THEN v.hidden ELSE COALESCE(vm.hidden, 0) END) AS is_hidden,
                  (CASE WHEN vm.role = 'owner' THEN v.locked_display ELSE vm.locked_display END) AS locked_display,
                  s.id, s.user_id, s.endpoint, s.p256dh, s.auth, s.time_zone, s.locale, s.remind_at, s.lead_minutes
           FROM reminders r
           JOIN cards c ON c.id = r.card_id AND c.vault_id = r.vault_id AND c.deleted = 0
             AND (c.expires_at IS NULL OR c.expires_at > ?)
             AND (CASE WHEN substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) THEN COALESCE(json_extract(c.payload, '$.viewOnce'), 0) = 0 ELSE 1 END)
           JOIN vaults v ON v.id = r.vault_id AND v.encryption IS NULL
           JOIN vault_access m ON m.vault_id = r.vault_id AND ${CAN_WRITE_ACCESS('m')}
           JOIN vault_members vm ON vm.vault_id = r.vault_id AND vm.user_id = m.user_id
           JOIN push_subscriptions s ON s.user_id = m.user_id
           WHERE r.due BETWEEN ? AND ?
             AND (r.due > ? OR (r.due = ? AND (r.card_id > ? OR (r.card_id = ? AND s.id > ?))))
             AND NOT EXISTS (SELECT 1 FROM reminders_sent x WHERE x.card_id = r.card_id AND x.subscription_id = s.id AND x.due_key = r.due || ' ' || COALESCE(r.due_time, ''))
           ORDER BY r.due ASC, r.card_id ASC, s.id ASC
           LIMIT ?`,
        )
        .bind(now, minDue, maxDue, cursorDue, cursorDue, cursorCard, cursorCard, cursorSub, REMINDER_PAGE_SIZE)
        .all<
          Reminder &
            Subscription & {
              card_id: string;
              card_payload: string;
              chat_settings: string | null;
              pinned: number;
              is_hidden: number;
              locked_display: string | null;
            }
        >();
      if (!results.length) break;

      for (const row of results) {
        cursorDue = row.due;
        cursorCard = row.card_id;
        cursorSub = row.id;
        if (pushes >= MAX_PUSHES_PER_RUN) break;
        if (gone.has(row.id)) continue;
        // Skip plaintext cards that have expired via legacy `expiresAt` or space `autoDeleteSeconds` even before cron prunes them.
        if (row.card_payload && !row.card_payload.startsWith('e1:')) {
          try {
            const parsed = parsePayload(row.card_payload);
            const exp = effectiveExpiresAt(parsed, jsonColumn(row.chat_settings, parseVaultChatSettings));
            if (parsed.viewOnce || (exp !== null && exp <= now)) continue;
          } catch {
            // Ignore malformed payloads.
          }
        }
        const at = fireAt(row, row);
        if (at > now) continue;
        if (now - at > LATE) {
          // Record expired reminders as handled so stale rows don't accumulate and starve future scans.
          sentRows.push({ cardId: row.card_id, subId: row.id, dueKey: dueKey(row) });
          continue;
        }
        pushes++;
        let outcome: 'sent' | 'gone' | 'failed';
        let message: ReturnType<typeof notification>;
        if (row.pinned) {
          if (row.is_hidden) {
            message = { title: 'Notes', body: 'Reminder', url: '/vaults/hidden', tag: 'due:private' };
          } else {
            const ld = jsonColumn(row.locked_display, parseLockedDisplay);
            if (ld?.style === 'disguise' && ld.name) {
              message = { title: ld.name, body: ld.preview || 'Reminder', url: '/journal', tag: 'due:private' };
            } else {
              message = { title: 'Private reminder', body: 'Open Notes to view.', url: `/journal/${row.card_id}`, tag: `due:${row.card_id}` };
            }
          }
        } else {
          message = notification(row.card_id, row, row);
        }
        try {
          outcome = await send(row, message);
        } catch (err) {
          console.error('Reminder push failed', err);
          continue;
        }
        if (outcome === 'gone') {
          gone.add(row.id);
          continue;
        }
        // A failed send is tried again on the next run, until it's too late.
        if (outcome === 'failed') continue;
        sent++;
        sentRows.push({ cardId: row.card_id, subId: row.id, dueKey: dueKey(row) });
      }
      if (results.length < REMINDER_PAGE_SIZE) break;
    }

    if (pushes < MAX_PUSHES_PER_RUN) {
      // Those a device sealed, for todos in an encrypted vault: sent as they are, to the browser each was sealed for, while
      // the todo is still in that vault and its owner (or an editor) still in it.
      const { results: sealed } = await db
        .prepare(
          `SELECT r.card_id, r.fire_at, r.body, s.id, s.endpoint, s.p256dh, s.auth
           FROM sealed_reminders r
           JOIN push_subscriptions s ON s.id = r.subscription_id
           JOIN vaults v ON v.id = r.vault_id AND v.encryption IS NOT NULL
           JOIN vault_access m ON m.vault_id = r.vault_id AND m.user_id = s.user_id AND ${CAN_WRITE_ACCESS('m')}
           JOIN cards c ON c.id = r.card_id AND c.vault_id = r.vault_id AND c.deleted = 0
             AND (c.expires_at IS NULL OR c.expires_at > ?)
           WHERE r.fire_at <= ? AND r.fire_at >= ?
             AND NOT EXISTS (SELECT 1 FROM reminders_sent x WHERE x.card_id = r.card_id AND x.subscription_id = s.id AND x.due_key = 'sealed ' || r.fire_at)
           ORDER BY r.fire_at ASC
           LIMIT ?`,
        )
        .bind(now, now, now - LATE, REMINDER_PAGE_SIZE)
        .all<PushTarget & { id: string; card_id: string; fire_at: number; body: string }>();
      for (const row of sealed) {
        if (pushes >= MAX_PUSHES_PER_RUN) break;
        if (gone.has(row.id)) continue;
        let payload: Uint8Array;
        try {
          if (row.body.length % 4 === 1) throw new Error('Invalid base64url length');
          payload = b64url.decode(row.body);
        } catch {
          corruptSealed.push({ cardId: row.card_id, subId: row.id });
          continue;
        }
        pushes++;
        let outcome: 'sent' | 'gone' | 'failed';
        try {
          outcome = await send(row, payload);
        } catch (err) {
          console.error('Sealed reminder push failed', err);
          continue;
        }
        if (outcome === 'gone') {
          gone.add(row.id);
          continue;
        }
        if (outcome === 'failed') continue;
        sent++;
        sentRows.push({ cardId: row.card_id, subId: row.id, dueKey: `sealed ${row.fire_at}` });
      }
    }
  } finally {
    const writes = [
      ...sentRows.map((r) =>
        db.prepare(`INSERT OR IGNORE INTO reminders_sent (card_id, subscription_id, due_key, sent_at) VALUES (?, ?, ?, ?)`).bind(r.cardId, r.subId, r.dueKey, now),
      ),
      ...corruptSealed.map((r) => db.prepare(`DELETE FROM sealed_reminders WHERE card_id = ? AND subscription_id = ?`).bind(r.cardId, r.subId)),
      ...(gone.size ? [db.prepare(`DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...gone]))] : []),
    ];
    if (writes.length) await db.batch(writes);
  }
  return sent;
}

interface SealedBody {
  card_id?: unknown;
  subscription_id?: unknown;
  fire_at?: unknown;
  body?: unknown;
}

/**
 * Replaces the sealed reminders a device left for one encrypted vault, for this account's browsers: what it worked
 * out from the vault's todos, open on it. Only for cards in that vault, and browsers of this account.
 */
async function replaceSealed(db: Database, userId: string, vaultId: string, input: unknown): Promise<{ kept: number } | { error: string; status: 400 | 404 }> {
  const vault = await writableVault(db, vaultId, userId);
  if (!vault) return { error: 'Space not found', status: 404 };
  if (!vault.encrypted) return { error: 'The server reminds of an open space’s todos itself', status: 400 };
  const list = (input as { reminders?: unknown } | null)?.reminders;
  if (!Array.isArray(list) || list.length > MAX_SEALED) return { error: 'Give the reminders as a list', status: 400 };
  const [{ results: subs }, { results: cards }] = await Promise.all([
    db.prepare(`SELECT id FROM push_subscriptions WHERE user_id = ?`).bind(userId).all<{ id: string }>(),
    db.prepare(`SELECT id FROM cards WHERE vault_id = ? AND deleted = 0`).bind(vaultId).all<{ id: string }>(),
  ]);
  const mine = new Set(subs.map((s) => s.id));
  const here = new Set(cards.map((c) => c.id));
  const rows: { card_id: string; subscription_id: string; fire_at: number; body: string }[] = [];
  for (const item of list as SealedBody[]) {
    const { card_id, subscription_id, fire_at, body } = item ?? {};
    if (typeof card_id !== 'string' || typeof subscription_id !== 'string' || !Number.isSafeInteger(fire_at) || !isValidB64Url(body, MAX_SEALED_BODY)) return { error: 'Not a sealed reminder', status: 400 };
    // A card not synced yet, or a browser turned off since: left for the next time.
    if (here.has(card_id) && mine.has(subscription_id)) rows.push({ card_id, subscription_id, fire_at: fire_at as number, body });
  }
  await db.batch([
    db.prepare(`DELETE FROM sealed_reminders WHERE vault_id = ? AND subscription_id IN (SELECT id FROM push_subscriptions WHERE user_id = ?)`).bind(vaultId, userId),
    ...rows.map((r) =>
      db
        .prepare(`INSERT OR REPLACE INTO sealed_reminders (card_id, subscription_id, vault_id, fire_at, body) VALUES (?, ?, ?, ?, ?)`)
        .bind(r.card_id, r.subscription_id, vaultId, r.fire_at, r.body),
    ),
  ]);
  return { kept: rows.length };
}

/** The server's VAPID keys, when its owner has set them. */
export function vapidKeys(env: Pick<Bindings, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY'>): VapidKeys | null {
  const keys = { publicKey: env.VAPID_PUBLIC_KEY?.trim(), privateKey: env.VAPID_PRIVATE_KEY?.trim() };
  return validVapidKeys(keys) ? keys : null;
}

/** Who sends: the app's address, as push services ask for a way to reach the sender. */
export const pushSubject = (env: Pick<Bindings, 'PUSH_SUBJECT'>) => env.PUSH_SUBJECT || 'https://notes-app.yuncheng-dev.workers.dev';

/** The scheduled run's part: send what's due, when the server can. */
export async function runReminders(env: Bindings, now: number, fetcher: typeof fetch = fetch): Promise<number> {
  const keys = vapidKeys(env);
  if (!keys) return 0;
  return sendReminders(env.DB, webPushSender(keys, pushSubject(env), () => now, fetcher), now);
}

async function subscriptionId(endpoint: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  return [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface SubscriptionBody {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown };
  timeZone?: unknown;
  locale?: unknown;
  remindAt?: unknown;
  lead?: unknown;
}

const LEADS = [0, 5, 10, 15, 30, 60, 120];

const isPushEndpoint = (v: unknown): v is string => {
  if (typeof v !== 'string' || v.length > 2000 || !isPublicWebUrl(v)) return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
};

const isKey = (v: unknown, max: number): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+=*$/.test(v) && v.length <= max;

const isValidB64Url = (v: unknown, max: number): v is string => {
  if (!isKey(v, max) || v.length % 4 === 1) return false;
  try {
    b64url.decode(v);
    return true;
  } catch {
    return false;
  }
};

/**
 * Routes for a signed-in browser: the server's public key (null until reminders are set up), keeping this browser's
 * subscription and its settings, taking it off, and a test reminder sent to every browser of this account.
 */
export function reminderRoutes(app: Hono<AppEnv>, now: () => number, fetcher?: typeof fetch) {
  app.get('/push/key', (c) => c.json({ key: vapidKeys(c.env)?.publicKey ?? null }));

  /** This account's browsers with reminders on, with the keys a device seals an encrypted vault's reminders to. */
  app.get('/push/subscriptions', async (c) => {
    const { results } = await c.env.DB.prepare(`SELECT id, p256dh, auth, time_zone, locale, remind_at, lead_minutes FROM push_subscriptions WHERE user_id = ? ORDER BY id`)
      .bind(c.get('user').id)
      .all();
    return c.json({ subscriptions: results });
  });

  app.put('/vaults/:id/sealed-reminders', async (c) => {
    const result = await replaceSealed(c.env.DB, c.get('user').id, c.req.param('id'), await c.req.json().catch(() => null));
    return 'error' in result ? c.json({ error: result.error }, result.status) : c.json(result);
  });

  app.put('/push/subscription', async (c) => {
    const body = (await c.req.json().catch(() => null)) as SubscriptionBody | null;
    if (!body || !isPushEndpoint(body.endpoint) || !isKey(body.keys?.p256dh, 200) || !isKey(body.keys?.auth, 100)) return c.json({ error: 'Not a push subscription' }, 400);
    const zone = isTimeZone(body.timeZone) ? body.timeZone : 'UTC';
    const locale = typeof body.locale === 'string' && /^[A-Za-z0-9-]{2,35}$/.test(body.locale) ? body.locale : 'en';
    const remindAt = isTimeKey(body.remindAt) ? body.remindAt : '09:00';
    const lead = typeof body.lead === 'number' && LEADS.includes(body.lead) ? body.lead : 0;
    const user = c.get('user').id;
    const { results } = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ? AND endpoint != ?`).bind(user, body.endpoint).all<{ n: number }>();
    if ((results[0]?.n ?? 0) >= MAX_SUBSCRIPTIONS) return c.json({ error: 'Reminders are on in too many browsers. Turn them off in one first.' }, 409);
    // A browser shared by two accounts reminds the one signed in last; drop stale sealed reminders if owner or keys changed.
    const subId = await subscriptionId(body.endpoint);
    const prev = await c.env.DB.prepare(`SELECT id, user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?`)
      .bind(body.endpoint)
      .first<{ id: string; user_id: string; p256dh: string; auth: string }>();
    const changed = !!prev && (prev.user_id !== user || prev.p256dh !== body.keys!.p256dh || prev.auth !== body.keys!.auth);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, time_zone, locale, remind_at, lead_minutes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, time_zone = excluded.time_zone,
           locale = excluded.locale, remind_at = excluded.remind_at, lead_minutes = excluded.lead_minutes`,
      ).bind(subId, user, body.endpoint, body.keys!.p256dh, body.keys!.auth, zone, locale, remindAt, lead, now()),
      ...(changed
        ? [
            c.env.DB.prepare(`DELETE FROM sealed_reminders WHERE subscription_id = ?`).bind(prev.id),
            c.env.DB.prepare(`DELETE FROM reminders_sent WHERE subscription_id = ?`).bind(prev.id),
          ]
        : []),
    ]);
    return c.json({ ok: true });
  });

  app.delete('/push/subscription', async (c) => {
    const body = (await c.req.json().catch(() => null)) as SubscriptionBody | null;
    if (!body || typeof body.endpoint !== 'string') return c.json({ error: 'Which browser?' }, 400);
    await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?`).bind(body.endpoint, c.get('user').id).run();
    return c.json({ ok: true });
  });

  app.post('/push/test', async (c: Context<AppEnv>) => {
    const keys = vapidKeys(c.env);
    if (!keys) return c.json({ error: 'Reminders aren’t set up on this server' }, 503);
    const send = webPushSender(keys, pushSubject(c.env), now, fetcher);
    const { results } = await c.env.DB.prepare(`SELECT * FROM push_subscriptions WHERE user_id = ?`).bind(c.get('user').id).all<Subscription>();
    let sent = 0;
    for (const sub of results) {
      const outcome = await send(sub, { title: 'Reminders are on', body: 'Due todos will show here.', url: '/calendar', tag: 'test' });
      if (outcome === 'sent') sent++;
      if (outcome === 'gone') await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(sub.id).run();
    }
    return c.json({ sent, browsers: results.length });
  });
}
