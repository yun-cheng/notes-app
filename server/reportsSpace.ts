import { plainText, textToDoc, walk } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import { detailsText, isResolved, parseDetails, REPORT_KINDS, REPORT_WORDS, type ReportKind, type ReportMessage, type ReportStatus } from '../src/domain/reports';
import { EMPTY_DOC, type CardAuthor, type CardPayload, type CardRecord, type JSONNode } from '../src/domain/types';
import type { Account } from '../src/sync/protocol';
import { notifyNewMessages } from './chatNotify';
import { jsonColumn, type Bindings, type Database } from './db';
import { PHOTOS_CHANGED } from './photoVersions';
import { changeReport, isOwner, ownerEmails } from './reports';
import { pushRecords } from './sync';
import { createVault } from './vaults';
import type { Written } from './versions';
import type { SendPush } from './webpush';

/**
 * The owner's Reports space: each report a todo from the person who sent it, and what's said under it entries replying
 * to it. It's a shared space whose other member is the app itself (`BOT`), so every app already shows it as a chat,
 * counts what's new in it and notifies. The owner works in it as in any other: ticking a report off makes it done,
 * the Trash closes it, and a reply to it goes to the person, as replying to a forwarded message does in a support
 * bot. Their agent's changes show in it too. It starts closed to AI apps: what's in it was written by other people.
 */

const BOT = { id: 'app-reports', name: 'Reports', email: 'reports@app.invalid' };
export const reportsSpaceId = (ownerId: string) => `reports-${ownerId}`;
const tagId = (ownerId: string, kind: ReportKind) => `reports-${kind}-${ownerId}`;
/** Put on an owner's reply once it's with the person. */
export const SENT = '✅';
const ABOUT = 'Reply to a report to answer the person (✅ means it was sent). Ticking it off tells them it’s done.';
/** Reports and messages put in the space at once; the rest go with the next run. */
const AT_ONCE = 20;

type PushEnv = Pick<Bindings, 'OWNER_EMAILS' | 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'PUSH_SUBJECT'>;
type Owner = { id: string; name: string; picture: string | null };

/** The account the space is in: of those OWNER_EMAILS names, the first that has signed in. */
async function spaceOwner(db: Database, env: PushEnv): Promise<Owner | null> {
  const emails = ownerEmails(env);
  if (!emails.length) return null;
  const { results } = await db
    .prepare(`SELECT id, name, picture, lower(email) AS email FROM users WHERE lower(email) IN (${emails.map(() => '?').join(',')})`)
    .bind(...emails)
    .all<Owner & { email: string }>();
  return results.sort((a, b) => emails.indexOf(a.email) - emails.indexOf(b.email))[0] ?? null;
}

const write = (db: Database, by: string, record: CardRecord, now: number, onWritten?: (written: Written[]) => Promise<void>) =>
  pushRecords(db, by, [record], now, null, null, onWritten).then(([r]) => r.status);

