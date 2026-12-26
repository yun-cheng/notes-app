import type { Hono } from 'hono';
import { DRAFT_KINDS, type DraftChange, type DraftsResponse, type ServerDraft } from '../src/sync/protocol';
import type { AppEnv, Database } from './db';
import { bumpReadMark } from './live';

/**
 * Drafts, kept for each account so they follow it from device to device, as a chat app's do: what's written in the
 * journal box (one for each view of the journal) or a comment box (one for each entry) but not yet sent. A device
 * sends each as it's typed and asks for those changed since it last asked at every sync. The last to arrive wins;
 * one sent or emptied stays as a NULL body for 30 days, so a device that was offline drops its copy too. Drafts
 * bound for encrypted vaults stay on the device; if a stale offline draft arrives for one, the server silently
 * tombstones it instead of storing plaintext or blocking the rest of the sync batch.
 */

/** As long as `drafts.ts` on the device keeps one. */
export const DRAFT_DAYS = 30;
const MAX_KEY = 500;
/** A long note with its formatting; photos are only their IDs. */
export const MAX_DRAFT_BYTES = 256 * 1024;
/** How many one request may change: a device back online sends all it kept. */
const MAX_PER_REQUEST = 100;
/** How many one account may have, so a stray loop can't fill the database. */
export const MAX_DRAFTS = 1000;

const isChange = (d: unknown): d is DraftChange => {
  const { kind, key } = (d ?? {}) as Partial<DraftChange>;
  return typeof kind === 'string' && (DRAFT_KINDS as readonly string[]).includes(kind) && typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY && 'value' in (d as object);
};

/** A space's read mark, as a device sends it: a `seen` draft, keyed by the space (`SeenEntry` in `vaultSeen.ts`). */
interface SeenMark {
  at: number;
  feedAt?: number;
  unread?: true;
}

function parseSeen(value: unknown): SeenMark {
  const time = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  if (typeof value === 'number') return { at: time(value) };
  const { at, feedAt, unread } = (value ?? {}) as { at?: unknown; feedAt?: unknown; unread?: unknown };
  return { at: time(at), ...(time(feedAt) ? { feedAt: time(feedAt) } : {}), ...(unread === true ? { unread: true as const } : {}) };
}

/**
 * Keeps a space's read mark. Unlike other drafts, the last to arrive doesn't simply win: a mark only moves forward, or
 * a device back from days away would send its old one over a newer, and every other device would count those entries as
 * unread again. An explicit "Mark as unread", or taking it off, still goes through.
 *
 * `guessFeedAt` is for an app that doesn't send `feedAt` (the native apps, for now), from a space with feeds: as its
 * mark moves forward, the posts that had arrived by now are taken as seen. That's more than was, as those apps also move
 * it for posts that arrive while the space is left open; without it, opening a feed there would never clear it here.
 */
function keepSeen(db: Database, user: string, vaultId: string, mark: SeenMark, guessFeedAt: boolean, now: number) {
  const body = JSON.stringify(guessFeedAt ? { ...mark, feedAt: now } : mark);
  const old = (field: string) => `COALESCE(json_extract(drafts.body, '$.${field}'), 0)`;
  const sent = (field: string) => `COALESCE(json_extract(excluded.body, '$.${field}'), 0)`;
  const feedAt = `(CASE WHEN ?5 AND ${sent('at')} <= ${old('at')} THEN ${old('feedAt')} ELSE MAX(${sent('feedAt')}, ${old('feedAt')}) END)`;
  return db
    .prepare(
      `INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES (?1, 'seen', ?2, ?3, ?4)
       ON CONFLICT (user_id, kind, key) DO UPDATE SET
         body = CASE
           WHEN drafts.body IS NULL OR json_type(drafts.body) != 'object' THEN excluded.body
           WHEN ${sent('at')} < ${old('at')} AND ${feedAt} = ${old('feedAt')} AND ${sent('unread')} = 0 THEN drafts.body
           ELSE json_patch(excluded.body, json_object('at', MAX(${sent('at')}, ${old('at')}), 'feedAt', NULLIF(${feedAt}, 0)))
         END,
         updated_at = MAX(excluded.updated_at, drafts.updated_at + 1)`,
    )
    .bind(user, vaultId, body, now, guessFeedAt ? 1 : 0);
}

/** Which of these spaces have feeds, of those the account can open: what it keeps mustn't tell it of others. */
export const FEED_SPACES_AMONG = `SELECT DISTINCT f.vault_id FROM json_each(?) j CROSS JOIN space_feeds f ON f.vault_id = j.value
  WHERE EXISTS (SELECT 1 FROM vault_access a WHERE a.vault_id = f.vault_id AND a.user_id = ?)`;

