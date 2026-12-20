import type { Hono, Context } from 'hono';
import { DAY } from '../src/domain/dates';
import {
  isReportKind,
  isResolved,
  parseDetails,
  REPORT_KINDS,
  REPORT_SHOTS,
  REPORT_WORDS,
  SHOT_BYTES,
  type FullReport,
  type NewShot,
  type Report,
  type ReportMessage,
  type ReportKind,
  type ReportShot,
  type ReportsSummary,
  type ReportStatus,
} from '../src/domain/reports';
import type { Account } from '../src/sync/protocol';
import { pushSender } from './chatNotify';
import { jsonColumn, type AppEnv, type Bindings, type Database, type Statement } from './db';
import { fillReportsSpace, showStatus, takeBack } from './reportsSpace';
import type { PushTarget, SendPush } from './webpush';

/**
 * Problems and suggestions people send from inside the app. The person sees their own, with what's said under them.
 * Everyone's are in a space of the owner's (server/reportsSpace.ts), and their coding agent reads them over MCP (server/reportsMcp.ts).
 */

/** Reports and messages one account may send in a day. */
export const REPORTS_A_DAY = 20;
export const MESSAGES_A_DAY = 60;
/** A report's screenshots go this long after it's done or closed. */
export const SHOT_DAYS = 90;