/** Makes the space, or makes it again if the owner deleted it, with the app in it and a tag for each kind of report. */
async function ensureSpace(db: Database, owner: Owner, now: number): Promise<string | null> {
  const id = reportsSpaceId(owner.id);
  const there = await db
    .prepare(`SELECT 1 AS yes FROM vault_members m JOIN vaults v ON v.id = m.vault_id WHERE m.vault_id = ? AND m.user_id = ? AND v.owner_id = ?`)
    .bind(id, BOT.id, owner.id)
    .first();
  if (there) return id;
  const created = await createVault(db, owner.id, { id, name: 'Reports', pin: null, hidden: false, ai_access: 'off', chat: { description: ABOUT, archiveDoneDays: 30 } }, now);
  if ('error' in created) return null;
  await db.batch([
    // No Google account has this ID, so nobody can sign in as it.
    db.prepare(`INSERT INTO users (id, google_sub, email, name, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(BOT.id, `app:${BOT.id}`, BOT.email, BOT.name, now),
    // An admin, so a space where only admins write still takes reports.
    db.prepare(`INSERT INTO vault_members (vault_id, user_id, role, is_admin) VALUES (?, ?, 'editor', 1) ON CONFLICT DO NOTHING`).bind(id, BOT.id),
  ]);
  for (const kind of ['bug', 'idea'] as const) {
    const payload = { type: 'tag', title: REPORT_KINDS[kind], content: EMPTY_DOC, tags: [], pinned: false, scope: 'vault', createdAt: now } satisfies CardPayload;
    await write(db, owner.id, { id: tagId(owner.id, kind), vault_id: id, updated_at: now, deleted: false, seq: 0, payload: JSON.stringify(payload) }, now);
  }
  return id;
}

interface Shot {
  id: string;
  mime: string;
  width: number;
  height: number;
  size: number;
}

const author = (u: { id: string; name: string; picture: string | null }): CardAuthor => ({ id: u.id, name: u.name, ...(u.picture ? { picture: u.picture } : {}) });
const photo = (s: Shot): JSONNode => ({ type: 'photo', attrs: { id: s.id, alt: null, width: s.width, height: s.height } });
const paragraph = (text: string): JSONNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });

/**
 * Posts a metadata-only system card (such as a proactive monitoring alert) directly into the owner's
 * Reports space as the Reports bot, triggering normal unread counts and push notifications.
 */
export async function postOwnerSystemCard(
  db: Database,
  env: PushEnv,
  card: { id: string; title: string; lines: string[]; kind?: ReportKind },
  now: number,
  send?: SendPush,
): Promise<boolean> {
  const owner = await spaceOwner(db, env);
  if (!owner) return false;
  const space = await ensureSpace(db, owner, now);
  if (!space) return false;
  const bot = { id: BOT.id, name: BOT.name, picture: null };
  const payload: CardPayload = {
    type: 'todo',
    title: card.title,
    content: card.lines.length ? { type: 'doc', content: card.lines.map(paragraph) } : EMPTY_DOC,
    tags: card.kind ? [tagId(owner.id, card.kind)] : [],
    status: 'open',
    due: null,
    completedAt: null,
    createdAt: now,
    author: author(bot),
  };
  const record: CardRecord = {
    id: card.id,
    vault_id: space,
    updated_at: now,
    deleted: false,
    seq: 0,
    payload: JSON.stringify(payload),
  };
  const status = await write(db, BOT.id, record, now, async (written) => void (await notifyNewMessages(db, env, bot, written, now, send)));
  return status === 'ok' || status === 'conflict_server_won';
}

const enc = new TextEncoder();

/** Derives an owner-salted deterministic card ID so non-owners cannot pre-collide `cards.id` and DoS the Reports space. */
async function reportCardId(prefix: string, ownerId: string, seed: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`${ownerId}\0${prefix}\0${seed}`)));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `${prefix}-${hex}`;
}

/**
 * Puts the reports and messages that aren't in the owner's space there. After each new one, and every few minutes for
 * any that couldn't be: an owner who hasn't signed in yet, or a space they encrypted, which only their devices can
 * write in. Each is dated as it was sent, and only a fresh one notifies.
 */
export async function fillReportsSpace(db: Database, env: PushEnv, now: number, send?: SendPush): Promise<void> {
  const { results: reports } = await db
    .prepare(
      `SELECT r.id, r.user_id, r.client_id, r.kind, r.body, r.details, r.platform, r.version, r.status, r.created_at, r.resolved_at, u.name, u.picture
       FROM reports r JOIN users u ON u.id = r.user_id WHERE r.card_id IS NULL ORDER BY r.id LIMIT ${AT_ONCE}`,
    )
    .all<{ id: number; user_id: string; client_id: string; kind: ReportKind; body: string; details: string | null; platform: string; version: string; status: ReportStatus; created_at: number; resolved_at: number | null; name: string; picture: string | null }>();
  const unsaid = `FROM report_messages m JOIN reports r ON r.id = m.report_id JOIN users u ON u.id = r.user_id WHERE m.card_id IS NULL AND m.author != 'note'`;
  if (!reports.length && !(await db.prepare(`SELECT 1 AS yes ${unsaid} LIMIT 1`).first())) return;
  const owner = await spaceOwner(db, env);
  if (!owner) return;
  const space = await ensureSpace(db, owner, now);
  if (!space) return;

  const put = async (preferredId: string, from: Owner, at: number, payload: CardPayload, shots: Shot[]): Promise<string | null> => {
    let id = preferredId;
    let record = { id, vault_id: space, updated_at: at, deleted: false, seq: 0, payload: JSON.stringify(payload) };
    let status = await write(db, BOT.id, record, now, async (written) => void (await notifyNewMessages(db, env, from, written, now, send)));
    if (status === 'forbidden') {
      // If an unrelated vault already holds `id`, retry with a fresh UUID instead of stalling the whole queue.
      const clash = await db.prepare(`SELECT vault_id FROM cards WHERE id = ?`).bind(id).first<{ vault_id: string }>();
      if (clash && clash.vault_id !== space) {
        id = `report-${crypto.randomUUID()}`;
        record = { ...record, id };
        status = await write(db, BOT.id, record, now, async (written) => void (await notifyNewMessages(db, env, from, written, now, send)));
      }
    }
    // One already there, from a run cut short before it was noted, is as good.
    if (status !== 'ok' && status !== 'conflict_server_won') return null;
    // Its pictures stay in the report (`GET /attachments/:id`): no Drive file, as the owner may have no Drive.
    for (const s of shots) {
      await db
        .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, width, height, created_at, added_by) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
        .bind(s.id, owner.id, space, s.mime, s.size, s.width, s.height, at, from.id)
        .run();
    }
    return id;
  };
  const scrubRacedCard = async (cardId: string, shots: Shot[], isOwnerAuthor: boolean) => {
    await edit(
      db,
      cardId,
      now,
      (p) => (isOwnerAuthor ? { ...p, replyTo: null } : { ...p, title: 'Deleted by the person who sent it', content: EMPTY_DOC, pages: null, replyTo: null }),
      true,
    );
    const cleanup = [
      db.prepare(`DELETE FROM card_versions WHERE card_id = ? AND id < (SELECT MAX(id) FROM card_versions WHERE card_id = ?)`).bind(cardId, cardId),
      db.prepare(`DELETE FROM card_translations WHERE card_id = ?`).bind(cardId),
      ...shots.flatMap((s) => [
        db.prepare(`DELETE FROM attachments WHERE drive_file_id = '' AND id = ?`).bind(s.id),
        db.prepare(`DELETE FROM photo_vision WHERE photo_id = ?`).bind(s.id),
      ]),
    ];
    await db.batch(cleanup);
  };
  const shotsOf = async (report: number, message: number | null) =>
    (
      await db
        .prepare(`SELECT id, mime, width, height, length(data) * 3 / 4 AS size FROM report_shots WHERE report_id = ? AND message_id IS ? ORDER BY position`)
        .bind(report, message)
        .all<Shot>()
    ).results;

  for (const r of reports) {
    const from = { id: r.user_id, name: r.name, picture: r.picture };
    const shots = await shotsOf(r.id, null);
    const details = jsonColumn(r.details, parseDetails);
    const done = isResolved(r.status);
    // Their words as they are, never read as formatting: the first line is the todo, as one typed in the app.
    const [first, ...rest] = r.body.split('\n');
    const more = rest.join('\n').trim();
    const preferredCardId = await reportCardId('rpt', owner.id, `${r.id}:${r.client_id}:${r.user_id}`);
    const writtenId = await put(
      preferredCardId,
      from,
      r.created_at,
      {
        type: 'todo',
        title: first,
        content: { type: 'doc', content: [...(more ? (textToDoc(more).content ?? []) : []), ...shots.map(photo), paragraph(`#${r.id} · ${r.platform} · ${r.version}`)] },
        ...(details ? { pages: [{ type: 'doc', content: [{ type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text: detailsText(details) || '-' }] }] }] } : {}),
        tags: [tagId(owner.id, r.kind)],
        status: done ? 'done' : 'open',
        completedAt: done ? (r.resolved_at ?? r.created_at) : null,
        due: null,
        author: author(from),
        createdAt: r.created_at,
      },
      shots,
    );
    if (!writtenId) return;
    const linked = await db.prepare(`UPDATE reports SET card_id = ? WHERE id = ? RETURNING id`).bind(writtenId, r.id).first<{ id: number }>();
    if (!linked) {
      // Reporter deleted this report while `fillReportsSpace` was in flight: immediately scrub the raced card & attachments.
      await scrubRacedCard(writtenId, shots, false);
    }
  }

  const { results: messages } = await db
    .prepare(`SELECT m.id, m.report_id, m.author, m.body, m.created_at, r.card_id AS about, r.body AS about_body, u.id AS user_id, u.name, u.picture ${unsaid} AND r.card_id IS NOT NULL ORDER BY m.id LIMIT ${AT_ONCE}`)
    .all<{ id: number; report_id: number; author: ReportMessage['author']; body: string; created_at: number; about: string; about_body: string; user_id: string; name: string; picture: string | null }>();
  for (const m of messages) {
    const from = m.author === 'owner' ? owner : { id: m.user_id, name: m.name, picture: m.picture };
    const shots = await shotsOf(m.report_id, m.id);
    const preferredCardId = await reportCardId('rptm', owner.id, `${m.about}:${m.id}`);
    const writtenId = await put(
      preferredCardId,
      from,
      m.created_at,
      {
        type: 'note',
        title: '',
        content: { type: 'doc', content: [...(textToDoc(m.body).content ?? []), ...shots.map(photo)] },
        tags: [],
        author: author(from),
        replyTo: { id: m.about, authorName: m.name, preview: m.about_body.slice(0, 120) },
        ...(m.author === 'owner' ? { reactions: { [SENT]: [BOT.id] } } : {}),
        createdAt: m.created_at,
      },
      shots,
    );
    if (!writtenId) return;
    const linked = await db.prepare(`UPDATE report_messages SET card_id = ? WHERE id = ? RETURNING id`).bind(writtenId, m.id).first<{ id: number }>();
    if (!linked) {
      await scrubRacedCard(writtenId, shots, m.author === 'owner');
    }
  }
}