export function draftRoutes(app: Hono<AppEnv>, now: () => number) {
  /** Those changed after `since` (all of them without it), and the time to ask from next. */
  app.get('/drafts', async (c) => {
    const since = Number(c.req.query('since') ?? 0);
    const after = Number.isFinite(since) && since > 0 ? since : 0;
    const { results } = await c.env.DB.prepare(`SELECT kind, key, body, updated_at FROM drafts WHERE user_id = ? AND updated_at > ? ORDER BY updated_at`)
      .bind(c.get('user').id, after)
      .all<{ kind: DraftChange['kind']; key: string; body: string | null; updated_at: number }>();
    const drafts: ServerDraft[] = results
      // A device asking for the first time has nothing to drop.
      .filter((r) => after || r.body !== null)
      .map((r) => ({ kind: r.kind, key: r.key, value: r.body === null ? null : (JSON.parse(r.body) as unknown), at: r.updated_at }));
    return c.json<DraftsResponse>({ drafts, at: Math.max(after, ...results.map((r) => r.updated_at)) });
  });

  /** Keeps each draft sent, or drops it for a null value; says when each arrived. */
  app.put('/drafts', async (c) => {
    const body = await c.req.json<{ drafts?: unknown }>().catch(() => null);
    const changes = body?.drafts;
    if (!Array.isArray(changes) || !changes.length || changes.length > MAX_PER_REQUEST || !changes.every(isChange)) return c.json({ error: 'Invalid drafts' }, 400);
    const bodies = changes.map((d) => (d.value === null ? null : JSON.stringify(d.value)));
    if (bodies.some((b) => b !== null && new TextEncoder().encode(b).length > MAX_DRAFT_BYTES)) return c.json({ error: 'That draft is too long to keep' }, 413);
    const user = c.get('user').id;
    const db = c.env.DB;
    // Never persist plaintext journal/comment drafts targeting an encrypted space; silently tombstone them
    // so a stale offline draft from before encryption never wedges `seen` or other spaces' draft sync.
    const encryptedRows = await db
      .prepare(`SELECT v.id FROM vaults v JOIN vault_members m ON m.vault_id = v.id WHERE m.user_id = ? AND v.encryption IS NOT NULL`)
      .bind(user)
      .all<{ id: string }>();
    const encryptedVaults = new Set(encryptedRows.results.map((r) => r.id));
    if (encryptedVaults.size) {
      const commentCardIds = changes.filter((d, i) => d.kind === 'comment' && bodies[i] !== null).map((d) => d.key);
      const encryptedCardIds = new Set<string>();
      if (commentCardIds.length) {
        const { results: cardRows } = await db
          .prepare(`SELECT id, vault_id FROM cards WHERE id IN (${commentCardIds.map(() => '?').join(',')})`)
          .bind(...commentCardIds)
          .all<{ id: string; vault_id: string }>();
        for (const r of cardRows) if (encryptedVaults.has(r.vault_id)) encryptedCardIds.add(r.id);
      }
      for (let i = 0; i < changes.length; i++) {
        if (bodies[i] === null) continue;
        const d = changes[i];
        if (d.kind === 'comment' && encryptedCardIds.has(d.key)) {
          bodies[i] = null;
        } else if (d.kind === 'journal') {
          const params = new URLSearchParams(d.key.includes('?') ? d.key.slice(d.key.indexOf('?') + 1) : d.key);
          if (params.getAll('vault').some((v) => encryptedVaults.has(v))) {
            bodies[i] = null;
          }
        }
      }
    }
    const nonNull = changes.filter((_, i) => bodies[i] !== null);
    if (nonNull.length) {
      const unique = new Set(nonNull.map((d) => JSON.stringify([d.kind, d.key])));
      const [total, existing] = await Promise.all([
        db.prepare(`SELECT COUNT(*) AS n FROM drafts WHERE user_id = ? AND body IS NOT NULL`).bind(user).first<{ n: number }>(),
        db
          .prepare(`SELECT COUNT(*) AS n FROM drafts WHERE user_id = ? AND body IS NOT NULL AND json_array(kind, key) IN (SELECT value FROM json_each(?))`)
          .bind(user, JSON.stringify([...unique]))
          .first<{ n: number }>(),
      ]);
      if ((total?.n ?? 0) + unique.size - (existing?.n ?? 0) > MAX_DRAFTS) return c.json({ error: 'Too many drafts kept' }, 413);
    }
    const seenMarks = new Map<number, SeenMark>();
    changes.forEach((d, i) => {
      if (d.kind === 'seen' && d.value !== null) seenMarks.set(i, parseSeen(d.value));
    });
    const withoutFeedAt = [...seenMarks].filter(([, mark]) => mark.feedAt === undefined).map(([i]) => changes[i].key);
    const feedSpaces = new Set<string>();
    if (withoutFeedAt.length) {
      const { results } = await db
        .prepare(FEED_SPACES_AMONG)
        .bind(JSON.stringify(withoutFeedAt), user)
        .all<{ vault_id: string }>();
      for (const r of results) feedSpaces.add(r.vault_id);
    }
    // Each its own moment, so a device asking `since` one of them gets the rest.
    const start = now();
    await db.batch(
      changes.map((d, i) => {
        const mark = seenMarks.get(i);
        if (mark) return keepSeen(db, user, d.key, mark, mark.feedAt === undefined && feedSpaces.has(d.key), start + i);
        return db
          .prepare(
            `INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (user_id, kind, key) DO UPDATE SET body = excluded.body, updated_at = MAX(excluded.updated_at, drafts.updated_at + 1)`,
          )
          .bind(user, d.kind, d.key, bodies[i], start + i);
      }),
    );
    if (seenMarks.size) await bumpReadMark(db, user);
    return c.json({ ok: true });
  });
}
