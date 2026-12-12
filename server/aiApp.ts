import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { askedScope, REPORTS_MCP, type AiScope } from '../src/domain/aiScope';
import { displayTitle } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import type { SettingsChange } from '../src/domain/settingsChanges';
import type { AiAccess, Card } from '../src/domain/types';
import type { AiActivityItem, AiActivityResponse, AiCardAction } from '../src/sync/protocol';
import type { AppEnv } from './db';
import type { GoogleFetch } from './drive';
import { handleMcp } from './mcp';
import { driveConfig } from './photos';
import { isOwner } from './reports';
import { handleReportsMcp } from './reportsMcp';
import type { SendPush } from './webpush';
import {
  checkClient,
  createCode,
  exchangeCode,
  listGrants,
  OAuthError,
  redirectWith,
  refreshTokens,
  registerClient,
  resolveAccessToken,
  revokeGrant,
  type AiCaller,
} from './oauth';
import { getAiDefaultAccess, setAiDefaultAccess } from './vaults';
import { accountChange, logSettings } from './settingsLog';

const origin = (c: Context) => new URL(c.req.url).origin;

/** AI apps may call these from a browser, with a bearer token rather than cookies, so any origin is fine. */
const openCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id'],
  exposeHeaders: ['www-authenticate', 'mcp-session-id'],
  maxAge: 86_400,
});

function oauthError(c: Context, err: unknown) {
  if (!(err instanceof OAuthError)) throw err;
  return c.json({ error: err.code, error_description: err.message }, err.code === 'invalid_client' ? 401 : 400);
}

function authorizationServer(c: Context) {
  const base = origin(c);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['notes', 'reports'],
  };
}

const MCP_PATH: Record<AiScope, string> = { notes: '/api/mcp', reports: REPORTS_MCP };

/** Where an MCP server's discovery document is: the notes' at the root, as before there were two. */
const resourceDocument = (c: Context, scope: AiScope) => `${origin(c)}/.well-known/oauth-protected-resource${scope === 'reports' ? REPORTS_MCP : ''}`;

function protectedResource(c: Context) {
  const base = origin(c);
  const scope = askedScope({ resource: c.req.path });
  return { resource: base + MCP_PATH[scope], authorization_servers: [base], bearer_methods_supported: ['header'], resource_name: scope === 'reports' ? 'Notes reports' : 'Notes', scopes_supported: [scope] };
}

/** Discovery documents, served at the site root as OAuth and MCP clients expect. */
export function wellKnown() {
  const app = new Hono<AppEnv>();
  app.use(openCors);
  app.get('/oauth-protected-resource', (c) => c.json(protectedResource(c)));
  app.get('/oauth-protected-resource/*', (c) => c.json(protectedResource(c)));
  app.get('/oauth-authorization-server', (c) => c.json(authorizationServer(c)));
  app.get('/oauth-authorization-server/*', (c) => c.json(authorizationServer(c)));
  app.get('/openid-configuration', (c) => c.json(authorizationServer(c)));
  return app;
}

async function readParams(c: Context): Promise<Record<string, string>> {
  const type = c.req.header('content-type') ?? '';
  const raw: Record<string, unknown> = type.includes('application/json')
    ? ((await c.req.json().catch(() => ({}))) as Record<string, unknown>)
    : ((await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>);
  return Object.fromEntries(
    Object.entries(raw).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : typeof v === 'boolean' ? [[k, String(v)]] : [])),
  );
}

