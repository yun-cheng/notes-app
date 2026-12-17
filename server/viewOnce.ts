import type { Hono } from 'hono';
import type { ViewOnceRecord, ViewOnceResponse } from '../src/sync/protocol';
import { cardAccess } from './access';
import type { AppEnv } from './db';
import { notifyVaultMembers } from './live';

/**
 * Tracks per-member consumption of view-once entries so opening a view-once photo/video/note syncs across all of
 * that user's devices and lets the sender see "Opened" without exposing secrets to other recipients.
 */
export function viewOnceRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/view-once', async (c) => {
    const me = c.get('user').id;
    const { results } = await c.env.DB.prepare(
      `SELECT v.card_id,
              MAX(CASE WHEN v.user_id = ? THEN v.viewed_at ELSE NULL END) AS my_viewed_at,
              MAX(CASE WHEN v.user_id != ? THEN 1 ELSE 0 END) AS viewed_by_other
       FROM card_view_once v
       WHERE v.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
       GROUP BY v.card_id`,
    )
      .bind(me, me, me)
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
    const card = await c.env.DB.prepare(`SELECT vault_id, deleted FROM cards WHERE id = ?`)
      .bind(cardId)
      .first<{ vault_id: string; deleted: number }>();
    if (!card || card.deleted) return c.json({ error: 'Entry not found' }, 404);

    const at = now();
    await c.env.DB.prepare(
      `INSERT INTO card_view_once (card_id, user_id, vault_id, viewed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(card_id, user_id) DO NOTHING`,
    )
      .bind(cardId, me, card.vault_id, at)
      .run();
    const row = await c.env.DB.prepare(`SELECT viewed_at FROM card_view_once WHERE card_id = ? AND user_id = ?`)
      .bind(cardId, me)
      .first<{ viewed_at: number }>();
    await notifyVaultMembers(c.env.DB, [card.vault_id], [cardId]).catch(() => undefined);
    return c.json({ ok: true, viewedAt: row?.viewed_at ?? at });
  });
}
