import type { Context, Hono } from 'hono';
import type { SessionInfo } from '../src/sync/protocol';
import { createSession, hashToken, randomToken } from './auth';
import type { AppEnv } from './db';
import { listVaults } from './vaults';

const TTL = 10 * 60_000;
const MIN_PAIR_LEN = 32;
const MAX_PAIR_LEN = 100;
/** No 0/O or 1/I, so the code reads unambiguously. */
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function shortCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => LETTERS[b % LETTERS.length]).join('');
}

const isJsonRequest = (c: Context<AppEnv>): boolean => /^application\/json\b/i.test(c.req.header('content-type') ?? '');

export function isCrossSiteBrowserRequest(c: Context<AppEnv>): boolean {
  const secFetchSite = c.req.header('sec-fetch-site')?.toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return true;
  const origin = c.req.header('origin');
  if (origin) {
    try {
      if (origin !== new URL(c.req.url).origin) return true;
    } catch {
      return true;
    }
  }
  return false;
}

const validPairToken = (pair: unknown): pair is string =>
  typeof pair === 'string' && pair.length >= MIN_PAIR_LEN && pair.length <= MAX_PAIR_LEN;

async function pairing(c: Context<AppEnv>, pair: unknown, now: number) {
  if (!validPairToken(pair)) return null;
  return c.env.DB.prepare(`SELECT pair_hash, code, user_id FROM device_pairings WHERE pair_hash = ? AND expires_at > ?`)
    .bind(await hashToken(pair), now)
    .first<{ pair_hash: string; code: string; user_id: string | null }>();
}

/** Routes the app calls before it has a session. */
export function pairingPublicRoutes(app: Hono<AppEnv>, sendSession: (c: Context<AppEnv>, token: string, userId: string) => Promise<void>, now: () => number) {
  app.post('/auth/pair/start', async (c) => {
    if (!isJsonRequest(c)) return c.json({ error: 'unsupported media type' }, 415);
    const pair = randomToken();
    const code = shortCode();
    const at = now();
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM device_pairings WHERE expires_at <= ?`).bind(at),
      c.env.DB.prepare(`INSERT INTO device_pairings (pair_hash, code, user_id, expires_at) VALUES (?, ?, NULL, ?)`).bind(await hashToken(pair), code, at + TTL),
    ]);
    return c.json({ pair, code });
  });

  /**
   * Called by the app every couple of seconds until the browser has approved it.
   * A native app asks for `token: true` and gets its session as a bearer token instead of a cookie.
   */
  app.post('/auth/pair/claim', async (c) => {
    if (!isJsonRequest(c)) return c.json({ error: 'unsupported media type' }, 415);
    const body = await c.req.json<{ pair?: unknown; token?: unknown }>().catch(() => null);
    if (body?.token !== true && isCrossSiteBrowserRequest(c)) return c.json({ error: 'forbidden' }, 403);
    if (!validPairToken(body?.pair)) return c.json({ error: 'expired' }, 404);
    const at = now();
    const pairHash = await hashToken(body.pair);
    const user = await c.env.DB.prepare(`DELETE FROM device_pairings WHERE pair_hash = ? AND user_id IS NOT NULL AND expires_at > ? RETURNING user_id`)
      .bind(pairHash, at)
      .first<{ user_id: string }>();
    if (!user) {
      const pending = await c.env.DB.prepare(`SELECT 1 AS ok FROM device_pairings WHERE pair_hash = ? AND expires_at > ?`).bind(pairHash, at).first<{ ok: number }>();
      return pending ? c.json({ pending: true }, 202) : c.json({ error: 'expired' }, 404);
    }
    const account = await c.env.DB.prepare(`SELECT id, email, name, COALESCE(avatar, picture) AS picture FROM users WHERE id = ?`)
      .bind(user.user_id)
      .first<SessionInfo['user']>();
    if (!account) return c.json({ error: 'expired' }, 404);
    const session = await createSession(c.env.DB, account.id, at);
    const info: SessionInfo = { user: account, vaults: await listVaults(c.env.DB, account.id, at) };
    if (body?.token === true) return c.json({ ...info, token: session });
    await sendSession(c, session, account.id);
    return c.json(info);
  });
}

/** Routes the signed-in browser calls to approve the app. */
export function pairingSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/auth/pair/code', async (c) => {
    const row = await pairing(c, c.req.query('pair'), now());
    return row && !row.user_id ? c.json({ code: row.code }) : c.json({ error: 'expired' }, 404);
  });

  app.post('/auth/pair/approve', async (c) => {
    if (!isJsonRequest(c)) return c.json({ error: 'unsupported media type' }, 415);
    if (isCrossSiteBrowserRequest(c)) return c.json({ error: 'forbidden' }, 403);
    const body = await c.req.json<{ pair?: unknown }>().catch(() => null);
    const at = now();
    const row = await pairing(c, body?.pair, at);
    if (!row || row.user_id) return c.json({ error: 'expired' }, 404);
    const approved = await c.env.DB.prepare(`UPDATE device_pairings SET user_id = ? WHERE pair_hash = ? AND user_id IS NULL AND expires_at > ? RETURNING pair_hash`)
      .bind(c.get('user').id, row.pair_hash, at)
      .first<{ pair_hash: string }>();
    if (!approved) return c.json({ error: 'expired' }, 404);
    return c.json({ ok: true });
  });
}