/** Changes an entry as its space's owner would, wherever they've moved it. One that can't be read here, in an encrypted space, is only sent to the Trash. */
async function edit(db: Database, card: string, now: number, change: (p: CardPayload, trashed: boolean) => CardPayload | null, deleted?: boolean): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await db
      .prepare(`SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, v.owner_id FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = ?`)
      .bind(card)
      .first<Omit<CardRecord, 'deleted'> & { deleted: number; owner_id: string }>();
    if (!row) return;
    const { owner_id, ...record } = row;
    const next = record.payload.startsWith('e1:') ? null : change(parsePayload(record.payload), !!record.deleted);
    if (!next && deleted === undefined) return;
    const status = await write(
      db,
      owner_id,
      { ...record, updated_at: Math.max(now, record.updated_at), deleted: deleted ?? !!record.deleted, ...(next ? { payload: JSON.stringify(next) } : {}) },
      now,
    );
    if (status !== 'retry') return;
  }
}

/** Ticks a report's entry, or unticks it, once it's been resolved or opened again somewhere else. One in the Trash stays as it was, to come back so. */
export async function showStatus(db: Database, report: number, now: number): Promise<void> {
  const row = await db.prepare(`SELECT card_id, status FROM reports WHERE id = ?`).bind(report).first<{ card_id: string | null; status: ReportStatus }>();
  if (!row?.card_id) return;
  const done = isResolved(row.status);
  await edit(db, row.card_id, now, (p, trashed) => (!trashed && p.type === 'todo' && (p.status === 'done') !== done ? { ...p, status: done ? 'done' : 'open', completedAt: done ? now : null } : null));
}

