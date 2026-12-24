import type { Hono } from 'hono';
import { extractNotionPageMeta, type NotionBlock, type PulledNotionPage } from '../src/domain/notionBlocks';
import { randomToken } from './auth';
import type { AppEnv, Database } from './db';
import type { GoogleFetch } from './drive';
import {
  boundStateHash,
  createNativeOAuthLaunchUrl,
  fetchWithTimeout,
  isBearerRequest,
  parseSafeHttpsUrl,
  redeemNativeOAuthLaunchTicket,
  setOAuthBindingCookie,
  streamBoundedMedia,
  takeOAuthBindingCookie,
} from './integrationUtils';

const NOTION_API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const PROVIDER = 'notion';
const STATE_TTL = 15 * 60_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_PAGES_PER_PULL = 8;
const MAX_BLOCKS_PER_PAGE = 150;
const MAX_SUBREQUESTS_PER_PULL = 35;
const SINCE_OVERLAP_MS = 60_000; // Notion last_edited_time has 1-minute granularity.
const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const NOTION_TOKEN_RE = /^[\x21-\x7e]{10,512}$/;

export interface NotionSearchItem {
  id: string;
  type: 'page' | 'database';
  title: string;
  url: string;
  editedAt: number;
  icon?: string | null;
}

class NotionUpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
  }
}

/** Strict allowlist for Notion-hosted media downloads to prevent SSRF across arbitrary AWS hosts. */
export function isAllowedNotionMediaUrl(raw: string, base?: string): boolean {
  const u = parseSafeHttpsUrl(raw, base);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'prod-files-secure.s3.us-west-2.amazonaws.com') return true;
  if (host === 's3.us-west-2.amazonaws.com' || host === 's3-us-west-2.amazonaws.com') {
    return u.pathname.startsWith('/secure.notion-static.com/') || u.pathname.startsWith('/public.notion-static.com/');
  }
  return (
    host === 'notion.so' ||
    host === 'www.notion.so' ||
    host === 'file.notion.so' ||
    host.endsWith('.notion-static.com') ||
    host.endsWith('.notion.site') ||
    host === 'images.unsplash.com'
  );
}

async function readNotionToken(db: Database, userId: string): Promise<{ token: string; label: string | null } | null> {
  const row = await db
    .prepare(`SELECT access_token, account_label FROM user_integrations WHERE user_id = ? AND provider = ?`)
    .bind(userId, PROVIDER)
    .first<{ access_token: string; account_label: string | null }>();
  return row ? { token: row.access_token, label: row.account_label } : null;
}

async function clearRevokedNotionToken(db: Database, userId: string, token: string): Promise<void> {
  await db
    .prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ? AND access_token = ?`)
    .bind(userId, PROVIDER, token)
    .run();
}

async function notionJson<T>(
  fetcher: GoogleFetch,
  token: string,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ ok: boolean; status: number; data: T; retryAfter: string | null }> {
  let res: Response;
  try {
    res = await fetchWithTimeout(fetcher, `${NOTION_API}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    return { ok: false, status: 502, data: {} as T, retryAfter: null };
  }
  const retryAfter = res.headers.get('retry-after');
  const data = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, status: res.status, data, retryAfter };
}

function mapUpstreamStatus(status: number): 404 | 409 | 429 | 502 {
  if (status === 401 || status === 403) return 409;
  if (status === 404) return 404;
  if (status === 429) return 429;
  return 502;
}

function extractIcon(obj: Record<string, unknown>): string | null {
  const icon = obj.icon;
  if (!icon || typeof icon !== 'object') return null;
  const emoji = (icon as { emoji?: unknown }).emoji;
  return typeof emoji === 'string' && emoji.length <= 16 ? emoji : null;
}

function extractDatabaseTitle(dbObj: Record<string, unknown>): string {
  if (!Array.isArray(dbObj.title)) return 'Untitled database';
  const text = (dbObj.title as { plain_text?: unknown }[])
    .map((t) => (typeof t?.plain_text === 'string' ? t.plain_text : ''))
    .join('')
    .trim();
  return text || 'Untitled database';
}

