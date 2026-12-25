import type { Hono } from 'hono';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { parsePayload } from '../src/domain/payload';
import type { ViewOnceRecord, ViewOnceResponse } from '../src/sync/protocol';
import { cardAccess, SHARED_WITH } from './access';
import { jsonColumn, type AppEnv } from './db';
import { notifyVaultMembers } from './live';

/**
 * Tracks per-member consumption of view-once entries so opening a view-once photo/video/note syncs across all of
 * that user's devices and lets the sender see "Opened" without exposing secrets to other recipients.
 */
export function viewOnceRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/view-once', async (c) => {
    const me = c.get('user').id;
    const at = now();
    const { results } = await c.env.DB.prepare(
      `SELECT u.card_id,
              MAX(CASE WHEN u.user_id = ? THEN u.viewed_at ELSE NULL END) AS my_viewed_at,
              MAX(CASE WHEN u.user_id != ? THEN 1 ELSE 0 END) AS viewed_by_other
       FROM (
         SELECT v.card_id, v.user_id, v.viewed_at
         FROM card_view_once v
         WHERE v.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
         UNION
         SELECT v.card_id, v.user_id, v.viewed_at
         FROM card_shares s
         JOIN card_view_once v ON v.card_id = s.card_id
         WHERE ${SHARED_WITH}
       ) u
       JOIN cards c ON c.id = u.card_id
       WHERE c.deleted = 0
         AND (c.expires_at IS NULL OR c.expires_at > ?)
       GROUP BY u.card_id`,
    )
      .bind(me, me, me, me, me, at)
      .all<{ card_id: string; my_viewed_at: number | null; viewed_by_other: number }>();

    const viewed: Record<string, ViewOnceRecord> = {};
    for (const r of results) {
      viewed[r.card_id] = {
        viewedAt: r.my_viewed_at ?? null,
        viewedByOther: !!r.viewed_by_other,
      };
    }
    return c.json<ViewOnceResponse>({ viewed });
  });

  app.post('/cards/:id/view-once', async (c) => {
    const cardId = c.req.param('id');
    const me = c.get('user').id;
    const access = await cardAccess(c.env.DB, me, cardId);
    if (!access) return c.json({ error: 'Entry not found' }, 404);
    const at = now();
    const card = await c.env.DB.prepare(
      `SELECT c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings,
              (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = c.vault_id) AS member_count,
              (SELECT m.alias_id FROM vault_members m WHERE m.vault_id = c.vault_id AND m.user_id = ?) AS my_alias_id
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.id = ?`,
    )
      .bind(me, cardId)
      .first<{
        vault_id: string;
        deleted: number;
        payload: string;
        expires_at: number | null;
        chat_settings: string | null;
        member_count: number;
        my_alias_id: string | null;
      }>();
    if (!card || card.deleted) return c.json({ error: 'Entry not found' }, 404);
    if (card.expires_at !== null && card.expires_at <= at) return c.json({ error: 'Entry not found' }, 404);

    if (!card.payload.startsWith('e1:')) {
      let parsed: ReturnType<typeof parsePayload>;
      try {
        parsed = parsePayload(card.payload);
      } catch {
        return c.json({ error: 'Entry not found' }, 404);
      }
      if (!parsed.viewOnce) return c.json({ error: 'Entry is not view-once' }, 400);
      const chat = jsonColumn(card.chat_settings, parseVaultChatSettings);
      const exp = effectiveExpiresAt(parsed, chat);
      if (exp !== null && exp <= at) return c.json({ error: 'Entry not found' }, 404);
      // In shared spaces, the sender cannot record a consumption receipt (which would mark viewedByOther for recipients).
      const authorId = parsed.author?.id;
      if (card.member_count > 1 && authorId && (authorId === me || (card.my_alias_id && authorId === card.my_alias_id))) {
        return c.json({ error: 'Sender cannot consume own view-once entry' }, 403);
      }
    }

    const inserted = await c.env.DB.prepare(
      `INSERT INTO card_view_once (card_id, user_id, vault_id, viewed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(card_id, user_id) DO NOTHING
       RETURNING viewed_at`,
    )
      .bind(cardId, me, card.vault_id, at)
      .first<{ viewed_at: number }>();

    if (inserted) {
      await notifyVaultMembers(c.env.DB, [card.vault_id], [cardId]).catch(() => undefined);
      return c.json({ ok: true, viewedAt: inserted.viewed_at, alreadyViewed: false });
    }
    const existing = await c.env.DB.prepare(`SELECT viewed_at FROM card_view_once WHERE card_id = ? AND user_id = ?`)
      .bind(cardId, me)
      .first<{ viewed_at: number }>();
    return c.json({ ok: true, viewedAt: existing?.viewed_at ?? at, alreadyViewed: true });
  });
}
