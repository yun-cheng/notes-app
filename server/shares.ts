import type { Context, Hono } from 'hono';
import { openCommentCounts } from './comments';
import { parseChatFolders } from '../src/domain/chatFolders';
import { parseNotifyMode } from '../src/domain/notifications';
import { cardPages, fileAttachments, isOriginal, shownPhotoIds, walk } from '../src/domain/content';
import { DAY, isTimeKey } from '../src/domain/dates';
import { parsePayload } from '../src/domain/payload';
import type { CardPayload } from '../src/domain/types';
import { CAN_WRITE_ACCESS, cardAccess, inEncryptedVault, sharedIntoVaults, sharedWith } from './access';
import type { SharedResponse } from '../src/sync/protocol';
import { randomToken } from './auth';
import { jsonColumn, type AppEnv, type Database, type Statement } from './db';
import { isEmail } from './members';
import { downloadFile, DriveFailed, DriveNotConnected, type GoogleFetch } from './drive';
import { sendAttachment } from './photos';
import { blanked, videoPlaceBytes } from './photoPlaces';

export type ShareRole = 'view' | 'comment' | 'edit';
const ROLES: ShareRole[] = ['view', 'comment', 'edit'];

export interface CardShares {
  people: { user_id: string; name: string; email: string; role: ShareRole }[];
  invites: { email: string; role: ShareRole }[];
  vaults: { vault_id: string; name: string; role: ShareRole; members: number }[];
  links: { token: string; created_at: number; expires_at: number | null }[];
}

