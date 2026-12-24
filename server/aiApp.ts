import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { askedScope, REPORTS_MCP, type AiScope } from '../src/domain/aiScope';
import type { AiAccess } from '../src/domain/types';
import { loadAiActivity } from './aiActivity';
import type { AppEnv } from './db';
import type { GoogleFetch } from './drive';
import { driveConfig } from './photos';
import { isOwner } from './reports';
import { isCrossSiteBrowserRequest } from './pairing';
import type { WebFetch } from './unfurl';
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
import { extractMcpOperation, inspectMcpReply, recordMcpCall, runTelemetryTask } from './telemetry';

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
  const parsed: unknown = type.includes('application/json')
    ? await c.req.json().catch(() => null)
    : await c.req.parseBody().catch(() => null);
  const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  return Object.fromEntries(
    Object.entries(raw).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : typeof v === 'boolean' ? [[k, String(v)]] : [])),
  );
}

/** Routes an AI app calls without a session: registration, tokens, and MCP itself. */
export function aiPublicRoutes(
  app: Hono<AppEnv>,
  now: () => number,
  sendPush?: SendPush,
  googleFetch: GoogleFetch = (input, init) => fetch(input, init),
  webFetch: WebFetch = (input, init) => fetch(input, init),
) {
  app.use('/oauth/register', openCors);
  app.use('/oauth/token', openCors);
  app.use('/mcp', openCors);
  app.use('/mcp/reports', openCors);

  app.post('/oauth/register', async (c) => {
    const raw = await c.req.json<unknown>().catch(() => null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: 'invalid_client_metadata', error_description: 'Expected JSON' }, 400);
    }
    const body = raw as Record<string, unknown>;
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
    const started = Date.now();
    const operation = extractMcpOperation(message);
    try {
      const reply = await answer(c, caller, message);
      const outcome = inspectMcpReply(reply);
      runTelemetryTask(
        c,
        recordMcpCall(c.env.DB, {
          scope,
          clientName: caller.app,
          operation,
          ok: outcome.ok,
          errorCode: outcome.errorCode,
          durationMs: Date.now() - started,
          at: now(),
        }),
      );
      return reply === null ? c.body(null, 202) : c.json(reply);
    } catch (err) {
      runTelemetryTask(
        c,
        recordMcpCall(c.env.DB, {
          scope,
          clientName: caller.app,
          operation,
          ok: false,
          errorCode: err instanceof Error && err.name ? err.name : 'exception',
          durationMs: Date.now() - started,
          at: now(),
        }),
      );
      throw err;
    }
  };
  app.all(
    '/mcp',
    mcp('notes', async (c, caller, message) => {
      const { handleMcp } = await import('./mcp');
      return handleMcp(c.env.DB, caller, message, now, { ai: c.env.AI, drive: driveConfig(c, googleFetch), webFetch });
    }),
  );
  app.all(
    '/mcp/reports',
    mcp('reports', async (c, caller, message) => {
      const { handleReportsMcp } = await import('./reportsMcp');
      return handleReportsMcp({ env: c.env, caller, now, send: sendPush }, message);
    }),
  );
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
    if (isCrossSiteBrowserRequest(c)) return c.json({ error: 'forbidden' }, 403);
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
    if (isCrossSiteBrowserRequest(c)) return c.json({ error: 'forbidden' }, 403);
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

  app.delete('/ai/apps/:id', async (c) => {
    if (isCrossSiteBrowserRequest(c)) return c.json({ error: 'forbidden' }, 403);
    return (await revokeGrant(c.env.DB, c.get('user').id, c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
  });

  /** Recent card edits and settings changes made by AI apps on this account's behalf, plus 7-day per-app totals. Pass limit=0 for 7-day counts only. */
  app.get('/ai/activity', async (c) => {
    const appFilter = c.req.query('app')?.trim() || null;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const max = Number.isInteger(rawLimit) && rawLimit >= 0 ? Math.min(rawLimit, 100) : 50;
    return c.json(await loadAiActivity(c.env.DB, c.get('user').id, appFilter, max, now()));
  });
}