export const ownerEmails = (env: Pick<Bindings, 'OWNER_EMAILS'>) =>
  (env.OWNER_EMAILS ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((e) => e.toLowerCase());

/** Whether this account runs the app: its email, which Google verified, is one the OWNER_EMAILS secret names. */
export const isOwner = (env: Pick<Bindings, 'OWNER_EMAILS'>, user: Pick<Account, 'email'>) => ownerEmails(env).includes(user.email.toLowerCase());

interface ReportRow {
  id: number;
  user_id: string;
  kind: ReportKind;
  body: string;
  details: string | null;
  platform: string;
  version: string;
  status: ReportStatus;
  created_at: number;
  updated_at: number;
  reporter_unread: number;
  owner_unread: number;
  name: string;
  email: string;
}

const toReport = (row: Omit<ReportRow, 'details'>, viewer: string, asOwner: boolean, shots: ReportShot[]): Report => ({
  id: row.id,
  kind: row.kind,
  body: row.body,
  status: row.status,
  platform: row.platform,
  version: row.version,
  created_at: row.created_at,
  updated_at: row.updated_at,
  unread: !!(row.user_id === viewer && row.reporter_unread) || !!(asOwner && row.owner_unread),
  from: { name: row.name, email: row.email },
  mine: row.user_id === viewer,
  shots,
});

/** An account's own reports, or with `all`, everyone's. The newest change first. */
export async function listReports(
  db: Database,
  viewer: string,
  all: boolean,
  filter?: { status?: ReportStatus | 'unresolved' | 'all'; kind?: ReportKind },
): Promise<Report[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (!all) {
    where.push('r.user_id = ?');
    binds.push(viewer);
  }
  if (filter?.status && filter.status !== 'all') {
    if (filter.status === 'unresolved') {
      where.push(`r.status NOT IN ('done', 'closed')`);
    } else {
      where.push('r.status = ?');
      binds.push(filter.status);
    }
  }
  if (filter?.kind) {
    where.push('r.kind = ?');
    binds.push(filter.kind);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { results } = await db
    .prepare(
      `SELECT r.id, r.user_id, r.kind, r.body, r.platform, r.version, r.status, r.created_at, r.updated_at, r.reporter_unread, r.owner_unread, u.name, u.email FROM reports r JOIN users u ON u.id = r.user_id ${clause} ORDER BY r.updated_at DESC, r.id DESC LIMIT 500`,
    )
    .bind(...binds)
    .all<Omit<ReportRow, 'details'>>();
  return results.map((row) => toReport(row, viewer, all, []));
}

/** One report with all that's said under it. Notes kept for the owner show only to the owner; someone else's is null. */
export async function getReport(db: Database, id: number, viewer: string, asOwner: boolean): Promise<FullReport | null> {
  if (!Number.isSafeInteger(id)) return null;
  const row = await db.prepare(`SELECT r.*, u.name, u.email FROM reports r JOIN users u ON u.id = r.user_id WHERE r.id = ?`).bind(id).first<ReportRow>();
  if (!row || (!asOwner && row.user_id !== viewer)) return null;
  const [messages, shots] = await Promise.all([
    db.prepare(`SELECT id, author, app, body, created_at FROM report_messages WHERE report_id = ? ${asOwner ? '' : `AND author != 'note'`} ORDER BY id`).bind(id).all<Omit<ReportMessage, 'shots'>>(),
    db.prepare(`SELECT id, message_id, width, height FROM report_shots WHERE report_id = ? ORDER BY position`).bind(id).all<ReportShot & { message_id: number | null }>(),
  ]);
  const of = (message: number | null) => shots.results.filter((s) => s.message_id === message).map(({ id, width, height }) => ({ id, width, height }));
  return {
    ...toReport(row, viewer, asOwner, of(null)),
    details: jsonColumn(row.details, parseDetails),
    messages: messages.results.map((m) => ({ ...m, shots: of(m.id) })),
  };
}

type PushEnv = Parameters<typeof pushSender>[0] & Pick<Bindings, 'OWNER_EMAILS'>;

async function pushTo(db: Database, env: PushEnv, where: string, values: string[], message: { title: string; body: string; url: string; tag: string }, now: number, override?: SendPush) {
  const send = values.length ? pushSender(env, now, override) : null;
  if (!send) return;
  const { results } = await db
    .prepare(`SELECT s.id, s.endpoint, s.p256dh, s.auth FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE ${where}`)
    .bind(...values)
    .all<PushTarget & { id: string }>();
  for (const sub of results) {
    if ((await send(sub, message)) === 'gone') await db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(sub.id).run();
  }
}

const snippet = (text: string) => (text.length > 140 ? `${text.slice(0, 139)}…` : text);
const about = (id: number) => ({ url: `/feedback/${id}`, tag: `report:${id}` });

export interface OwnerChange {
  status?: ReportStatus;
  /** Said to the person who sent it. */
  reply?: string;
  /** The entry the owner wrote it in, when it's from their Reports space. */
  card?: string;
  /** Kept for the owner alone. */
  note?: string;
}

/**
 * The owner's side of a report: where it stands, an answer, a note. The person is told of an answer, and of it being
 * done; the other changes wait for them to look. False when there's no such report.
 */
export async function changeReport(db: Database, env: PushEnv, id: number, change: OwnerChange, by: { user: Account; app: string | null }, now: number, send?: SendPush): Promise<boolean> {
  const row = await db.prepare(`SELECT user_id, status, kind, resolved_at FROM reports WHERE id = ?`).bind(id).first<{ user_id: string; status: ReportStatus; kind: ReportKind; resolved_at: number | null }>();
  if (!row) return false;
  const status = change.status ?? row.status;
  const moved = status !== row.status;
  const tell = row.user_id !== by.user.id && (moved || !!change.reply);
  const say = (author: ReportMessage['author'], body: string, card: string | null = null) =>
    db.prepare(`INSERT INTO report_messages (report_id, author, app, body, created_at, card_id) VALUES (?, ?, ?, ?, ?, ?)`).bind(id, author, by.app, body, now, card);
  await db.batch([
    db
      .prepare(`UPDATE reports SET status = ?, resolved_at = ?, updated_at = ?, reporter_unread = MAX(reporter_unread, ?), owner_unread = 0 WHERE id = ?`)
      .bind(status, isResolved(status) ? (row.resolved_at ?? now) : null, now, tell ? 1 : 0, id),
    ...(change.note ? [say('note', change.note)] : []),
    ...(change.reply ? [say('owner', change.reply, change.card)] : []),
  ]);
  // The space is the owner's view of it: trouble there doesn't undo what's been done.
  await (change.reply && !change.card ? fillReportsSpace(db, env, now, send) : Promise.resolve())
    .then(() => (moved ? showStatus(db, id, now) : undefined))
    .catch((err) => console.error('Could not update the Reports space', err));
  if (tell && (change.reply || (moved && status === 'done'))) {
    const title = moved && status === 'done' ? `Your ${REPORT_KINDS[row.kind].toLowerCase()} is done` : `An answer to your ${REPORT_KINDS[row.kind].toLowerCase()}`;
    await pushTo(db, env, 'u.id = ?', [row.user_id], { title, body: snippet(change.reply ?? ''), ...about(id) }, now, send).catch((err) => console.error('Report push failed', err));
  }
  return true;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function isDecodableBase64(data: string): boolean {
  if (data.length % 4 === 1 || !BASE64.test(data)) return false;
  try {
    atob(data);
    return true;
  } catch {
    return false;
  }
}

/** The screenshots in a request, or null when one isn't a picture the app would send. */
function readShots(value: unknown): NewShot[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > REPORT_SHOTS) return null;
  const side = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) <= 10_000;
  const ok = (s: Partial<NewShot> | null): s is NewShot =>
    !!s &&
    typeof s === 'object' &&
    !Array.isArray(s) &&
    (s.mime === 'image/jpeg' || s.mime === 'image/png' || s.mime === 'image/webp') &&
    side(s.width) &&
    side(s.height) &&
    typeof s.data === 'string' &&
    s.data.length <= Math.ceil(SHOT_BYTES / 3) * 4 &&
    isDecodableBase64(s.data);
  return value.every(ok) ? value : null;
}

const keepShots = (db: Database, shots: NewShot[], report: string, message: string, values: unknown[]): Statement[] =>
  shots.map((s, i) =>
    db
      .prepare(`INSERT INTO report_shots (id, report_id, message_id, position, mime, width, height, data) VALUES (?, ${report}, ${message}, ?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), ...values, i, s.mime, s.width, s.height, s.data),
  );

const words = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim().length <= REPORT_WORDS ? v.trim() : null);
const label = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : fallback);

export function reportRoutes(app: Hono<AppEnv>, now: () => number, sendPush?: SendPush) {
  /** Runs after the answer is sent where the server can, so a slow push service holds nobody up. */
  const later = async (c: Context<AppEnv>, work: Promise<unknown>) => {
    const safe = work.catch((err) => console.error('Could not put a report in the Reports space', err));
    if (sendPush) return void (await safe);
    try {
      c.executionCtx.waitUntil(safe);
    } catch {
      await safe;
    }
  };
  const missing = (c: Context<AppEnv>) => c.json({ error: 'Not found' }, 404);

  app.get('/reports/summary', async (c) => {
    const user = c.get('user');
    const row = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM reports WHERE user_id = ? AND reporter_unread = 1`).bind(user.id).first<{ n: number }>();
    return c.json<ReportsSummary>({ unread: row?.n ?? 0, ...(isOwner(c.env, user) ? { owner: true } : {}) });
  });

  app.get('/reports', async (c) => c.json({ reports: await listReports(c.env.DB, c.get('user').id, false) }));

  app.post('/reports', async (c) => {
    const user = c.get('user');
    const db = c.env.DB;
    const raw = await c.req.json<unknown>().catch(() => null);
    const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const body = words(p?.body);
    const shots = readShots(p?.shots);
    if (!p || !isReportKind(p.kind) || !body || !shots || typeof p.client_id !== 'string' || !/^[\w-]{8,64}$/.test(p.client_id)) return c.json({ error: 'That report can’t be sent as it is' }, 400);
    const sent = () => db.prepare(`SELECT id FROM reports WHERE user_id = ? AND client_id = ?`).bind(user.id, p.client_id).first<{ id: number }>();
    const before = await sent();
    if (before) return c.json({ id: before.id });
    const at = now();
    const since = at - DAY;
    const [todayLive, todayDeleted] = await Promise.all([
      db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE user_id = ? AND created_at > ?`).bind(user.id, since).first<{ n: number }>(),
      // Also count deleted report tombstones in the Reports space (excluding still-live closed reports) so delete-and-resubmit can't bypass daily quotas.
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM cards
           WHERE vault_id LIKE 'reports-%' AND deleted = 1 AND updated_at > ?
             AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.card_id = cards.id)
             AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') END = 'todo'
             AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.author.id') END = ?
             AND CASE WHEN json_valid(payload) THEN CAST(json_extract(payload, '$.createdAt') AS INTEGER) ELSE 0 END > ?`,
        )
        .bind(since, user.id, since)
        .first<{ n: number }>(),
    ]);
    if ((todayLive?.n ?? 0) + (todayDeleted?.n ?? 0) >= REPORTS_A_DAY) {
      return c.json({ error: 'That’s a lot for one day. Try again tomorrow.' }, 429);
    }
    const details = parseDetails(p.details);
    try {
      await db.batch([
        db
          .prepare(`INSERT INTO reports (user_id, client_id, kind, body, details, platform, version, created_at, updated_at, owner_unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          // The owner's own isn't news to them.
          .bind(user.id, p.client_id, p.kind, body, details && JSON.stringify(details), label(p.platform, 'web'), label(p.version, 'unknown'), at, at, isOwner(c.env, user) ? 0 : 1),
        ...keepShots(db, shots, `(SELECT id FROM reports WHERE user_id = ? AND client_id = ?)`, 'NULL', [user.id, p.client_id]),
      ]);
    } catch (err) {
      if (String(err).includes('UNIQUE') || String(err).includes('SQLITE_CONSTRAINT')) {
        const raced = await sent();
        if (raced) return c.json({ id: raced.id });
      }
      throw err;
    }
    const created = await sent();
    if (!created) return missing(c);
    await later(c, fillReportsSpace(db, c.env, at, sendPush));
    return c.json({ id: created.id }, 201);
  });

  /** A screenshot. An `<img>` can't name its account in a header, so it's in the address (`?account=`). */
  app.get('/reports/shots/:id', async (c) => {
    const shot = await c.env.DB
      .prepare(`SELECT s.mime, s.data, r.user_id FROM report_shots s JOIN reports r ON r.id = s.report_id WHERE s.id = ?`)
      .bind(c.req.param('id'))
      .first<{ mime: string; data: string; user_id: string }>();
    if (!shot || shot.user_id !== c.get('user').id) return missing(c);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = Uint8Array.from(atob(shot.data), (ch) => ch.charCodeAt(0));
    } catch {
      return missing(c);
    }
    return c.body(bytes, 200, {
      'Content-Type': shot.mime,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
    });
  });

  /** Opening one is reading what's new in it. */
  app.get('/reports/:id', async (c) => {
    const user = c.get('user');
    const report = await getReport(c.env.DB, Number(c.req.param('id')), user.id, false);
    if (!report) return missing(c);
    if (report.unread) await c.env.DB.prepare(`UPDATE reports SET reporter_unread = 0 WHERE id = ?`).bind(report.id).run();
    return c.json(report);
  });

  /** More from the person who sent it. */
  app.post('/reports/:id/messages', async (c) => {
    const user = c.get('user');
    const db = c.env.DB;
    const report = await getReport(db, Number(c.req.param('id')), user.id, false);
    if (!report) return missing(c);
    const p = await c.req.json<Record<string, unknown>>().catch(() => null);
    const body = words(p?.body);
    const shots = readShots(p?.shots);
    if (!body || !shots) return c.json({ error: 'Write something first' }, 400);
    const at = now();
    const since = at - DAY;
    const [todayLive, todayDeleted] = await Promise.all([
      db
        .prepare(`SELECT COUNT(*) AS n FROM report_messages m JOIN reports r ON r.id = m.report_id WHERE r.user_id = ? AND m.author = 'reporter' AND m.created_at > ?`)
        .bind(user.id, since)
        .first<{ n: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM cards
           WHERE vault_id LIKE 'reports-%' AND deleted = 1 AND updated_at > ?
             AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') END = 'note'
             AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.author.id') END = ?
             AND CASE WHEN json_valid(payload) THEN CAST(json_extract(payload, '$.createdAt') AS INTEGER) ELSE 0 END > ?`,
        )
        .bind(since, user.id, since)
        .first<{ n: number }>(),
    ]);
    if ((todayLive?.n ?? 0) + (todayDeleted?.n ?? 0) >= MESSAGES_A_DAY) {
      return c.json({ error: 'That’s a lot for one day. Try again tomorrow.' }, 429);
    }
    let kept: { id: number } | null = null;
    try {
      kept = await db
        .prepare(`INSERT INTO report_messages (report_id, author, body, created_at) VALUES (?, 'reporter', ?, ?) RETURNING id`)
        .bind(report.id, body, at)
        .first<{ id: number }>();
      if (!kept) return missing(c);
      await db.batch([
        // Saying more about one that was done or closed opens it again: it isn't over for them.
        db
          .prepare(`UPDATE reports SET updated_at = ?, owner_unread = ?, resolved_at = NULL, status = CASE WHEN status IN ('done', 'closed') THEN 'open' ELSE status END WHERE id = ?`)
          .bind(at, isOwner(c.env, user) ? 0 : 1, report.id),
        ...keepShots(db, shots, '?', '?', [report.id, kept.id]),
      ]);
    } catch (err) {
      if (String(err).includes('FOREIGN KEY') || String(err).includes('SQLITE_CONSTRAINT')) return missing(c);
      throw err;
    }
    await later(c, fillReportsSpace(db, c.env, at, sendPush).then(() => showStatus(db, report.id, at)));
    const updated = await getReport(db, report.id, user.id, false);
    return updated ? c.json(updated) : missing(c);
  });

  /** Gone for good, with its messages and screenshots: its sender's to take back. */
  app.delete('/reports/:id', async (c) => {
    const own = await getReport(c.env.DB, Number(c.req.param('id')), c.get('user').id, false);
    if (!own) return missing(c);
    await takeBack(c.env.DB, own.id, now());
    const gone = await c.env.DB
      .prepare(`DELETE FROM reports WHERE id = ? AND user_id = ? RETURNING id`)
      .bind(Number(c.req.param('id')), c.get('user').id)
      .first<{ id: number }>();
    return gone ? c.json({ ok: true }) : missing(c);
  });
}