export async function cardShares(db: Database, cardId: string, now: number): Promise<CardShares> {
  const [people, invites, vaults, links] = await Promise.all([
    db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.email, s.role FROM card_shares s JOIN users u ON u.id = s.target_id
         WHERE s.card_id = ? AND s.target_type = 'user' ORDER BY u.name`,
      )
      .bind(cardId)
      .all<CardShares['people'][number]>(),
    db.prepare(`SELECT email, role FROM card_share_invites WHERE card_id = ? ORDER BY email`).bind(cardId).all<CardShares['invites'][number]>(),
    db
      .prepare(
        `SELECT v.id AS vault_id, v.name, s.role, (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = v.id) AS members
         FROM card_shares s JOIN vaults v ON v.id = s.target_id WHERE s.card_id = ? AND s.target_type = 'vault' ORDER BY v.name`,
      )
      .bind(cardId)
      .all<CardShares['vaults'][number]>(),
    db
      .prepare(`SELECT token, created_at, expires_at FROM public_links WHERE card_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at`)
      .bind(cardId, now)
      .all<CardShares['links'][number]>(),
  ]);
  return { people: people.results, invites: invites.results, vaults: vaults.results, links: links.results };
}

/** Only members who can edit a card's own vault may share it onward, and not from encrypted or view-once entries. */
async function mayShare(c: Context<AppEnv>, cardId: string): Promise<boolean> {
  const access = await cardAccess(c.env.DB, c.get('user').id, cardId);
  if (!access?.memberWrite) return false;
  if (await inEncryptedVault(c.env.DB, cardId)) return false;
  const row = await c.env.DB.prepare(`SELECT payload, expires_at FROM cards WHERE id = ? AND deleted = 0`).bind(cardId).first<{ payload: string; expires_at: number | null }>();
  if (!row) return false;
  if (!row.payload.startsWith('e1:')) {
    try {
      const p = parsePayload(row.payload);
      if (p.viewOnce) return false;
    } catch {
      // Ignore unparseable.
    }
  }
  return true;
}

/** The statements that end all sharing of the cards picked by `where` (a condition on card ids, with its values): people, vaults, waiting invites and public links. */
export function unshare(db: Database, where: string, ...values: unknown[]): Statement[] {
  return ['card_shares', 'card_share_invites', 'public_links'].map((table) => db.prepare(`DELETE FROM ${table} WHERE card_id IN (${where})`).bind(...values));
}

interface PublicCard {
  type: CardPayload['type'];
  title: string;
  content: unknown;
  /** The pages behind the card's front, in order. */
  pages: unknown[];
  status: string | null;
  due: string | null;
  due_time: string | null;
  updated_at: number;
}

/** The card behind a live public link, as plain data for the read-only page. */
async function publicCard(db: Database, token: string, now: number): Promise<{ card_id: string; created_by: string; payload: CardPayload; updated_at: number; vault_id: string } | null> {
  const row = await db
    .prepare(
      `SELECT l.card_id, l.created_by, c.payload, c.updated_at, c.vault_id, c.expires_at FROM public_links l JOIN cards c ON c.id = l.card_id
       WHERE l.token = ? AND (l.expires_at IS NULL OR l.expires_at > ?) AND c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)`,
    )
    .bind(token, now, now)
    .first<{ card_id: string; created_by: string; payload: string; updated_at: number; vault_id: string; expires_at: number | null }>();
  // An encrypted or view-once card has nothing the server can show publicly.
  if (!row || row.payload.startsWith('e1:')) return null;
  const parsed = parsePayload(row.payload);
  if (parsed.viewOnce || (parsed.expiresAt && parsed.expiresAt <= now)) return null;
  return { card_id: row.card_id, created_by: row.created_by, payload: parsed, updated_at: row.updated_at, vault_id: row.vault_id };
}

/** Public links: no session, read only. The page itself is the app at /s/:token. */
export function publicRoutes(app: Hono<AppEnv>, googleFetch: GoogleFetch, now: () => number) {
  app.get('/public/:token', async (c) => {
    const card = await publicCard(c.env.DB, c.req.param('token'), now());
    if (!card) return c.json({ error: 'This link has expired or was turned off' }, 404);
    const p = card.payload;
    const pages = cardPages(p);
    // A link's stored label is the linked card's title, which isn't shared. Leave it out.
    for (const doc of [p.content, ...pages]) {
      walk(doc, (n) => {
        if (n.type === 'cardLink' && n.attrs) n.attrs = { ...n.attrs, label: '' };
      });
    }
    return c.json<PublicCard>({
      type: p.type,
      title: p.title,
      content: p.content,
      pages,
      status: p.type === 'todo' ? p.status : null,
      due: p.type === 'todo' ? p.due : null,
      due_time: p.type === 'todo' && p.due && isTimeKey(p.dueTime) ? p.dueTime : null,
      updated_at: card.updated_at,
    });
  });

  /**
   * A photo or file in a publicly linked card, and only one that card actually contains. A file only downloads, as it
   * does for members; a video plays where it is, as a range at a time.
   */
  const attachment = (kind: 'photos' | 'files') =>
    app.get(`/public/:token/${kind}/:id`, async (c) => {
      const at = now();
      const card = await publicCard(c.env.DB, c.req.param('token'), at);
      const id = c.req.param('id');
      const docs = card ? [card.payload.content, ...cardPages(card.payload)] : [];
      // A video's still is a photo too. An edited photo goes out only as edited, never with what was cropped out of it,
      // and a camera original (which still holds EXIF location) never goes out over a public link.
      const ids = kind === 'photos' ? [...docs.flatMap(shownPhotoIds), ...docs.flatMap(fileAttachments).flatMap((f) => (f.poster ? [f.poster] : []))] : docs.flatMap(fileAttachments).map((f) => f.id);
      if (!card || !ids.includes(id) || isOriginal(id)) return c.json({ error: 'Not found' }, 404);
      // Only an unsealed attachment belonging to the card's vault, or to a vault it moved from that both the link creator
      // and the version author introducing the attachment still have access to.
      const row = await c.env.DB.prepare(
        `SELECT id, owner_id, drive_file_id, mime, size, place_bytes FROM attachments
         WHERE id = ? AND sealed = 0 AND (
           vault_id = ?
           OR (
             vault_id IN (SELECT vault_id FROM card_moves WHERE card_id = ?)
             AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
             AND (
               NOT EXISTS (SELECT 1 FROM card_versions WHERE card_id = ?)
               OR EXISTS (
                 SELECT 1 FROM card_versions v
                 WHERE v.card_id = ? AND instr(v.payload, ?) > 0
                   AND (v.author_id IS NULL OR EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = attachments.vault_id AND m.user_id = v.author_id))
               )
             )
           )
         )`,
      )
        .bind(id, card.vault_id, card.card_id, card.created_by, card.card_id, card.card_id, id)
        .first<{ id: string; owner_id: string; drive_file_id: string; mime: string; size: number; place_bytes: string | null }>();
      const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = c.env;
      if (!row || !clientId || !clientSecret) return c.json({ error: 'Not found' }, 404);
      try {
        const config = { clientId, clientSecret, redirectUri: '', fetch: googleFetch };
        const piece = (range?: string) => downloadFile(c.env.DB, config, row.owner_id, row.drive_file_id, at, range);
        // Where a video was shot never goes out by a public link (since 2026-12-08).
        const ranges = row.mime.startsWith('video/') ? await videoPlaceBytes(c.env.DB, row, piece) : [];
        if (!ranges) return c.json({ error: 'Not available' }, 404);
        const file = await piece(c.req.header('range'));
        return sendAttachment(file, row.mime, 'public, max-age=3600', blanked(file, ranges));
      } catch (err) {
        if (err instanceof DriveNotConnected || err instanceof DriveFailed) return c.json({ error: 'Not available' }, 404);
        throw err;
      }
    });
  attachment('photos');
  attachment('files');
}

/** Sharing one card with people, with everyone in a vault, or with anyone who has a link. */
export function shareRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/shared', async (c) => {
    const me = c.get('user').id;
    const [cards, vaults, comments, folderRow] = await Promise.all([
      sharedWith(c.env.DB, me),
      sharedIntoVaults(c.env.DB, me),
      openCommentCounts(c.env.DB, me),
      c.env.DB.prepare(`SELECT chat_folders, notify_default FROM users WHERE id = ?`).bind(me).first<{ chat_folders: string | null; notify_default: string | null }>(),
    ]);
    const folders = jsonColumn(folderRow?.chat_folders, parseChatFolders) ?? [];
    const notify_default = parseNotifyMode(folderRow?.notify_default ?? null) ?? null;
    return c.json({ cards, vaults, comments, folders, notify_default } satisfies SharedResponse);
  });

  app.get('/cards/:id/shares', async (c) => {
    const cardId = c.req.param('id');
    if (!(await mayShare(c, cardId))) return c.json({ error: 'Card not found' }, 404);
    return c.json(await cardShares(c.env.DB, cardId, now()));
  });

  app.post('/cards/:id/shares', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user');
    if (!(await mayShare(c, cardId))) return c.json({ error: 'Card not found' }, 404);
    const body = await c.req.json<{ email?: unknown; vault_id?: unknown; role?: unknown }>().catch(() => null);
    const role = body?.role as ShareRole;
    if (!ROLES.includes(role)) return c.json({ error: 'Choose view, comment or edit' }, 400);
    const db = c.env.DB;
    const at = now();

    if (typeof body?.vault_id === 'string') {
      // Only into vaults the sharer can post in, and not the card's own vault.
      const ok = await db
        .prepare(`SELECT 1 AS ok FROM vault_access m JOIN cards c ON c.id = ? WHERE m.vault_id = ? AND m.user_id = ? AND ${CAN_WRITE_ACCESS('m')} AND c.vault_id != m.vault_id`)
        .bind(cardId, body.vault_id, me.id)
        .first();
      if (!ok) return c.json({ error: 'Space not found' }, 404);
      await db
        .prepare(
          `INSERT INTO card_shares (card_id, target_type, target_id, role, shared_by, created_at) VALUES (?, 'vault', ?, ?, ?, ?)
           ON CONFLICT(card_id, target_type, target_id) DO UPDATE SET role = excluded.role`,
        )
        .bind(cardId, body.vault_id, role, me.id, at)
        .run();
    } else {
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!isEmail(email)) return c.json({ error: 'Give an email address' }, 400);
      if (email === me.email.toLowerCase()) return c.json({ error: 'That is you' }, 400);
      const user = await db.prepare(`SELECT id FROM users WHERE lower(email) = ?`).bind(email).first<{ id: string }>();
      await (user
        ? db
            .prepare(
              `INSERT INTO card_shares (card_id, target_type, target_id, role, shared_by, created_at) VALUES (?, 'user', ?, ?, ?, ?)
               ON CONFLICT(card_id, target_type, target_id) DO UPDATE SET role = excluded.role`,
            )
            .bind(cardId, user.id, role, me.id, at)
        : db
            .prepare(
              `INSERT INTO card_share_invites (card_id, email, role, shared_by, created_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(card_id, email) DO UPDATE SET role = excluded.role`,
            )
            .bind(cardId, email, role, me.id, at)
      ).run();
    }
    return c.json(await cardShares(db, cardId, at));
  });

  app.delete('/cards/:id/shares/:type/:target', async (c) => {
    const cardId = c.req.param('id');
    if (!(await mayShare(c, cardId))) return c.json({ error: 'Card not found' }, 404);
    const { type, target } = c.req.param();
    const db = c.env.DB;
    if (type === 'invite') await db.prepare(`DELETE FROM card_share_invites WHERE card_id = ? AND email = ?`).bind(cardId, target.toLowerCase()).run();
    else if (type === 'user' || type === 'vault') {
      await db.prepare(`DELETE FROM card_shares WHERE card_id = ? AND target_type = ? AND target_id = ?`).bind(cardId, type, target).run();
    } else return c.json({ error: 'Unknown share' }, 400);
    return c.json(await cardShares(db, cardId, now()));
  });

  app.post('/cards/:id/links', async (c) => {
    const cardId = c.req.param('id');
    if (!(await mayShare(c, cardId))) return c.json({ error: 'Card not found' }, 404);
    const raw = await c.req.json<unknown>().catch(() => null);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { expires_in_days?: unknown }) : {};
    const days = body.expires_in_days;
    if (days !== undefined && days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650)) {
      return c.json({ error: 'Expiry must be 1 to 3650 days, or none' }, 400);
    }
    const at = now();
    await c.env.DB.prepare(`INSERT INTO public_links (token, card_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(randomToken(), cardId, c.get('user').id, at, typeof days === 'number' ? at + days * DAY : null)
      .run();
    return c.json(await cardShares(c.env.DB, cardId, at));
  });

  app.delete('/cards/:id/links/:token', async (c) => {
    const cardId = c.req.param('id');
    if (!(await mayShare(c, cardId))) return c.json({ error: 'Card not found' }, 404);
    await c.env.DB.prepare(`DELETE FROM public_links WHERE card_id = ? AND token = ?`).bind(cardId, c.req.param('token')).run();
    return c.json(await cardShares(c.env.DB, cardId, now()));
  });
}
