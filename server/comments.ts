import type { Hono } from 'hono';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { parsePayload } from '../src/domain/payload';
import type { CommentCount } from '../src/sync/protocol';
import { allows, cardAccess, inEncryptedVault, SHARED_WITH, writableVault } from './access';
import { jsonColumn, type AppEnv, type Database } from './db';
import { notifyVaultMembers } from './live';
import { notifyNewComment } from './chatNotify';
import type { SendPush } from './webpush';

export interface Comment {
  id: string;
  author_id: string;
  author: string;
  body: string;
  created_at: number;
  resolved_at: number | null;
}

const MAX_BODY = 5000;
/**
 * A comment in an encrypted vault, sealed on the device with the vault key: `e1:` and base64 of a nonce, up to 5000
 * characters of up to 3 bytes each, and a tag.
 */
const MAX_SEALED = 20_100;

/** Whether a comment's body is what its card's vault takes: sealed in an encrypted vault, written out in any other. */
function fits(body: string, encrypted: boolean): boolean {
  if (encrypted) return body.length <= MAX_SEALED && /^e1:[A-Za-z0-9+/]+=*$/.test(body);
  return !!body && body.length <= MAX_BODY;
}

/** Whether a card is live, non-expired (including space autoDeleteSeconds), and not view-once. */
function isCardCommentablePayload(payload: string, expiresAt: number | null, chatSettings: string | null, at: number): boolean {
  if (expiresAt !== null && expiresAt <= at) return false;
  if (payload.startsWith('e1:')) return true;
  try {
    const parsed = parsePayload(payload);
    if (parsed.viewOnce) return false;
    const chat = jsonColumn(chatSettings, parseVaultChatSettings);
    const exp = effectiveExpiresAt(parsed, chat);
    if (exp !== null && exp <= at) return false;
  } catch {
    // Allow unparseable legacy payloads that don't carry expiry/viewOnce flags.
  }
  return true;
}

