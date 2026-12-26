import type { Hono } from 'hono';
import { SHARED_WITH } from './access';
import type { AppEnv, Database } from './db';

/**
 * Live message delivery via Server-Sent Events (`GET /api/sync/events`).
 *
 * Clients open an SSE connection with their current sync cursor (`since`). Within the same Worker isolate (including
 * local dev and users on the same Cloudflare edge), pushes and comments wake listeners immediately (<10ms). Across
 * isolates, the same writes bump each reader's `users.live_mark`, which an open stream checks every few seconds: one
 * row, where checking every card the account reaches would read thousands each time. The full watermark is read once,
 * as a stream opens. Each stream stays open at most 25 seconds so it works cleanly on Cloudflare Workers (Free and Paid)
 * without Durable Objects, emits `event: done` before closing cleanly, and clients reconnect seamlessly.
 */

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_TIMEOUT_MS = 25_000;
const CHECK_INTERVAL_MS = 3_000;
/** Safety margin when advancing idle `comments` cursors so same-ms writes and slightly skewed isolates are never skipped. */
const COMMENT_CURSOR_SKEW_MS = 2_000;

/** Why a stream is woken: something to sync, or only read status. */
type WakeReason = 'sync' | 'reads';

const listeners = new Map<string, Set<(why: WakeReason) => void>>();

/** Subscribes to in-isolate wakeups for `userId`. Returns an unsubscribe callback. */
export function subscribeUser(userId: string, onEvent: (why: WakeReason) => void): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(onEvent);
  return () => {
    set!.delete(onEvent);
    if (set!.size === 0) listeners.delete(userId);
  };
}

/** Immediately wakes any open SSE streams for the given user IDs in this isolate. */
export function notifyUsers(userIds: Iterable<string>, why: WakeReason = 'sync'): void {
  for (const id of userIds) {
    const set = listeners.get(id);
    if (!set) continue;
    for (const fn of [...set]) fn(why);
  }
}

/** Finds everyone with access to any of `vaultIds` (and optional `cardIds`) and wakes their live streams. */
export async function notifyVaultMembers(db: Database, vaultIds: string[], cardIds: string[] = []): Promise<void> {
  const targets = new Set<string>();
  const uniqVaults = [...new Set(vaultIds.filter(Boolean))];
  if (uniqVaults.length) {
    const { results } = await db
      .prepare(`SELECT DISTINCT user_id FROM vault_access WHERE vault_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(uniqVaults))
      .all<{ user_id: string }>();
    for (const r of results) targets.add(r.user_id);
  }
  const uniqCards = [...new Set(cardIds.filter(Boolean))];
  if (uniqCards.length) {
    const cardsJson = JSON.stringify(uniqCards);
    const [direct, viaVault] = await Promise.all([
      db
        .prepare(`SELECT DISTINCT target_id AS user_id FROM card_shares WHERE card_id IN (SELECT value FROM json_each(?)) AND target_type = 'user'`)
        .bind(cardsJson)
        .all<{ user_id: string }>(),
      db
        .prepare(
          `SELECT DISTINCT m.user_id FROM card_shares s
           JOIN vault_access m ON m.vault_id = s.target_id
           WHERE s.card_id IN (SELECT value FROM json_each(?)) AND s.target_type = 'vault'`,
        )
        .bind(cardsJson)
        .all<{ user_id: string }>(),
    ]);
    for (const r of direct.results) targets.add(r.user_id);
    for (const r of viaVault.results) targets.add(r.user_id);
  }
  await wakeUsers(db, targets);
}

const WAKE_BATCH = 80;

/** Wakes these accounts' live streams, here and in other isolates, so their devices sync now. */
export async function wakeUsers(db: Database, userIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(userIds)];
  if (!ids.length) return;
  const statements = [];
  for (let i = 0; i < ids.length; i += WAKE_BATCH) {
    const chunk = ids.slice(i, i + WAKE_BATCH);
    statements.push(db.prepare(`UPDATE users SET live_mark = live_mark + 1 WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk));
  }
  await db.batch(statements).catch((err) => console.error('Could not mark live streams', err));
  notifyUsers(ids);
}

/**
 * Tells the account's open streams, here and in other isolates, that its read status changed on one of its devices.
 * Apart from `wakeUsers`, as there's nothing to sync but the read status itself.
 */