const withoutPhotos = (doc: JSONNode, ids: ReadonlySet<string>): JSONNode => ({
  ...doc,
  ...(doc.content ? { content: doc.content.filter((n) => !(n.type === 'photo' && ids.has(String(n.attrs?.id)))).map((n) => withoutPhotos(n, ids)) } : {}),
});

const cardsOf = async (db: Database, report: number) =>
  (
    await db
      .prepare(`SELECT card_id, 'reporter' AS author FROM reports WHERE id = ?1 AND card_id IS NOT NULL UNION ALL SELECT card_id, author FROM report_messages WHERE report_id = ?1 AND card_id IS NOT NULL`)
      .bind(report)
      .all<{ card_id: string; author: ReportMessage['author'] }>()
  ).results;

const FORGET_SHOTS = `DELETE FROM attachments WHERE drive_file_id = '' AND id IN (SELECT id FROM report_shots WHERE report_id = ?)`;
const FORGET_SHOT_VISION = `DELETE FROM photo_vision WHERE photo_id IN (SELECT id FROM report_shots WHERE report_id = ?)`;

/** Its sender took a report back: their words and pictures go from the space too, and from its history. Before the report itself goes. */
export async function takeBack(db: Database, report: number, now: number): Promise<void> {
  for (const { card_id, author } of await cardsOf(db, report)) {
    await edit(
      db,
      card_id,
      now,
      (p) => (author === 'owner' ? { ...p, replyTo: null } : { ...p, title: 'Deleted by the person who sent it', content: EMPTY_DOC, pages: null, replyTo: null }),
      true,
    );
    await db.batch([
      db.prepare(`DELETE FROM card_versions WHERE card_id = ? AND id < (SELECT MAX(id) FROM card_versions WHERE card_id = ?)`).bind(card_id, card_id),
      db.prepare(`DELETE FROM card_translations WHERE card_id = ?`).bind(card_id),
    ]);
  }
  await db.batch([db.prepare(FORGET_SHOTS).bind(report), db.prepare(FORGET_SHOT_VISION).bind(report)]);
}