/** Routes an AI app calls without a session: registration, tokens, and MCP itself. */
export function aiPublicRoutes(app: Hono<AppEnv>, now: () => number, sendPush?: SendPush, googleFetch: GoogleFetch = (input, init) => fetch(input, init)) {
  app.use('/oauth/register', openCors);
  app.use('/oauth/token', openCors);
  app.use('/mcp', openCors);
  app.use('/mcp/reports', openCors);

  app.post('/oauth/register', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body) return c.json({ error: 'invalid_client_metadata', error_description: 'Expected JSON' }, 400);
    try {
      const at = now();
      const client = await registerClient(c.env.DB, { name: body.client_name, redirect_uris: body.redirect_uris }, at);
      return c.json(
        {
          client_id: client.id,
          client_id_issued_at: Math.floor(at / 1000),
          client_name: client.name,
          redirect_uris: client.redirect_uris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        201,
      );
    } catch (err) {
      return oauthError(c, err);
    }
  });

  app.post('/oauth/token', async (c) => {
    const p = await readParams(c);
    try {
      if (p.grant_type === 'authorization_code') {
        if (!p.code || !p.client_id || !p.redirect_uri) throw new OAuthError('invalid_request', 'code, client_id and redirect_uri are required');
        return c.json(await exchangeCode(c.env.DB, { code: p.code, clientId: p.client_id, redirectUri: p.redirect_uri, verifier: p.code_verifier ?? '', resource: p.resource }, now()));
      }
      if (p.grant_type === 'refresh_token') {
        if (!p.refresh_token || !p.client_id) throw new OAuthError('invalid_request', 'refresh_token and client_id are required');
        return c.json(await refreshTokens(c.env.DB, { refreshToken: p.refresh_token, clientId: p.client_id }, now()));
      }
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
    } catch (err) {
      return oauthError(c, err);
    }
  });

  const mcp = (scope: AiScope, answer: (c: Context<AppEnv>, caller: AiCaller, message: unknown) => Promise<Record<string, unknown> | null>) => async (c: Context<AppEnv>) => {
    const token = c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
    const caller = token ? await resolveAccessToken(c.env.DB, token, scope, now()) : null;
    if (!caller) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${resourceDocument(c, scope)}"${scope === 'reports' ? ', scope="reports"' : ''}`);
      return c.json({ error: 'invalid_token', error_description: `Connect this app to your ${scope} first` }, 401);
    }
    // Asked each time, so someone taken off OWNER_EMAILS can't go on reading them.
    if (scope === 'reports' && !isOwner(c.env, caller.user)) return c.json({ error: 'insufficient_scope', error_description: 'Only the owner of this app can read its reports' }, 403);
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.body(null, 405);
    }
    const message = await c.req.json<unknown>().catch(() => undefined);
    const reply = await answer(c, caller, message);
    return reply === null ? c.body(null, 202) : c.json(reply);
  };
  app.all('/mcp', mcp('notes', (c, caller, message) => handleMcp(c.env.DB, caller, message, now, { ai: c.env.AI, drive: driveConfig(c, googleFetch) })));
  app.all('/mcp/reports', mcp('reports', (c, caller, message) => handleReportsMcp({ env: c.env, caller, now, send: sendPush }, message)));
}

const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