export async function bumpReadMark(db: Database, userId: string): Promise<void> {
  await db
    .prepare(`UPDATE users SET read_mark = read_mark + 1 WHERE id = ?`)
    .bind(userId)
    .run()
    .catch((err) => console.error('Could not mark read status', err));
  notifyUsers([userId], 'reads');
}

/** The account's change counters, in one row: `mark`, which `wakeUsers` bumps, and `reads`, which `bumpReadMark` does. */
async function liveMarks(db: Database, userId: string): Promise<{ mark: number; reads: number }> {
  const row = await db.prepare(`SELECT live_mark, read_mark FROM users WHERE id = ?`).bind(userId).first<{ live_mark: number; read_mark: number }>();
  return { mark: row?.live_mark ?? 0, reads: row?.read_mark ?? 0 };
}

interface Watermark {
  seq: number;
  comments: number;
  commentsAhead: boolean;
}

/**
 * Highest card/move seq visible to `userId`, and the newest comment on a card it reaches after `commentsSince` (or
 * `now` when the stream has none yet, so a first stream starts from now). Advances `comments` cursor to at least `now`
 * so other tenants' comments never accumulate across reconnects, while tracking `commentsAhead` strictly from visible rows.
 */
export async function latestWatermark(db: Database, userId: string, commentsSince = 0, now = Date.now()): Promise<Watermark> {
  const [cardsRow, commentsRow] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM (
           SELECT (SELECT MAX(c.seq) FROM cards c WHERE c.vault_id = a.vault_id) AS seq FROM vault_access a WHERE a.user_id = ?
           UNION ALL
           SELECT (SELECT MAX(m.seq) FROM card_moves m WHERE m.vault_id = a.vault_id) FROM vault_access a WHERE a.user_id = ?
           UNION ALL
           SELECT c.seq FROM card_shares s JOIN cards c ON c.id = s.card_id WHERE ${SHARED_WITH}
         )`,
      )
      .bind(userId, userId, userId, userId)
      .first<{ seq: number }>(),
    commentsSince > 0
      ? db
          .prepare(
            `SELECT COALESCE(MAX(k.created_at), 0) AS at FROM comments k
             WHERE k.created_at > ?
               AND (EXISTS (SELECT 1 FROM cards c JOIN vault_access m ON m.vault_id = c.vault_id WHERE c.id = k.card_id AND m.user_id = ? AND c.deleted = 0)
                 OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = k.card_id AND ${SHARED_WITH}))`,
          )
          .bind(commentsSince, userId, userId, userId)
          .first<{ at: number }>()
      : Promise.resolve({ at: 0 }),
  ]);
  const newestVisibleComment = commentsRow?.at ?? 0;
  const idleFloor = commentsSince > 0 ? Math.max(0, now - COMMENT_CURSOR_SKEW_MS) : now;
  return {
    seq: cardsRow?.seq ?? 0,
    comments: Math.max(newestVisibleComment, commentsSince, idleFloor),
    commentsAhead: commentsSince > 0 && newestVisibleComment > commentsSince,
  };
}

const encoder = new TextEncoder();
const sse = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

export function liveRoutes(app: Hono<AppEnv>, now: () => number = Date.now) {
  app.get('/sync/events', async (c) => {
    const userId = c.get('user').id;
    const since = Number(c.req.query('since') ?? 0);
    const commentsSince = Number(c.req.query('commentsSince') ?? 0);
    const rawMarkSince = c.req.query('markSince');
    const markSince = rawMarkSince === undefined ? -1 : Number(rawMarkSince);
    const rawTimeout = Number(c.req.query('timeout') ?? DEFAULT_TIMEOUT_MS);
    if (!Number.isSafeInteger(since) || since < 0) return c.json({ error: 'Invalid cursor' }, 400);
    if (!Number.isSafeInteger(commentsSince) || commentsSince < 0) return c.json({ error: 'Invalid comments cursor' }, 400);
    if (rawMarkSince !== undefined && (!Number.isSafeInteger(markSince) || markSince < 0)) return c.json({ error: 'Invalid mark cursor' }, 400);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    const db = c.env.DB;
    const signal = c.req.raw.signal;

    let cleanup: (() => void) | null = null;
    let cancelStream: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let wake: (() => void) | null = null;
        let pendingWake = false;
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup?.();
          cleanup = null;
          try {
            controller.close();
          } catch {
            // Stream already closed by client disconnect.
          }
        };
        // Told apart from read status, which moves on its own: two of its wakes can come of one change seen, or one after
        // the change was, and neither is news to sync.
        let syncWake = false;
        const unsub = subscribeUser(userId, (why) => {
          if (why === 'sync') syncWake = true;
          const fn = wake;
          wake = null;
          if (fn) fn();
          else pendingWake = true;
        });
        const onAbort = () => {
          const fn = wake;
          wake = null;
          fn?.();
          close();
        };
        cancelStream = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => {
          unsub();
          signal.removeEventListener('abort', onAbort);
        };

        const waitStep = (ms: number) =>
          new Promise<void>((resolve) => {
            if (closed || signal.aborted) return resolve();
            if (pendingWake) {
              pendingWake = false;
              return resolve();
            }
            const t = setTimeout(() => {
              wake = null;
              resolve();
            }, ms);
            wake = () => {
              clearTimeout(t);
              resolve();
            };
          });

        try {
          // Read liveMarks BEFORE latestWatermark so a write landing between the two is either reflected in `first`
          // or bumps live_mark past `mark` for the loop below (never missed for the full 25s timeout).
          const marks = await liveMarks(db, userId);
          const { mark } = marks;
          let { reads } = marks;
          // Fast-path idle reconnects: when the client already supplied `markSince` matching `users.live_mark`,
          // nothing changed for this user since its last `hello` — skip the multi-table `latestWatermark` query.
          const openAt = now();
          const idleCommentsFloor = commentsSince > 0 ? Math.max(0, openAt - COMMENT_CURSOR_SKEW_MS) : openAt;
          const first: Watermark =
            markSince >= 0 && mark === markSince
              ? { seq: since, comments: Math.max(commentsSince, idleCommentsFloor), commentsAhead: false }
              : await latestWatermark(db, userId, commentsSince, openAt);
          if (closed) return;
          controller.enqueue(sse('hello', { seq: first.seq, comments: first.comments, mark, reads }));
          const seqAhead = first.seq > since;
          const commentsAhead = first.commentsAhead;
          const markAhead = markSince >= 0 && mark > markSince;
          if (seqAhead || commentsAhead || markAhead) {
            const changed = (!seqAhead && !commentsAhead) || (markSince >= 0 && mark - markSince > 1);
            // Only advance `comments` in `sync` when a visible comment actually arrived so clients' `comments > lastComments` check stays exact.
            const syncComments = commentsAhead ? first.comments : commentsSince;
            controller.enqueue(
              sse('sync', changed ? { seq: first.seq, comments: syncComments, mark, changed: true } : { seq: first.seq, comments: syncComments, mark }),
            );
            return close();
          }
          const deadline = Date.now() + timeoutMs;
          while (!closed && !signal.aborted) {
            const left = deadline - Date.now();
            if (left <= 0) break;
            await waitStep(Math.min(CHECK_INTERVAL_MS, left));
            if (closed || signal.aborted) break;
            const woke = syncWake;
            syncWake = false;
            const { mark: nextMark, reads: nextReads } = await liveMarks(db, userId);
            if (nextReads !== reads) {
              if (closed || signal.aborted) break;
              reads = nextReads;
              controller.enqueue(sse('reads', { reads }));
            }
            if (nextMark !== mark || woke) {
              if (closed || signal.aborted) break;
              const checkCommentsSince = commentsSince > 0 ? commentsSince : first.comments;
              const next = await latestWatermark(db, userId, checkCommentsSince, now());
              const changed = (next.seq <= first.seq && !next.commentsAhead) || nextMark - mark > 1;
              const syncComments = next.commentsAhead ? next.comments : commentsSince;
              controller.enqueue(
                sse('sync', changed ? { seq: next.seq, comments: syncComments, mark: nextMark, changed: true } : { seq: next.seq, comments: syncComments, mark: nextMark }),
              );
              return close();
            }
          }
          if (!closed && !signal.aborted) {
            controller.enqueue(sse('done', {}));
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          }
        } catch (err) {
          console.error('Live event stream error', err);
        } finally {
          close();
        }
      },
      cancel() {
        cancelStream?.();
        cancelStream = null;
        cleanup?.();
        cleanup = null;
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  });
}