/** Screenshots of reports resolved before `before` go, from their entries too, along with any orphaned report attachments. */
export async function removeOldShots(db: Database, before: number, now: number): Promise<void> {
  const { results } = await db.prepare(`SELECT DISTINCT s.report_id AS id FROM report_shots s JOIN reports r ON r.id = s.report_id WHERE r.resolved_at < ? LIMIT 50`).bind(before).all<{ id: number }>();
  for (const { id } of results) {
    const shots = new Set((await db.prepare(`SELECT id FROM report_shots WHERE report_id = ?`).bind(id).all<{ id: string }>()).results.map((s) => s.id));
    for (const { card_id } of await cardsOf(db, id)) {
      await edit(db, card_id, now, (p) => {
        let has = false;
        walk(p.content, (n) => void (has ||= n.type === 'photo' && shots.has(String(n.attrs?.id))));
        return has ? { ...p, content: withoutPhotos(p.content, shots) } : null;
      });
    }
    await db.batch([
      db.prepare(FORGET_SHOTS).bind(id),
      db.prepare(PHOTOS_CHANGED('vision', `SELECT vault_id FROM photo_vision WHERE photo_id IN (SELECT id FROM report_shots WHERE report_id = ?)`)).bind(id),
      db.prepare(FORGET_SHOT_VISION).bind(id),
      db.prepare(`DELETE FROM report_shots WHERE report_id = ?`).bind(id),
    ]);
  }
  // Prune any orphaned report-space attachments and photo_vision rows left behind by reporter account deletion or raced deletes.
  // Use case-sensitive `GLOB 'reports-*'` so SQLite uses `attachments_vault` and `photo_vision_changed` instead of full table scans.
  await db.batch([
    db.prepare(
      `DELETE FROM attachments
       WHERE drive_file_id = '' AND vault_id GLOB 'reports-*'
         AND NOT EXISTS (SELECT 1 FROM report_shots s WHERE s.id = attachments.id)`,
    ),
    db.prepare(
      PHOTOS_CHANGED(
        'vision',
        `SELECT vault_id FROM photo_vision
         WHERE vault_id GLOB 'reports-*'
           AND NOT EXISTS (SELECT 1 FROM report_shots s WHERE s.id = photo_vision.photo_id)
           AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_vision.photo_id)`,
      ),
    ),
    db.prepare(
      `DELETE FROM photo_vision
       WHERE vault_id GLOB 'reports-*'
         AND NOT EXISTS (SELECT 1 FROM report_shots s WHERE s.id = photo_vision.photo_id)
         AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_vision.photo_id)`,
    ),
  ]);
}