async function fetchBlockChildren(
  fetcher: GoogleFetch,
  token: string,
  blockId: string,
  depth: number,
  budget: { blocksLeft: number; reqsLeft: number },
): Promise<NotionBlock[]> {
  if (budget.blocksLeft <= 0 || budget.reqsLeft <= 0) return [];
  const out: NotionBlock[] = [];
  let cursor: string | undefined;

  while (budget.blocksLeft > 0 && budget.reqsLeft > 0) {
    budget.reqsLeft--;
    const qs = cursor ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}` : '?page_size=100';
    const res = await notionJson<{ results?: NotionBlock[]; has_more?: boolean; next_cursor?: string }>(
      fetcher,
      token,
      `/blocks/${encodeURIComponent(blockId)}/children${qs}`,
    );
    if (!res.ok) {
      // Nested child/synced blocks referencing unshared pages return 403/404; skip them instead of bricking the whole batch.
      if (depth > 0 && (res.status === 403 || res.status === 404)) return out;
      throw new NotionUpstreamError(
        res.status,
        res.status === 401
          ? 'Notion token expired or revoked. Reconnect Notion.'
          : res.status === 429
            ? 'Notion rate limit reached. Wait a moment and try syncing again.'
            : 'Could not read page blocks from Notion.',
        res.retryAfter,
      );
    }
    if (!Array.isArray(res.data.results)) break;
    for (const block of res.data.results) {
      if (budget.blocksLeft <= 0) break;
      budget.blocksLeft--;
      if (
        block.has_children &&
        depth < 2 &&
        budget.reqsLeft > 0 &&
        block.type !== 'child_page' &&
        block.type !== 'child_database'
      ) {
        block.children = await fetchBlockChildren(fetcher, token, block.id, depth + 1, budget);
      }
      out.push(block);
    }
    if (!res.data.has_more || !res.data.next_cursor) break;
    cursor = res.data.next_cursor;
  }
  return out;
}

function notionOAuthRedirect(reqUrl: string): string {
  return `${new URL(reqUrl).origin}/api/integrations/notion/oauth/callback`;
}

function notionAuthUrl(reqUrl: string, clientId: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    owner: 'user',
    redirect_uri: notionOAuthRedirect(reqUrl),
    state,
  });
  return `${NOTION_API}/oauth/authorize?${params}`;
}

/** Public OAuth launch & callback routes for Notion (mounted before session auth). */
export function notionPublicRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/notion/oauth/launch', async (c) =>
    redeemNativeOAuthLaunchTicket(
      c,
      PROVIDER,
      STATE_TTL,
      now(),
      (state) => {
        const clientId = c.env.NOTION_CLIENT_ID;
        const clientSecret = c.env.NOTION_CLIENT_SECRET;
        return clientId && clientSecret ? notionAuthUrl(c.req.url, clientId, state) : null;
      },
      '/settings/data?notion=error',
    ),
  );

  app.get('/integrations/notion/oauth/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const error = c.req.query('error');
    const nonce = takeOAuthBindingCookie(c, PROVIDER);

    if (state && nonce) {
      const stateHash = await boundStateHash(state, nonce);
      const row = await c.env.DB.prepare(
        `DELETE FROM integration_states WHERE state_hash = ? AND provider = ? RETURNING user_id, expires_at`,
      )
        .bind(stateHash, PROVIDER)
        .first<{ user_id: string; expires_at: number }>();

      const clientId = c.env.NOTION_CLIENT_ID;
      const clientSecret = c.env.NOTION_CLIENT_SECRET;
      if (error || !code || !clientId || !clientSecret || !row || row.expires_at < now()) {
        return c.redirect('/settings/data?notion=error');
      }

      const basic = btoa(`${clientId}:${clientSecret}`);
      const tokenRes = await fetchWithTimeout(fetcher, `${NOTION_API}/oauth/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: notionOAuthRedirect(c.req.url),
        }),
      }).catch(() => null);
      if (!tokenRes) return c.redirect('/settings/data?notion=error');

      const tokens = (await tokenRes.json().catch(() => ({}))) as {
        access_token?: string;
        workspace_name?: string;
        workspace_id?: string;
      };
      if (!tokenRes.ok || !tokens.access_token) return c.redirect('/settings/data?notion=error');

      const at = now();
      await c.env.DB.prepare(
        `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, meta, connected_at)
         VALUES (?, ?, ?, NULL, NULL, ?, ?, ?)
         ON CONFLICT(user_id, provider) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = NULL,
           access_expires_at = NULL,
           account_label = excluded.account_label,
           meta = excluded.meta,
           connected_at = excluded.connected_at`,
      )
        .bind(
          row.user_id,
          PROVIDER,
          tokens.access_token,
          tokens.workspace_name ?? 'Notion workspace',
          tokens.workspace_id ? JSON.stringify({ workspaceId: tokens.workspace_id }) : null,
          at,
        )
        .run();

      return c.redirect('/settings/data?notion=connected');
    }

    return c.redirect('/settings/data?notion=error');
  });
}

