import type { Hono } from 'hono';
import type { FeedReadChange, FeedReadsResponse } from '../src/sync/protocol';
import { SHARED_WITH } from './access';
import type { AppEnv, Database } from './db';
import { bumpReadMark } from './live';

/** How many one request may change: a device's first send carries all it read before read status was synced. */
export const MAX_READS_PER_REQUEST = 500;
/** As many as a device keeps (`MAX_READ_IDS` in `feedReadState.ts`). */
export const MAX_READS_RETURNED = 2000;
/** As long as a post no longer in its feed is remembered (`space_feed_items`). */
const FEED_READ_DAYS = 180;

/** A device's clock further off than this is put right. */
const CLOCK_OFF_MS = 30_000;

const isChange = (r: unknown): r is FeedReadChange => {
  const { cardId, at, read } = (r ?? {}) as Partial<FeedReadChange>;
  return typeof cardId === 'string' && cardId.length > 0 && cardId.length <= 128 && Number.isSafeInteger(at) && at! > 0 && typeof read === 'boolean';
};

/** What changed on the account's posts after a time, newest first. */
export const FEED_READS_SINCE = `SELECT card_id, at, read, updated_at FROM feed_reads WHERE user_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ${MAX_READS_RETURNED}`;

/**
 * Keeps what a device sends, the latest action on each post winning. CROSS JOIN keeps the order written: from the posts
 * sent to their cards, never from every card there is. A post since deleted or out of reach is left out rather than
 * failing the rest. Times are moved by how far the device's clock is off, and held to now.
 */
export const KEEP_FEED_READS = `INSERT INTO feed_reads (user_id, card_id, at, read, updated_at)
  SELECT ?, c.id, MAX(1, MIN(json_extract(j.value, '$.at') + ?, ?)), json_extract(j.value, '$.read'), ?
  FROM json_each(?) j CROSS JOIN cards c ON c.id = json_extract(j.value, '$.cardId')
  WHERE EXISTS (SELECT 1 FROM vault_access a WHERE a.vault_id = c.vault_id AND a.user_id = ?)
     OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND ${SHARED_WITH})
  ON CONFLICT (card_id, user_id) DO UPDATE
    SET at = excluded.at, read = excluded.read, updated_at = MAX(excluded.updated_at, feed_reads.updated_at + 1)
    WHERE excluded.at > feed_reads.at
  RETURNING card_id`;

/**
 * Which feed posts an account has read, on whichever device: each sends what's read or marked unread there and asks for
 * what changed since it last asked. Kept apart from `feed_feedback`, which only holds posts in spaces with Cloud AI on.
 */
export function feedReadRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/feeds/reads', async (c) => {
    const since = Number(c.req.query('since') ?? 0);
    const after = Number.isFinite(since) && since > 0 ? since : 0;
    const { results } = await c.env.DB.prepare(FEED_READS_SINCE)
      .bind(c.get('user').id, after)
      .all<{ card_id: string; at: number; read: number; updated_at: number }>();
    return c.json<FeedReadsResponse>({
      reads: results.map((r) => ({ cardId: r.card_id, at: r.at, read: r.read === 1 })),
      at: Math.max(after, results[0]?.updated_at ?? 0),
    });
  });

  app.put('/feeds/reads', async (c) => {
    const body = await c.req.json<{ reads?: unknown; now?: unknown }>().catch(() => null);
    const reads = body?.reads;
    if (!Array.isArray(reads) || !reads.length || reads.length > MAX_READS_PER_REQUEST || !reads.every(isChange)) {
      return c.json({ error: 'Invalid reads' }, 400);
    }
    const userId = c.get('user').id;
    const at = now();
    // A clock minutes off would otherwise have its device win, or lose, against every other for those minutes. A little
    // off may only be the request's time on its way, which moved times would put an earlier action after a later one by.
    const behind = Number.isSafeInteger(body!.now) && (body!.now as number) > 0 ? at - (body!.now as number) : 0;
    const off = Math.abs(behind) < CLOCK_OFF_MS ? 0 : behind;
    const { results } = await c.env.DB.prepare(KEEP_FEED_READS)
      .bind(userId, off, at, at, JSON.stringify(reads), userId, userId, userId)
      .all<{ card_id: string }>();
    if (results.length) await bumpReadMark(c.env.DB, userId);
    return c.json({ ok: true });
  });
}

/** Drops marks no device needs any more. Goes user by user so each lookup uses the index, rather than reading every mark. */
export const REMOVE_OLD_FEED_READS = `DELETE FROM feed_reads WHERE (card_id, user_id) IN (
  SELECT r.card_id, r.user_id FROM users u CROSS JOIN feed_reads r ON r.user_id = u.id AND r.updated_at < ?)`;

export const removeOldFeedReads = (db: Database, now: number) => db.prepare(REMOVE_OLD_FEED_READS).bind(now - FEED_READ_DAYS * 86_400_000);