/** Where an entry says its report stands; null when it can't be read, or is no longer a todo. */
function standing(record: CardRecord | undefined): ReportStatus | null {
  if (!record || record.payload.startsWith('e1:')) return null;
  if (record.deleted) return 'closed';
  const p = parsePayload(record.payload);
  return p.type !== 'todo' ? null : p.status === 'done' ? 'done' : 'open';
}

/**
 * What the owner did in the space, from one of their own devices (never an AI app): a report ticked off, opened again
 * or put in the Trash, and replies, each sent to the person once.
 */
export async function fromReportsSpace(db: Database, env: PushEnv, user: Account, written: Written[], now: number, send?: SendPush): Promise<void> {
  if (!isOwner(env, user)) return;
  for (const w of written) await fromEntry(db, env, user, w, now, send).catch((err) => console.error('Could not pass on an entry in the Reports space', err));
}

async function fromEntry(db: Database, env: PushEnv, user: Account, { record, previous }: Written, now: number, send?: SendPush): Promise<void> {
  const by = { user, app: null };
  if (record.payload.startsWith('e1:')) return;
  if (previous) {
    const [was, is] = [standing(previous), standing(record)];
    if (!was || !is || was === is) return;
    const report = await db.prepare(`SELECT id, status FROM reports WHERE card_id = ?`).bind(record.id).first<{ id: number; status: ReportStatus }>();
    if (!report) return;
    // Back from the Trash already ticked is nothing new to the person.
    const moves = is === 'done' && was === 'open' ? report.status !== 'done' : is === 'done' ? !isResolved(report.status) : is === 'closed' ? !isResolved(report.status) : isResolved(report.status);
    if (moves) await changeReport(db, env, report.id, { status: is }, by, now, send);
    return;
  }
  if (record.deleted || !record.vault_id.startsWith('reports-')) return;
  const p = parsePayload(record.payload);
  const words = p.type === 'tag' ? '' : [p.title, plainText(p.content)].filter((t) => t.trim()).join('\n').trim();
  if (!p.replyTo?.id || !words || words.length > REPORT_WORDS) return;
  const report = await db
    .prepare(`SELECT id FROM reports WHERE card_id = ?1 UNION SELECT report_id FROM report_messages WHERE card_id = ?1`)
    .bind(p.replyTo.id)
    .first<{ id: number }>();
  if (!report || !(await changeReport(db, env, report.id, { reply: words, card: record.id }, by, now, send))) return;
  await edit(db, record.id, now, (q) => ({ ...q, reactions: { ...q.reactions, [SENT]: [BOT.id] } }));
}