/** Authenticated Notion API sync routes (connect via token or OAuth, search, pull pages/databases, proxy media). */
export function notionSessionRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/integrations/notion/status', async (c) => {
    const conn = await readNotionToken(c.env.DB, c.get('user').id);
    const oauthEnabled = !!(c.env.NOTION_CLIENT_ID && c.env.NOTION_CLIENT_SECRET);
    return c.json({
      connected: !!conn,
      workspaceName: conn?.label ?? null,
      oauthEnabled,
    });
  });

  app.post('/integrations/notion/connect', async (c) => {
    const body = await c.req.json<{ token?: unknown }>().catch(() => null);
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!NOTION_TOKEN_RE.test(token)) {
      return c.json({ error: 'Paste a valid Notion integration token (starts with ntn_ or secret_).' }, 400);
    }

    const me = await notionJson<{
      name?: string;
      bot?: { workspace_name?: string; owner?: { user?: { name?: string } } };
    }>(fetcher, token, '/users/me');
    if (!me.ok) {
      return c.json(
        {
          error:
            me.status === 401
              ? 'Notion rejected that token. Check that it is active and copied in full.'
              : 'Could not verify token with Notion.',
        },
        400,
      );
    }

    const label = me.data.bot?.workspace_name || me.data.name || 'Notion workspace';
    const at = now();
    await c.env.DB.prepare(
      `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, meta, connected_at)
       VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = NULL,
         access_expires_at = NULL,
         account_label = excluded.account_label,
         meta = NULL,
         connected_at = excluded.connected_at`,
    )
      .bind(c.get('user').id, PROVIDER, token, label, at)
      .run();

    return c.json({ connected: true, workspaceName: label });
  });

  app.post('/integrations/notion/oauth/start', async (c) => {
    const clientId = c.env.NOTION_CLIENT_ID;
    const clientSecret = c.env.NOTION_CLIENT_SECRET;
    if (!clientId || !clientSecret) return c.json({ error: 'Notion OAuth is not configured on this server' }, 501);
    const userId = c.get('user').id;
    if (isBearerRequest(c)) {
      const url = await createNativeOAuthLaunchUrl(
        c.env.DB,
        c.req.url,
        userId,
        PROVIDER,
        'notion/oauth/launch',
        now(),
      );
      return c.json({ url });
    }
    const state = randomToken();
    const nonce = randomToken();
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM integration_states WHERE user_id = ? AND provider = ?`).bind(userId, PROVIDER),
      c.env.DB.prepare(`INSERT INTO integration_states (state_hash, user_id, provider, expires_at) VALUES (?, ?, ?, ?)`).bind(
        await boundStateHash(state, nonce),
        userId,
        PROVIDER,
        now() + STATE_TTL,
      ),
    ]);
    setOAuthBindingCookie(c, PROVIDER, nonce, Math.round(STATE_TTL / 1000));
    return c.json({ url: notionAuthUrl(c.req.url, clientId, state) });
  });

  app.delete('/integrations/notion', async (c) => {
    await c.env.DB.prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ?`)
      .bind(c.get('user').id, PROVIDER)
      .run();
    return c.json({ ok: true as const });
  });

  app.get('/integrations/notion/search', async (c) => {
    const conn = await readNotionToken(c.env.DB, c.get('user').id);
    if (!conn) return c.json({ error: 'Connect Notion first', code: 'notion_not_connected' }, 409);
    const query = (c.req.query('q') ?? '').trim().slice(0, 120);
    const res = await notionJson<{ results?: Record<string, unknown>[] }>(fetcher, conn.token, '/search', {
      method: 'POST',
      body: {
        ...(query ? { query } : {}),
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: 30,
      },
    });
    if (!res.ok) {
      if (res.status === 401) await clearRevokedNotionToken(c.env.DB, c.get('user').id, conn.token);
      if (res.status === 429 && res.retryAfter) c.header('Retry-After', res.retryAfter);
      return c.json(
        {
          error:
            res.status === 401
              ? 'Notion token expired or revoked. Reconnect Notion.'
              : res.status === 429
                ? 'Notion rate limit reached. Try again in a moment.'
                : 'Notion search failed.',
        },
        mapUpstreamStatus(res.status),
      );
    }
    const items: NotionSearchItem[] = [];
    for (const r of res.data.results ?? []) {
      const objType = r.object;
      if ((objType !== 'page' && objType !== 'database') || typeof r.id !== 'string') continue;
      if (r.archived === true || r.in_trash === true) continue;
      const title = objType === 'database' ? extractDatabaseTitle(r) : extractNotionPageMeta(r).title;
      const editedAt = typeof r.last_edited_time === 'string' ? Date.parse(r.last_edited_time) || now() : now();
      items.push({
        id: r.id,
        type: objType,
        title,
        url: typeof r.url === 'string' ? r.url : '',
        editedAt,
        icon: extractIcon(r),
      });
    }
    return c.json({ items });
  });

  app.post('/integrations/notion/pull', async (c) => {
    const conn = await readNotionToken(c.env.DB, c.get('user').id);
    if (!conn) return c.json({ error: 'Connect Notion first', code: 'notion_not_connected' }, 409);
    const body = await c.req
      .json<{ targetId?: unknown; targetType?: unknown; since?: unknown; startCursor?: unknown }>()
      .catch(() => null);
    const targetId = typeof body?.targetId === 'string' ? body.targetId.trim() : '';
    const targetType = body?.targetType === 'database' ? 'database' : body?.targetType === 'page' ? 'page' : null;
    const since = typeof body?.since === 'number' && Number.isFinite(body.since) && body.since > 0 && body.since <= 8_640_000_000_000_000 ? body.since : 0;
    const startCursor = typeof body?.startCursor === 'string' && body.startCursor.trim() ? body.startCursor.trim().slice(0, 200) : undefined;
    if (!targetType || !NOTION_ID.test(targetId)) {
      return c.json({ error: 'Invalid Notion page or database ID' }, 400);
    }

    const cutoff = since > 0 ? Math.max(0, since - SINCE_OVERLAP_MS) : 0;
    const rawPages: Record<string, unknown>[] = [];
    let hasMore = false;
    let nextCursor: string | null = null;
    const reqBudget = { reqsLeft: MAX_SUBREQUESTS_PER_PULL - 1 };

    if (targetType === 'page') {
      const res = await notionJson<Record<string, unknown>>(fetcher, conn.token, `/pages/${encodeURIComponent(targetId)}`);
      if (!res.ok) {
        if (res.status === 401) await clearRevokedNotionToken(c.env.DB, c.get('user').id, conn.token);
        if (res.status === 429 && res.retryAfter) c.header('Retry-After', res.retryAfter);
        return c.json(
          {
            error:
              res.status === 401
                ? 'Notion token expired or revoked. Reconnect Notion.'
                : 'Could not read that Notion page. Make sure it is shared with your integration.',
          },
          mapUpstreamStatus(res.status),
        );
      }
      if (res.data.archived !== true && res.data.in_trash !== true) {
        rawPages.push(res.data);
      }
    } else {
      const queryBody: Record<string, unknown> = {
        page_size: MAX_PAGES_PER_PULL,
        sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
        ...(startCursor ? { start_cursor: startCursor } : {}),
        ...(cutoff > 0
          ? { filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: new Date(cutoff).toISOString() } } }
          : {}),
      };
      const res = await notionJson<{ results?: Record<string, unknown>[]; has_more?: boolean; next_cursor?: string | null }>(
        fetcher,
        conn.token,
        `/databases/${encodeURIComponent(targetId)}/query`,
        { method: 'POST', body: queryBody },
      );
      if (!res.ok) {
        if (res.status === 401) await clearRevokedNotionToken(c.env.DB, c.get('user').id, conn.token);
        if (res.status === 429 && res.retryAfter) c.header('Retry-After', res.retryAfter);
        return c.json(
          {
            error:
              res.status === 401
                ? 'Notion token expired or revoked. Reconnect Notion.'
                : 'Could not read that Notion database.',
          },
          mapUpstreamStatus(res.status),
        );
      }
      hasMore = !!res.data.has_more;
      nextCursor = hasMore && typeof res.data.next_cursor === 'string' ? res.data.next_cursor : null;
      for (const p of res.data.results ?? []) {
        if (p.archived === true || p.in_trash === true) continue;
        const edited = typeof p.last_edited_time === 'string' ? Date.parse(p.last_edited_time) || 0 : 0;
        if (cutoff && edited > 0 && edited < cutoff) continue;
        rawPages.push(p);
      }
    }

    const pages: PulledNotionPage[] = [];
    const eligible = rawPages.filter((p): p is Record<string, unknown> & { id: string } => {
      if (typeof p.id !== 'string') return false;
      if (targetType === 'page' && cutoff) {
        const edited = typeof p.last_edited_time === 'string' ? Date.parse(p.last_edited_time) || 0 : 0;
        if (edited > 0 && edited < cutoff) return false;
      }
      return true;
    });
    try {
      for (let idx = 0; idx < eligible.length; idx++) {
        const p = eligible[idx];
        const remaining = eligible.length - idx;
        // Reserve at least 1 request for every remaining page in this cursor batch so none are skipped between cursors.
        const maxReqsForPage = Math.max(1, reqBudget.reqsLeft - (remaining - 1));
        const meta = extractNotionPageMeta(p);
        const createdAt = typeof p.created_time === 'string' ? Date.parse(p.created_time) || now() : now();
        const editedAt = typeof p.last_edited_time === 'string' ? Date.parse(p.last_edited_time) || createdAt : createdAt;
        const pageBudget = { blocksLeft: MAX_BLOCKS_PER_PAGE, reqsLeft: maxReqsForPage };
        const blocks = await fetchBlockChildren(fetcher, conn.token, p.id, 0, pageBudget);
        reqBudget.reqsLeft -= maxReqsForPage - pageBudget.reqsLeft;
        pages.push({
          id: p.id,
          title: meta.title,
          url: typeof p.url === 'string' ? p.url : '',
          createdAt,
          editedAt,
          tags: meta.tags,
          blocks,
        });
      }
    } catch (err) {
      if (err instanceof NotionUpstreamError) {
        if (err.status === 401) await clearRevokedNotionToken(c.env.DB, c.get('user').id, conn.token);
        if (err.status === 429 && err.retryAfter) c.header('Retry-After', err.retryAfter);
        return c.json({ error: err.message }, mapUpstreamStatus(err.status));
      }
      throw err;
    }

    return c.json({ pages, hasMore, nextCursor });
  });

  app.post('/integrations/notion/media', async (c) => {
    const conn = await readNotionToken(c.env.DB, c.get('user').id);
    if (!conn) return c.json({ error: 'Connect Notion first', code: 'notion_not_connected' }, 409);
    const body = await c.req.json<{ url?: unknown }>().catch(() => null);
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!isAllowedNotionMediaUrl(url)) return c.json({ error: 'Unsupported media host' }, 400);

    let target = url;
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      const r = await fetchWithTimeout(fetcher, target, { redirect: 'manual' }, 60_000).catch(() => null);
      if (!r) break;
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        await r.body?.cancel().catch(() => undefined);
        if (!loc || !isAllowedNotionMediaUrl(loc, target)) {
          return c.json({ error: 'Blocked unsafe redirect' }, 400);
        }
        target = new URL(loc, target).toString();
        continue;
      }
      res = r;
      break;
    }

    if (!res?.ok) {
      const status = res?.status ?? 502;
      const retryAfter = res?.headers.get('retry-after') ?? null;
      await res?.body?.cancel().catch(() => undefined);
      if (status === 429 && retryAfter) c.header('Retry-After', retryAfter);
      return c.json({ error: 'Could not download Notion media' }, status === 404 ? 404 : status === 429 ? 429 : 502);
    }

    return streamBoundedMedia(res, MAX_MEDIA_BYTES, 'application/octet-stream');
  });
}
