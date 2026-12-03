import type { Hono } from 'hono';
import { SHARED_WITH } from './access';
import type { AppEnv, Database } from './db';

/**
 * Live message delivery via Server-Sent Events (`GET /api/sync/events`).
 *
 * Clients open an SSE connection with their current sync cursor (`since`). Within the same Worker isolate (including
 * local dev and users on the same Cloudflare edge), pushes and comments wake listeners immediately (<10ms). Across
 * isolates, a lightweight 1-second DB watermark check catches remote writes within a second. Each stream stays open
 * at most 25 seconds so it works cleanly on Cloudflare Workers (Free and Paid) without Durable Objects, and clients
 * reconnect seamlessly.
 */

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_TIMEOUT_MS = 25_000;
const CHECK_INTERVAL_MS = 1_000;

const listeners = new Map<string, Set<() => void>>();

/** Subscribes to in-isolate wakeups for `userId`. Returns an unsubscribe callback. */
export function subscribeUser(userId: string, onEvent: () => void): () => void {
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
export function notifyUsers(userIds: Iterable<string>): void {
  for (const id of userIds) {
    const set = listeners.get(id);
    if (!set) continue;
    for (const fn of [...set]) fn();
  }
}

/** Finds everyone with access to any of `vaultIds` (and optional `cardIds`) and wakes their live streams. */
export async function notifyVaultMembers(db: Database, vaultIds: string[], cardIds: string[] = []): Promise<void> {
  const targets = new Set<string>();
  const uniqVaults = [...new Set(vaultIds.filter(Boolean))];
  if (uniqVaults.length) {
    const { results } = await db
      .prepare(`SELECT DISTINCT user_id FROM vault_access WHERE vault_id IN (${uniqVaults.map(() => '?').join(',')})`)
      .bind(...uniqVaults)
      .all<{ user_id: string }>();
    for (const r of results) targets.add(r.user_id);
  }
  const uniqCards = [...new Set(cardIds.filter(Boolean))];
  if (uniqCards.length) {
    const placeholders = uniqCards.map(() => '?').join(',');
    const [direct, viaVault] = await Promise.all([
      db
        .prepare(`SELECT DISTINCT target_id AS user_id FROM card_shares WHERE card_id IN (${placeholders}) AND target_type = 'user'`)
        .bind(...uniqCards)
        .all<{ user_id: string }>(),
      db
        .prepare(
          `SELECT DISTINCT m.user_id FROM card_shares s
           JOIN vault_access m ON m.vault_id = s.target_id
           WHERE s.card_id IN (${placeholders}) AND s.target_type = 'vault'`,
        )
        .bind(...uniqCards)
        .all<{ user_id: string }>(),
    ]);
    for (const r of direct.results) targets.add(r.user_id);
    for (const r of viaVault.results) targets.add(r.user_id);
  }
  if (targets.size) notifyUsers(targets);
}

interface Watermark {
  seq: number;
  comments: number;
}

/** Highest card/move seq and latest comment timestamp visible to `userId`. */
export async function latestWatermark(db: Database, userId: string): Promise<Watermark> {
  const [cardsRow, movesRow, commentsRow] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(MAX(c.seq), 0) AS seq FROM cards c
         WHERE c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
            OR c.id IN (SELECT s.card_id FROM card_shares s WHERE ${SHARED_WITH})`,
      )
      .bind(userId, userId, userId)
      .first<{ seq: number }>(),
    db
      .prepare(`SELECT COALESCE(MAX(m.seq), 0) AS seq FROM card_moves m WHERE m.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)`)
      .bind(userId)
      .first<{ seq: number }>(),
    db
      .prepare(
        `SELECT COALESCE(MAX(k.created_at), 0) AS at FROM comments k
         WHERE k.card_id IN (SELECT c.id FROM cards c JOIN vault_access m ON m.vault_id = c.vault_id WHERE m.user_id = ? AND c.deleted = 0)
            OR k.card_id IN (SELECT s.card_id FROM card_shares s WHERE ${SHARED_WITH})`,
      )
      .bind(userId, userId, userId)
      .first<{ at: number }>(),
  ]);
  return {
    seq: Math.max(cardsRow?.seq ?? 0, movesRow?.seq ?? 0),
    comments: commentsRow?.at ?? 0,
  };
}

const encoder = new TextEncoder();
const sse = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

export function liveRoutes(app: Hono<AppEnv>) {
  app.get('/sync/events', async (c) => {
    const userId = c.get('user').id;
    const since = Number(c.req.query('since') ?? 0);
    const commentsSince = Number(c.req.query('commentsSince') ?? 0);
    const rawTimeout = Number(c.req.query('timeout') ?? DEFAULT_TIMEOUT_MS);
    if (!Number.isSafeInteger(since) || since < 0) return c.json({ error: 'Invalid cursor' }, 400);
    if (!Number.isSafeInteger(commentsSince) || commentsSince < 0) return c.json({ error: 'Invalid comments cursor' }, 400);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    const db = c.env.DB;
    const signal = c.req.raw.signal;

    let cleanup: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let wake: (() => void) | null = null;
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
        const unsub = subscribeUser(userId, () => {
          const fn = wake;
          wake = null;
          fn?.();
        });
        const onAbort = () => {
          const fn = wake;
          wake = null;
          fn?.();
          close();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => {
          unsub();
          signal.removeEventListener('abort', onAbort);
        };

        const waitStep = (ms: number) =>
          new Promise<boolean>((resolve) => {
            if (closed || signal.aborted) return resolve(false);
            const t = setTimeout(() => {
              wake = null;
              resolve(false);
            }, ms);
            wake = () => {
              clearTimeout(t);
              resolve(true);
            };
          });

        try {
          const first = await latestWatermark(db, userId);
          if (closed) return;
          controller.enqueue(sse('hello', first));
          const hasChange = (w: Watermark) => w.seq > since || (commentsSince > 0 && w.comments > commentsSince);
          if (hasChange(first)) {
            controller.enqueue(sse('sync', first));
            return close();
          }
          const baselineComments = commentsSince > 0 ? commentsSince : first.comments;
          const deadline = Date.now() + timeoutMs;
          while (!closed && !signal.aborted) {
            const left = deadline - Date.now();
            if (left <= 0) break;
            const woke = await waitStep(Math.min(CHECK_INTERVAL_MS, left));
            if (closed || signal.aborted) break;
            const current = await latestWatermark(db, userId);
            if (closed || signal.aborted) break;
            if (current.seq > since || current.comments > baselineComments || woke) {
              controller.enqueue(sse('sync', current));
              return close();
            }
          }
          if (!closed && !signal.aborted) {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          }
        } catch (err) {
          console.error('Live event stream error', err);
        } finally {
          close();
        }
      },
      cancel() {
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