/** Routes the app itself uses, with the person's session: approving an app, and listing or revoking apps. */
export function aiSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/oauth/client', async (c) => {
    try {
      const client = await checkClient(c.env.DB, c.req.query('client_id') ?? '', c.req.query('redirect_uri') ?? '');
      return c.json({ name: client.name, redirect_host: new URL(c.req.query('redirect_uri')!).host || c.req.query('redirect_uri') });
    } catch (err) {
      return oauthError(c, err);
    }
  });

  app.post('/oauth/authorize', async (c) => {
    const p = await readParams(c);
    try {
      await checkClient(c.env.DB, p.client_id ?? '', p.redirect_uri ?? '');
    } catch (err) {
      // Never redirect to an address the client didn't register.
      return oauthError(c, err);
    }
    const back = (params: Record<string, string | undefined>) => c.json({ redirect: redirectWith(p.redirect_uri, { ...params, state: p.state, iss: origin(c) }) });
    if (p.approve !== 'true') return back({ error: 'access_denied' });
    if (p.code_challenge_method !== 'S256' || !CHALLENGE.test(p.code_challenge ?? '')) {
      return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
    }
    const scope = askedScope(p);
    if (scope === 'reports' && !isOwner(c.env, c.get('user'))) return back({ error: 'access_denied', error_description: 'Only the owner of this app can read its reports' });
    const code = await createCode(c.env.DB, { clientId: p.client_id, userId: c.get('user').id, redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, scope }, now());
    return back({ code });
  });

  app.get('/ai/apps', async (c) => {
    const userId = c.get('user').id;
    const [apps, default_access, settings] = await Promise.all([
      listGrants(c.env.DB, userId),
      getAiDefaultAccess(c.env.DB, userId),
      c.env.DB.prepare(`SELECT ai_settings FROM users WHERE id = ?`).bind(userId).first<{ ai_settings: number }>(),
    ]);
    return c.json({ apps, default_access, settings: !!settings?.ai_settings });
  });

  /** The account's AI defaults: access for open spaces, and whether AI apps may change settings (off unless turned on). */
  app.patch('/ai/settings', async (c) => {
    const body = await c.req.json<{ default_access?: unknown; settings?: unknown }>().catch(() => null);
    if (!body || (body.settings === undefined && body.default_access === undefined)) return c.json({ error: 'Choose off, read or write' }, 400);
    if (body.settings !== undefined && typeof body.settings !== 'boolean') return c.json({ error: 'Invalid settings flag' }, 400);
    const access = body.default_access;
    if (access !== undefined && access !== 'off' && access !== 'read' && access !== 'write') return c.json({ error: 'Choose off, read or write' }, 400);
    const userId = c.get('user').id;
    const at = now();
    if (typeof body.settings === 'boolean') {
      const row = await c.env.DB.prepare(`SELECT ai_settings FROM users WHERE id = ?`).bind(userId).first<{ ai_settings: number }>();
      await c.env.DB.prepare(`UPDATE users SET ai_settings = ? WHERE id = ?`).bind(body.settings ? 1 : 0, userId).run();
      await logSettings(c.env.DB, { id: userId }, at, [accountChange(userId, 'ai_settings', !!row?.ai_settings, body.settings)]);
    }
    const vaults = access !== undefined ? await setAiDefaultAccess(c.env.DB, userId, access as AiAccess, { id: userId }, at) : undefined;
    return c.json({
      ...(typeof body.settings === 'boolean' ? { settings: body.settings } : {}),
      ...(access !== undefined ? { default_access: access, vaults } : {}),
    });
  });

  app.delete('/ai/apps/:id', async (c) =>
    (await revokeGrant(c.env.DB, c.get('user').id, c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404),
  );

  /** Recent card edits and settings changes made by AI apps on this account's behalf, plus 7-day per-app totals. Pass limit=0 for 7-day counts only. */
  app.get('/ai/activity', async (c) => {
    const me = c.get('user').id;
    const appFilter = c.req.query('app')?.trim() || null;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const max = Number.isInteger(rawLimit) && rawLimit >= 0 ? Math.min(rawLimit, 100) : 50;
    const cutoff7d = now() - 7 * 86_400_000;

    interface CardVersionActivityRow {
      version_id: number;
      card_id: string;
      started_at: number;
      saved_at: number;
      payload: string;
      via: string;
      version_deleted: number | null;
      vault_id: string;
      card_deleted: number;
      vault_name: string | null;
      vault_encryption: string | null;
      prev_payload: string | null;
      prev_deleted: number | null;
      has_prev: number;
      is_latest: number;
    }

    const [{ results: cardRows }, { results: settingRows }, { results: cardCounts }, { results: settingCounts }] = await Promise.all([
      max > 0
        ? c.env.DB.prepare(
            `SELECT v.id AS version_id, v.card_id, v.started_at, v.saved_at, v.payload, v.via, v.deleted AS version_deleted,
                    c.vault_id, c.deleted AS card_deleted,
                    va.name AS vault_name, va.encryption AS vault_encryption,
                    (SELECT pv.payload FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id ORDER BY pv.id DESC LIMIT 1) AS prev_payload,
                    (SELECT pv.deleted FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id ORDER BY pv.id DESC LIMIT 1) AS prev_deleted,
                    EXISTS (SELECT 1 FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id) AS has_prev,
                    NOT EXISTS (SELECT 1 FROM card_versions nv WHERE nv.card_id = v.card_id AND nv.id > v.id) AS is_latest
             FROM card_versions v
             JOIN cards c ON c.id = v.card_id
             LEFT JOIN vaults va ON va.id = c.vault_id
             WHERE v.author_id = ? AND v.via IS NOT NULL
               AND (? IS NULL OR v.via = ?)
               AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = c.vault_id AND m.user_id = ?)
             ORDER BY v.saved_at DESC, v.id DESC
             LIMIT ?`,
          )
            .bind(me, appFilter, appFilter, me, max)
            .all<CardVersionActivityRow>()
        : Promise.resolve({ results: [] as CardVersionActivityRow[] }),
      max > 0
        ? c.env.DB.prepare(
            `SELECT s.id, s.at, s.scope, s.vault_id, va.name AS vault_name, s.user_id, s.actor_id, u.name AS actor_name, s.via, s.field, s.before, s.after,
                    NOT EXISTS (
                      SELECT 1 FROM settings_changes ns
                      WHERE ns.scope = s.scope AND ns.field = s.field
                        AND ((ns.vault_id IS NULL AND s.vault_id IS NULL) OR ns.vault_id = s.vault_id)
                        AND (s.scope = 'space' OR ns.user_id = s.user_id)
                        AND (ns.at > s.at OR (ns.at = s.at AND ns.rowid > s.rowid))
                    ) AS is_latest
             FROM settings_changes s
             LEFT JOIN vaults va ON va.id = s.vault_id
             LEFT JOIN users u ON u.id = s.actor_id
             WHERE s.actor_id = ? AND s.via IS NOT NULL
               AND (? IS NULL OR s.via = ?)
               AND ((s.scope = 'space' AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = s.vault_id AND m.user_id = ?))
                    OR (s.scope != 'space' AND s.user_id = ?))
             ORDER BY s.at DESC, s.rowid DESC
             LIMIT ?`,
          )
            .bind(me, appFilter, appFilter, me, me, max)
            .all<Record<string, unknown>>()
        : Promise.resolve({ results: [] as Record<string, unknown>[] }),
      c.env.DB.prepare(
        `SELECT v.via, COUNT(*) AS n
         FROM card_versions v
         JOIN cards c ON c.id = v.card_id
         WHERE v.author_id = ? AND v.via IS NOT NULL AND v.saved_at >= ?
           AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = c.vault_id AND m.user_id = ?)
         GROUP BY v.via`,
      )
        .bind(me, cutoff7d, me)
        .all<{ via: string; n: number }>(),
      c.env.DB.prepare(
        `SELECT s.via, COUNT(*) AS n
         FROM settings_changes s
         WHERE s.actor_id = ? AND s.via IS NOT NULL AND s.at >= ?
           AND ((s.scope = 'space' AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = s.vault_id AND m.user_id = ?))
                OR (s.scope != 'space' AND s.user_id = ?))
         GROUP BY s.via`,
      )
        .bind(me, cutoff7d, me, me)
        .all<{ via: string; n: number }>(),
    ]);

    const parseJson = (v: unknown) => {
      if (typeof v !== 'string') return null;
      try {
        return JSON.parse(v) as unknown;
      } catch {
        return null;
      }
    };

    const items: AiActivityItem[] = [];
    for (const r of cardRows) {
      const action: AiCardAction =
        r.version_deleted === 1
          ? 'trashed'
          : r.has_prev && r.prev_deleted === 1
            ? 'restored'
            : !r.has_prev
              ? 'created'
              : 'edited';
      const locked = !!r.vault_encryption || r.payload.startsWith('e1:');
      let title: string | null = null;
      let cardType: 'note' | 'todo' | 'tag' | null = null;
      if (!locked) {
        try {
          const payload = parsePayload(r.payload);
          const card = { ...payload, id: r.card_id, vaultId: r.vault_id, updatedAt: r.saved_at, deleted: !!r.version_deleted, seq: 0 } as Card;
          title = displayTitle(card);
          cardType = payload.type === 'todo' || payload.type === 'tag' ? payload.type : 'note';
        } catch {
          title = null;
        }
      }
      const canAttachUndo = !locked && !!r.is_latest && (!r.prev_payload || !r.prev_payload.startsWith('e1:'));
      items.push({
        kind: 'card',
        id: `v:${r.version_id}`,
        at: r.saved_at,
        via: r.via,
        action,
        card_id: r.card_id,
        version_id: r.version_id,
        vault_id: r.vault_id,
        vault_name: r.vault_name,
        title,
        card_type: cardType,
        deleted: !!r.card_deleted,
        locked,
        ...(canAttachUndo
          ? {
              undo: {
                started_at: r.started_at,
                after_payload: r.payload,
                after_deleted: !!r.version_deleted,
                before: r.prev_payload !== null ? { payload: r.prev_payload, deleted: !!r.prev_deleted } : null,
              },
            }
          : {}),
      });
    }

    for (const r of settingRows) {
      const { is_latest: isLatest, ...rest } = r;
      const change = { ...rest, before: parseJson(rest.before), after: parseJson(rest.after) } as SettingsChange;
      items.push({
        kind: 'setting',
        id: `s:${change.id}`,
        at: change.at,
        via: change.via ?? 'AI app',
        change,
        is_latest: !!isLatest,
      });
    }

    items.sort((a, b) => b.at - a.at);
    const counts_7d: Record<string, number> = {};
    for (const row of [...cardCounts, ...settingCounts]) {
      counts_7d[row.via] = (counts_7d[row.via] ?? 0) + Number(row.n);
    }

    const response: AiActivityResponse = { items: items.slice(0, max), counts_7d };
    return c.json(response);
  });
}