async function isLiveCommentableCard(
  db: Database,
  cardId: string,
  at: number,
  options?: { allowRecoverableTrash?: boolean },
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT c.deleted, c.payload, c.expires_at, v.chat_settings
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.id = ?`,
    )
    .bind(cardId)
    .first<{ deleted: number; payload: string; expires_at: number | null; chat_settings: string | null }>();
  if (!row) return false;
  if (row.deleted && (!options?.allowRecoverableTrash || row.payload === '{}')) return false;
  return isCardCommentablePayload(row.payload, row.expires_at, row.chat_settings, at);
}

/**
 * Lists comments on a card, masking departed members (or authors whose card moved out of their anonymous space)
 * as `'former'` / `'Former member'` so leaving, being kicked, or moving a card never deanonymizes an alias.
 */
async function listComments(db: Database, cardId: string, viewerId: string): Promise<Comment[]> {
  const { results } = await db
    .prepare(
      `SELECT k.id,
              CASE
                WHEN m.user_id IS NOT NULL THEN COALESCE(m.alias_id, k.author_id)
                WHEN EXISTS (
                  SELECT 1 FROM card_shares s
                  JOIN vault_members sm ON sm.vault_id = s.target_id AND sm.user_id = k.author_id
                  WHERE s.card_id = k.card_id AND s.target_type = 'vault'
                ) THEN COALESCE(
                  (SELECT COALESCE(sm.alias_id, k.author_id)
                   FROM card_shares s
                   JOIN vault_members sm ON sm.vault_id = s.target_id AND sm.user_id = k.author_id
                   WHERE s.card_id = k.card_id AND s.target_type = 'vault'
                   ORDER BY sm.alias_id IS NOT NULL DESC, s.created_at ASC LIMIT 1),
                  k.author_id
                )
                WHEN k.author_id = ? THEN k.author_id
                WHEN EXISTS (
                  SELECT 1 FROM card_shares s
                  WHERE s.card_id = k.card_id AND s.target_type = 'user' AND s.target_id = k.author_id
                ) THEN k.author_id
                ELSE 'former'
              END AS author_id,
              CASE
                WHEN m.user_id IS NOT NULL THEN COALESCE(m.alias, u.name)
                WHEN EXISTS (
                  SELECT 1 FROM card_shares s
                  JOIN vault_members sm ON sm.vault_id = s.target_id AND sm.user_id = k.author_id
                  WHERE s.card_id = k.card_id AND s.target_type = 'vault'
                ) THEN COALESCE(
                  (SELECT COALESCE(sm.alias, u.name)
                   FROM card_shares s
                   JOIN vault_members sm ON sm.vault_id = s.target_id AND sm.user_id = k.author_id
                   WHERE s.card_id = k.card_id AND s.target_type = 'vault'
                   ORDER BY sm.alias_id IS NOT NULL DESC, s.created_at ASC LIMIT 1),
                  u.name
                )
                WHEN k.author_id = ? THEN u.name
                WHEN EXISTS (
                  SELECT 1 FROM card_shares s
                  WHERE s.card_id = k.card_id AND s.target_type = 'user' AND s.target_id = k.author_id
                ) THEN u.name
                ELSE 'Former member'
              END AS author,
              k.body, k.created_at, k.resolved_at
       FROM comments k
       JOIN users u ON u.id = k.author_id
       JOIN cards c ON c.id = k.card_id
       LEFT JOIN vault_members m ON m.vault_id = c.vault_id AND m.user_id = k.author_id
       WHERE k.card_id = ? ORDER BY k.created_at, k.id`,
    )
    .bind(viewerId, viewerId, cardId)
    .all<Comment>();
  return results;
}

/**
 * How many open comments each card the user can see has, through its vault or a share, for the count on its card.
 * Excludes deleted, expired, and view-once cards; cards with none are left out.
 */
export async function openCommentCounts(db: Database, userId: string, at: number = Date.now()): Promise<CommentCount[]> {
  // Split vault-owned and shared-card branches via UNION so SQLite uses `comments_vault_open` for the viewer's own
  // spaces and `card_shares_target` -> `comments_open` for shared cards instead of scanning all tenants' open comments.
  const { results } = await db
    .prepare(
      `SELECT oc.card_id, COUNT(*) AS open, c.payload, c.expires_at, v.chat_settings
       FROM (
         SELECT id, card_id
         FROM comments
         WHERE resolved_at IS NULL
           AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
         UNION
         SELECT k.id, k.card_id
         FROM card_shares s
         JOIN comments k ON k.card_id = s.card_id
         WHERE k.resolved_at IS NULL
           AND ${SHARED_WITH}
       ) oc
       JOIN cards c ON c.id = oc.card_id
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.deleted = 0
         AND (c.expires_at IS NULL OR c.expires_at > ?)
       GROUP BY oc.card_id ORDER BY oc.card_id`,
    )
    .bind(userId, userId, userId, at)
    .all<{ card_id: string; open: number; payload: string; expires_at: number | null; chat_settings: string | null }>();
  return results
    .filter((r) => isCardCommentablePayload(r.payload, r.expires_at, r.chat_settings, at))
    .map(({ card_id, open }) => ({ card_id, open }));
}

/** Comments on a card. Anyone who can see it reads them; viewers of its vault and those shared with comment access or more may write. */
export function commentRoutes(app: Hono<AppEnv>, now: () => number, sendPush?: SendPush) {
  const notifyCard = async (db: Database, cardId: string) => {
    const cardRow = await db.prepare(`SELECT vault_id FROM cards WHERE id = ?`).bind(cardId).first<{ vault_id: string }>();
    if (cardRow) await notifyVaultMembers(db, [cardRow.vault_id], [cardId]).catch(() => undefined);
  };

  app.get('/cards/:id/comments', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user').id;
    if (!(await cardAccess(c.env.DB, me, cardId))) return c.json({ error: 'Card not found' }, 404);
    if (!(await isLiveCommentableCard(c.env.DB, cardId, now(), { allowRecoverableTrash: true }))) return c.json({ error: 'Card not found' }, 404);
    return c.json({ comments: await listComments(c.env.DB, cardId, me) });
  });

  app.post('/cards/:id/comments', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user').id;
    const at = now();
    if (!allows(await cardAccess(c.env.DB, me, cardId), 'comment')) return c.json({ error: 'Card not found' }, 404);
    if (!(await isLiveCommentableCard(c.env.DB, cardId, at))) return c.json({ error: 'Card not found' }, 404);
    const body = await c.req.json<{ body?: unknown }>().catch(() => null);
    const text = typeof body?.body === 'string' ? body.body.trim() : '';
    const encrypted = await inEncryptedVault(c.env.DB, cardId);
    if (!fits(text, encrypted)) return c.json({ error: encrypted ? 'A comment in an encrypted space comes sealed' : `Write 1 to ${MAX_BODY} characters` }, 400);
    // Atomically re-verify liveness, expiry, and vault encryption state against concurrent encryption/deletion.
    const inserted = await c.env.DB.prepare(
      `INSERT INTO comments (id, card_id, vault_id, author_id, body, created_at)
       SELECT ?, c.id, c.vault_id, ?, ?, ?
       FROM cards c JOIN vaults v ON v.id = c.vault_id
       WHERE c.id = ? AND c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?) AND (v.encryption IS NOT NULL) = ?
       RETURNING id`,
    )
      .bind(crypto.randomUUID(), me, text, at, cardId, at, encrypted ? 1 : 0)
      .first<{ id: string }>();
    if (!inserted) return c.json({ error: 'Card not found' }, 404);
    await notifyCard(c.env.DB, cardId);
    const pushWork = notifyNewComment(c.env.DB, c.env, c.get('user'), cardId, text, at, sendPush).catch((err) => console.error('Comment push failed', err));
    if (sendPush) {
      await pushWork;
    } else {
      try {
        c.executionCtx.waitUntil(pushWork);
      } catch {
        await pushWork;
      }
    }
    return c.json({ comments: await listComments(c.env.DB, cardId, me) }, 201);
  });

  /** Authors resolve/reopen their own comments; anyone who can edit the card may resolve/reopen any. */
  app.patch('/cards/:id/comments/:comment', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user').id;
    const at = now();
    const access = await cardAccess(c.env.DB, me, cardId);
    if (!allows(access, 'comment')) return c.json({ error: 'Card not found' }, 404);
    if (!(await isLiveCommentableCard(c.env.DB, cardId, at))) return c.json({ error: 'Card not found' }, 404);
    const body = await c.req.json<{ resolved?: unknown }>().catch(() => null);
    if (typeof body?.resolved !== 'boolean') return c.json({ error: 'Say whether it is resolved' }, 400);
    const commentId = c.req.param('comment');
    const updated = allows(access, 'write')
      ? await c.env.DB.prepare(`UPDATE comments SET resolved_at = ? WHERE id = ? AND card_id = ? RETURNING id`)
          .bind(body.resolved ? at : null, commentId, cardId)
          .first<{ id: string }>()
      : await c.env.DB.prepare(`UPDATE comments SET resolved_at = ? WHERE id = ? AND card_id = ? AND author_id = ? RETURNING id`)
          .bind(body.resolved ? at : null, commentId, cardId, me)
          .first<{ id: string }>();
    if (!updated) return c.json({ error: 'Not allowed to update that comment' }, 403);
    await notifyCard(c.env.DB, cardId);
    return c.json({ comments: await listComments(c.env.DB, cardId, me) });
  });

  /** Authors delete their own comments; anyone who can edit the card may delete any. */
  app.delete('/cards/:id/comments/:comment', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user').id;
    const access = await cardAccess(c.env.DB, me, cardId);
    if (!access) return c.json({ error: 'Card not found' }, 404);
    if (!(await isLiveCommentableCard(c.env.DB, cardId, now()))) return c.json({ error: 'Card not found' }, 404);
    const sql = allows(access, 'write')
      ? c.env.DB.prepare(`DELETE FROM comments WHERE id = ? AND card_id = ?`).bind(c.req.param('comment'), cardId)
      : c.env.DB.prepare(`DELETE FROM comments WHERE id = ? AND card_id = ? AND author_id = ?`).bind(c.req.param('comment'), cardId, me);
    await sql.run();
    await notifyCard(c.env.DB, cardId);
    return c.json({ comments: await listComments(c.env.DB, cardId, me) });
  });

  /**
   * Every comment in a vault, for a device of someone who can change it to store again sealed with its key, or written
   * out, as its cards are: its owner's as its encryption is turned on or off, and anyone's as an entry moves into it.
   */
  app.get('/vaults/:id/comments', async (c) => {
    const vaultId = c.req.param('id');
    const at = now();
    if (!(await writableVault(c.env.DB, vaultId, c.get('user').id))) return c.json({ error: 'Space not found' }, 404);
    const { results } = await c.env.DB.prepare(
      `SELECT k.id, k.card_id, k.body, c.payload, c.expires_at, v.chat_settings
       FROM comments k
       JOIN cards c ON c.id = k.card_id
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.vault_id = ? AND c.payload != '{}' AND (c.expires_at IS NULL OR c.expires_at > ?)
       ORDER BY k.id`,
    )
      .bind(vaultId, at)
      .all<{ id: string; card_id: string; body: string; payload: string; expires_at: number | null; chat_settings: string | null }>();
    const comments = results
      .filter((r) => isCardCommentablePayload(r.payload, r.expires_at, r.chat_settings, at))
      .map(({ id, card_id, body }) => ({ id, card_id, body }));
    return c.json({ comments });
  });

  app.put('/vaults/:id/comments', async (c) => {
    const vaultId = c.req.param('id');
    const vault = await writableVault(c.env.DB, vaultId, c.get('user').id);
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ comments?: unknown }>().catch(() => null);
    const list = Array.isArray(body?.comments) ? (body.comments as { id?: unknown; body?: unknown }[]) : null;
    if (!list || list.length > 2000 || !list.every((k) => typeof k?.id === 'string' && typeof k.body === 'string' && fits(k.body, vault.encrypted)))
      return c.json({ error: vault.encrypted ? 'Comments in an encrypted space come sealed' : 'Comments in this space are written out' }, 400);
    // Only a comment stored the other way round is stored again: written out in an encrypted vault, sealed in one that
    // isn't. One already as the vault keeps it can't be rewritten here, so this isn't a way to change others' words.
    const update = c.env.DB.prepare(
      `UPDATE comments SET body = ? WHERE id = ? AND card_id IN (SELECT id FROM cards WHERE vault_id = ? AND payload != '{}') AND (body GLOB 'e1:*') = ${vault.encrypted ? 0 : 1}`,
    );
    if (list.length) await c.env.DB.batch(list.map((k) => update.bind(k.body as string, k.id as string, vaultId)));
    return c.json({ ok: true });
  });
}

