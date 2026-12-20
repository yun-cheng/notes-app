import type { Context, Hono } from 'hono';
import { matchedRoutes, routePath } from 'hono/route';
import { DAY } from '../src/domain/dates';
import { normalizePlatform, normalizeTelemetryRoute, PRODUCT_EVENT_SET, scrubClientErrorMessage, scrubErrorName, TELEMETRY_PLATFORMS, type TelemetryPlatform } from '../src/domain/telemetry';
import type {
  AdminAlertStateRow,
  AdminAnalyticsDailyPoint,
  AdminClientErrorRow,
  AdminCronJobRow,
  AdminDauPoint,
  AdminEventCount,
  AdminHealthResponse,
  AdminMcpClientStat,
  AdminMcpDailyPoint,
  AdminMcpToolStat,
  AdminPageCount,
  AdminServerErrorRow,
  AdminSlowRouteRow,
  AdminTranslateDailyPoint,
} from '../src/sync/protocol';
import type { AppEnv, Bindings, Database } from './db';
import { ALERT_COOLDOWN_MS, DEFAULT_ALERT_THRESHOLDS } from './monitoringAlerts';
import { isOwner } from './reports';
import { postOwnerSystemCard } from './reportsSpace';
import { DAILY_TRANSLATIONS, TRANSLATE_MODEL, utcDay } from './translate';

/**
 * Metadata-only observability for the Cloudflare Worker, MCP server, and Owner `/admin` health page.
 *
 * Privacy rule: never log or persist note contents, titles, search queries, MCP tool arguments, resource URIs,
 * session tokens, emails, or raw card/vault IDs. Only parameterized route patterns, operation/tool names,
 * client names, status codes, error class names, and aggregate counts/timings are recorded.
 */

export const TELEMETRY_RETENTION_DAYS = 90;
/** Threshold above which a non-SSE Worker request emits a structured slow-request log line. */
export const SLOW_REQUEST_MS = 1_000;
const BOT_USER_ID = 'app-reports';

const cleanToken = (raw: unknown, fallback: string, maxLen = 64): string => {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, maxLen);
  return cleaned || fallback;
};

const cleanClient = (raw: unknown): string => {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw.trim().replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7E]/g, '').slice(0, 64);
  return cleaned || 'unknown';
};

/** Parameterized route pattern for the current Hono request (never raw IDs or tokens). */
export function safeRoutePattern(c: Context<AppEnv>): string {
  try {
    const routes = matchedRoutes(c);
    for (let i = routes.length - 1; i >= 0; i--) {
      const p = routes[i]?.path;
      if (p && p !== '/*' && p !== '/api/*') return cleanToken(p, '/api/*', 96);
    }
    const matched = routePath(c);
    if (matched && matched !== '/*') return cleanToken(matched, '/api/*', 96);
  } catch {
    // Fall back to safe template when no route matched.
  }
  return c.req.path.startsWith('/api/') ? '/api/*' : normalizeTelemetryRoute(c.req.path);
}

/** Extracts a metadata-only operation label from an incoming MCP JSON-RPC message (never arguments or URIs). */
export function extractMcpOperation(message: unknown): string {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return 'invalid';
  const msg = message as { method?: unknown; params?: unknown };
  if (typeof msg.method !== 'string' || !msg.method.trim()) return 'invalid';
  const method = cleanToken(msg.method, 'unknown', 48);
  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? (msg.params as Record<string, unknown>) : null;
  if (method === 'tools/call') return `tool:${cleanToken(params?.name, 'unknown', 48)}`;
  if (method === 'prompts/get') return `prompt:${cleanToken(params?.name, 'unknown', 48)}`;
  // Intentionally omit params.uri for resources/read so vault/card IDs are never recorded.
  return method;
}

/** Classifies an MCP JSON-RPC reply into `{ ok, errorCode }` without inspecting response text. */
export function inspectMcpReply(reply: Record<string, unknown> | null): { ok: boolean; errorCode?: string } {
  if (!reply) return { ok: true };
  const err = reply.error;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    return { ok: false, errorCode: typeof code === 'number' ? String(code) : 'rpc_error' };
  }
  const result = reply.result;
  if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
    return { ok: false, errorCode: 'tool_error' };
  }
  return { ok: true };
}

/** Runs non-critical telemetry work in `waitUntil` on Workers, or awaits safely in tests/local dev. */
export function runTelemetryTask(c: Context<AppEnv>, work: Promise<unknown>): void {
  const safe = work.catch(() => undefined);
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    void safe;
  }
}

/** Emits a structured JSON log line for Cloudflare Workers Observability on slow non-SSE requests. */
export function logSlowRequest(method: string, route: string, status: number, durationMs: number): void {
  console.log(
    JSON.stringify({
      telemetry: 'slow_request',
      method,
      route,
      status,
      ms: Math.max(0, Math.round(durationMs)),
    }),
  );
}

/** Logs and records a slow non-SSE request (>= 1s) into daily D1 rollups by parameterized route. */
export async function recordSlowRequest(
  db: Database,
  entry: { method: string; route: string; status: number; durationMs: number; at: number },
): Promise<void> {
  const day = utcDay(entry.at);
  const method = cleanToken(entry.method.toUpperCase(), 'GET', 16);
  const route = cleanToken(entry.route, '/api/*', 96);
  const ms = Math.max(0, Math.round(entry.durationMs));
  logSlowRequest(method, route, entry.status, ms);

  await db
    .prepare(
      `INSERT INTO slow_requests_daily (day, method, route, count, total_ms, max_ms, last_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(day, method, route) DO UPDATE SET
         count = count + 1,
         total_ms = total_ms + excluded.total_ms,
         max_ms = MAX(max_ms, excluded.max_ms),
         last_at = MAX(last_at, excluded.last_at)`,
    )
    .bind(day, method, route, ms, ms, entry.at)
    .run();
}

const enc = new TextEncoder();

/** Computes a per-day salted, unlinkable 16-hex hash for DAU trend counting without storing raw user IDs. */
export async function dailyUserHash(day: string, userId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`${day}:${userId}`)));
  let hex = '';
  for (let i = 0; i < 8; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/** Records a daily active user bucket (unlinkable across days, zero raw user IDs stored). */
export async function recordDailyActiveUser(db: Database, userId: string, at: number): Promise<void> {
  if (!userId || userId === BOT_USER_ID) return;
  const day = utcDay(at);
  const hash = await dailyUserHash(day, userId);
  await db.prepare(`INSERT OR IGNORE INTO active_users_daily (day, user_hash) VALUES (?, ?)`).bind(day, hash).run();
}

/** Wraps a Cloudflare Workers scheduled cron task, recording its latest status, duration, and failure count. */
export async function recordCronRun(db: Database, job: string, work: () => Promise<unknown>, startedAt: number): Promise<void> {
  const name = cleanToken(job, 'cron', 40);
  const t0 = Date.now();
  try {
    await work();
    const ms = Math.max(0, Date.now() - t0);
    console.log(JSON.stringify({ telemetry: 'cron', job: name, ok: true, ms }));
    await db
      .prepare(
        `INSERT INTO cron_runs (job, last_run_at, last_ok_at, last_status, last_ms, last_error, run_count, fail_count)
         VALUES (?, ?, ?, 'ok', ?, NULL, 1, 0)
         ON CONFLICT(job) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_ok_at = excluded.last_ok_at,
           last_status = 'ok',
           last_ms = excluded.last_ms,
           last_error = NULL,
           run_count = run_count + 1`,
      )
      .bind(name, startedAt, startedAt, ms)
      .run()
      .catch(() => undefined);
  } catch (err) {
    const ms = Math.max(0, Date.now() - t0);
    const errorName = err instanceof Error && err.name ? cleanToken(err.name, 'Error', 64) : 'Error';
    console.error(JSON.stringify({ telemetry: 'cron', job: name, ok: false, error: errorName, ms }));
    await db
      .prepare(
        `INSERT INTO cron_runs (job, last_run_at, last_ok_at, last_status, last_ms, last_error, run_count, fail_count)
         VALUES (?, ?, NULL, 'error', ?, ?, 1, 1)
         ON CONFLICT(job) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_status = 'error',
           last_ms = excluded.last_ms,
           last_error = excluded.last_error,
           run_count = run_count + 1,
           fail_count = fail_count + 1`,
      )
      .bind(name, startedAt, ms, errorName)
      .run()
      .catch(() => undefined);
    throw err;
  }
}

/** Records a metadata-only MCP call to Workers structured logs and daily D1 rollups. */
export async function recordMcpCall(
  db: Database,
  entry: {
    scope: string;
    clientName: string;
    operation: string;
    ok: boolean;
    errorCode?: string;
    durationMs: number;
    at: number;
  },
): Promise<void> {
  const day = utcDay(entry.at);
  const scope = cleanToken(entry.scope, 'notes', 24);
  const client = cleanClient(entry.clientName);
  const operation = cleanToken(entry.operation, 'unknown', 64);
  const ms = Math.max(0, Math.round(entry.durationMs));
  const errInc = entry.ok ? 0 : 1;

  console.log(
    JSON.stringify({
      telemetry: 'mcp',
      scope,
      client,
      op: operation,
      ok: entry.ok,
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      ms,
    }),
  );

  await db
    .prepare(
      `INSERT INTO mcp_telemetry_daily (day, scope, client_name, operation, calls, errors, total_ms, max_ms, last_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(day, scope, client_name, operation) DO UPDATE SET
         calls = calls + 1,
         errors = errors + excluded.errors,
         total_ms = total_ms + excluded.total_ms,
         max_ms = MAX(max_ms, excluded.max_ms),
         last_at = MAX(last_at, excluded.last_at)`,
    )
    .bind(day, scope, client, operation, errInc, ms, ms, entry.at)
    .run();
}

/** Records a metadata-only 5xx / uncaught Worker error to structured logs and daily D1 rollups. */
export async function recordServerError(
  db: Database,
  entry: {
    method: string;
    route: string;
    status: number;
    errorName: string;
    at: number;
  },
): Promise<void> {
  const day = utcDay(entry.at);
  const method = cleanToken(entry.method.toUpperCase(), 'GET', 16);
  const route = cleanToken(entry.route, '/api/*', 96);
  const status = Number.isInteger(entry.status) && entry.status >= 400 && entry.status < 600 ? entry.status : 500;
  const errorName = cleanToken(entry.errorName, 'Error', 64);

  console.error(
    JSON.stringify({
      telemetry: 'server_error',
      method,
      route,
      status,
      error: errorName,
    }),
  );

  await db
    .prepare(
      `INSERT INTO server_errors_daily (day, method, route, status, error_name, count, last_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(day, method, route, status, error_name) DO UPDATE SET
         count = count + 1,
         last_at = MAX(last_at, excluded.last_at)`,
    )
    .bind(day, method, route, status, errorName, entry.at)
    .run();
}

const MAX_EVENT_BATCH = 50;

/** Records a batch of allowlisted anonymous product events into daily counters (zero user IDs or content). */
export async function recordProductEvents(
  db: Database,
  platformRaw: unknown,
  events: readonly { event?: unknown; route?: unknown; count?: unknown }[],
  at: number,
): Promise<number> {
  const day = utcDay(at);
  const platform = normalizePlatform(platformRaw);
  const merged = new Map<string, { event: string; route: string; count: number }>();

  for (const item of events.slice(0, MAX_EVENT_BATCH)) {
    if (!item || typeof item.event !== 'string' || !PRODUCT_EVENT_SET.has(item.event)) continue;
    const route = item.event === 'page_viewed' ? normalizeTelemetryRoute(item.route) : '';
    const inc = typeof item.count === 'number' && Number.isFinite(item.count) ? Math.max(1, Math.min(50, Math.floor(item.count))) : 1;
    const key = `${item.event}\0${route}`;
    const existing = merged.get(key);
    if (existing) existing.count = Math.min(200, existing.count + inc);
    else merged.set(key, { event: item.event, route, count: inc });
  }

  if (merged.size === 0) return 0;
  const statements = [...merged.values()].map((row) =>
    db
      .prepare(
        `INSERT INTO product_events_daily (day, event, route, platform, count)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(day, event, route, platform) DO UPDATE SET
           count = count + excluded.count`,
      )
      .bind(day, row.event, row.route, platform, row.count),
  );
  await db.batch(statements);
  return merged.size;
}

const MAX_DAILY_ERROR_SIGNATURES = 500;

/** Records a scrubbed frontend crash/error into Workers structured logs and daily D1 rollups (zero user IDs or PII). */
export async function recordClientError(
  db: Database,
  entry: {
    platform: unknown;
    appVersion?: unknown;
    route: unknown;
    errorName: unknown;
    message: unknown;
    at: number;
  },
): Promise<void> {
  const day = utcDay(entry.at);
  const platform = normalizePlatform(entry.platform);
  const appVersion = typeof entry.appVersion === 'string' ? entry.appVersion.trim().replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 32) : '';
  const route = normalizeTelemetryRoute(entry.route);
  const errorName = scrubErrorName(entry.errorName, 'Error');
  let messageKey = scrubClientErrorMessage(entry.message);

  // Guard daily D1 cardinality so crafted unique error messages can't bloat `client_errors_daily`.
  const existing = await db
    .prepare(
      `SELECT 1 AS yes FROM client_errors_daily
       WHERE day = ? AND platform = ? AND app_version = ? AND route = ? AND error_name = ? AND message_key = ?`,
    )
    .bind(day, platform, appVersion, route, errorName, messageKey)
    .first<{ yes: number }>();
  if (!existing) {
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS n FROM client_errors_daily WHERE day = ?`)
      .bind(day)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_DAILY_ERROR_SIGNATURES) {
      messageKey = '(other errors)';
    }
  }

  console.error(
    JSON.stringify({
      telemetry: 'client_error',
      platform,
      ...(appVersion ? { version: appVersion } : {}),
      route,
      error: errorName,
      msg: messageKey,
    }),
  );

  await db
    .prepare(
      `INSERT INTO client_errors_daily (day, platform, app_version, route, error_name, message_key, count, last_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(day, platform, app_version, route, error_name, message_key) DO UPDATE SET
         count = count + 1,
         last_at = MAX(last_at, excluded.last_at)`,
    )
    .bind(day, platform, appVersion, route, errorName, messageKey, entry.at)
    .run();
}

const VALID_PLATFORM_FILTER = new Set<string>(TELEMETRY_PLATFORMS);

function parsePlatformFilter(raw: unknown): TelemetryPlatform | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return VALID_PLATFORM_FILTER.has(trimmed) ? (trimmed as TelemetryPlatform) : null;
}

function externalDashboardLinks(env?: Pick<Bindings, 'POSTHOG_KEY' | 'POSTHOG_HOST' | 'SENTRY_DSN'>) {
  const posthogConfigured = Boolean(env?.POSTHOG_KEY?.trim());
  let posthogUrl: string | null = null;
  if (posthogConfigured) {
    const rawHost = (env?.POSTHOG_HOST ?? 'https://us.i.posthog.com').trim().toLowerCase();
    posthogUrl = rawHost.includes('eu.') ? 'https://eu.posthog.com' : 'https://us.posthog.com';
  }
  const sentryConfigured = Boolean(env?.SENTRY_DSN?.trim());
  const sentryUrl = sentryConfigured ? 'https://sentry.io' : null;
  return { posthogConfigured, posthogUrl, sentryConfigured, sentryUrl };
}

/** Aggregates metadata-only usage, MCP telemetry, and error rollups for the Owner `/admin` dashboard. */
export async function loadAdminHealth(
  db: Database,
  days: number,
  now: number,
  options?: { platform?: string | null; env?: Pick<Bindings, 'POSTHOG_KEY' | 'POSTHOG_HOST' | 'SENTRY_DSN'> },
): Promise<AdminHealthResponse> {
  const windowDays = Math.max(1, Math.min(90, Math.floor(days)));
  const platformFilter = parsePlatformFilter(options?.platform);
  const sinceDay = utcDay(now - (windowDays - 1) * DAY);
  const since24h = now - DAY;
  const since7d = now - 7 * DAY;
  const since30d = now - 30 * DAY;

  const platformWhere = platformFilter ? ' AND platform = ?' : '';
  const platformArgs = platformFilter ? [platformFilter] : [];

  const [
    userStats,
    sessionStats,
    vaultStats,
    sharedVaultStats,
    cardStats,
    attachmentStats,
    openReportsRow,
    driveRow,
    integrationRows,
    telegramRow,
    aiAppsRow,
    mcpToolRows,
    mcpClientRows,
    mcpDailyRows,
    errorRecentRows,
    errorTotalsRow,
    analyticsPageRows,
    analyticsFeatureRows,
    analyticsPlatformRows,
    analyticsDailyRows,
    clientErrorRecentRows,
    clientErrorTotalsRow,
    clientErrorPlatformRows,
    dauRows,
    slowRouteRows,
    slowTotalRow,
    cronRows,
    queueCountsRow,
    alertSentRows,
    translateDailyRows,
    translateWindowUsersRow,
    translateTodayCappedRow,
    translateStoredRow,
    translateByLangRows,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS dau,
           SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS wau,
           SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS mau,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new7d,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new30d
         FROM users WHERE id != ?`,
      )
      .bind(since24h, since7d, since30d, since7d, since30d, BOT_USER_ID)
      .first<{ total: number; dau: number | null; wau: number | null; mau: number | null; new7d: number | null; new30d: number | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?`).bind(now).first<{ n: number }>(),
    db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN encryption IS NOT NULL THEN 1 ELSE 0 END) AS encrypted,
           SUM(CASE WHEN lock = 'pin' AND encryption IS NULL THEN 1 ELSE 0 END) AS pinned
         FROM vaults`,
      )
      .first<{ total: number; encrypted: number | null; pinned: number | null }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM (SELECT vault_id FROM vault_members GROUP BY vault_id HAVING COUNT(*) > 1)`)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END) AS trashed
         FROM cards`,
      )
      .first<{ active: number | null; trashed: number | null }>(),
    db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM attachments WHERE trashed_at IS NULL`)
      .first<{ n: number; bytes: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE status NOT IN ('done', 'closed')`).first<{ n: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM drive_accounts`).first<{ n: number }>(),
    db
      .prepare(`SELECT provider, COUNT(*) AS n FROM user_integrations GROUP BY provider`)
      .all<{ provider: string; n: number }>(),
    db
      .prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM telegram_synced_links WHERE deleted = 0`)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM oauth_grants WHERE refresh_expires_at > ?`)
      .bind(now)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT operation, scope, SUM(calls) AS calls, SUM(errors) AS errors, SUM(total_ms) AS total_ms, MAX(max_ms) AS max_ms
         FROM mcp_telemetry_daily
         WHERE day >= ?
         GROUP BY operation, scope
         ORDER BY calls DESC, operation ASC
         LIMIT 25`,
      )
      .bind(sinceDay)
      .all<{ operation: string; scope: string; calls: number; errors: number; total_ms: number; max_ms: number }>(),
    db
      .prepare(
        `SELECT client_name, SUM(calls) AS calls, SUM(errors) AS errors, SUM(total_ms) AS total_ms
         FROM mcp_telemetry_daily
         WHERE day >= ?
         GROUP BY client_name
         ORDER BY calls DESC, client_name ASC
         LIMIT 15`,
      )
      .bind(sinceDay)
      .all<{ client_name: string; calls: number; errors: number; total_ms: number }>(),
    db
      .prepare(
        `SELECT day, SUM(calls) AS calls, SUM(errors) AS errors, SUM(total_ms) AS total_ms, MAX(max_ms) AS max_ms
         FROM mcp_telemetry_daily
         WHERE day >= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .bind(sinceDay)
      .all<{ day: string; calls: number; errors: number; total_ms: number; max_ms: number }>(),
    db
      .prepare(
        `SELECT day, method, route, status, error_name, count, last_at
         FROM server_errors_daily
         WHERE day >= ?
         ORDER BY last_at DESC
         LIMIT 30`,
      )
      .bind(sinceDay)
      .all<{ day: string; method: string; route: string; status: number; error_name: string; count: number; last_at: number }>(),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN last_at >= ? THEN count ELSE 0 END), 0) AS total24h,
           COALESCE(SUM(count), 0) AS totalWindow
         FROM server_errors_daily
         WHERE day >= ?`,
      )
      .bind(since24h, sinceDay)
      .first<{ total24h: number; totalWindow: number }>(),
    db
      .prepare(
        `SELECT route, SUM(count) AS views
         FROM product_events_daily
         WHERE day >= ? AND event = 'page_viewed' AND route != ''${platformWhere}
         GROUP BY route
         ORDER BY views DESC, route ASC
         LIMIT 15`,
      )
      .bind(sinceDay, ...platformArgs)
      .all<{ route: string; views: number }>(),
    db
      .prepare(
        `SELECT event, SUM(count) AS count
         FROM product_events_daily
         WHERE day >= ? AND event != 'page_viewed'${platformWhere}
         GROUP BY event
         ORDER BY count DESC, event ASC
         LIMIT 20`,
      )
      .bind(sinceDay, ...platformArgs)
      .all<{ event: string; count: number }>(),
    db
      .prepare(
        `SELECT platform, SUM(count) AS count
         FROM product_events_daily
         WHERE day >= ?
         GROUP BY platform
         ORDER BY count DESC, platform ASC`,
      )
      .bind(sinceDay)
      .all<{ platform: string; count: number }>(),
    db
      .prepare(
        `SELECT
           day,
           COALESCE(SUM(CASE WHEN event = 'page_viewed' THEN count ELSE 0 END), 0) AS pageViews,
           COALESCE(SUM(CASE WHEN event != 'page_viewed' THEN count ELSE 0 END), 0) AS actions
         FROM product_events_daily
         WHERE day >= ?${platformWhere}
         GROUP BY day
         ORDER BY day ASC`,
      )
      .bind(sinceDay, ...platformArgs)
      .all<{ day: string; pageViews: number; actions: number }>(),
    db
      .prepare(
        `SELECT day, platform, app_version, route, error_name, message_key, count, last_at
         FROM client_errors_daily
         WHERE day >= ?${platformWhere}
         ORDER BY last_at DESC
         LIMIT 25`,
      )
      .bind(sinceDay, ...platformArgs)
      .all<{ day: string; platform: string; app_version: string; route: string; error_name: string; message_key: string; count: number; last_at: number }>(),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN last_at >= ? THEN count ELSE 0 END), 0) AS total24h,
           COALESCE(SUM(count), 0) AS totalWindow
         FROM client_errors_daily
         WHERE day >= ?${platformWhere}`,
      )
      .bind(since24h, sinceDay, ...platformArgs)
      .first<{ total24h: number; totalWindow: number }>(),
    db
      .prepare(
        `SELECT platform, SUM(count) AS count
         FROM client_errors_daily
         WHERE day >= ?
         GROUP BY platform
         ORDER BY count DESC, platform ASC`,
      )
      .bind(sinceDay)
      .all<{ platform: string; count: number }>(),
    db
      .prepare(
        `SELECT day, COUNT(*) AS dau
         FROM active_users_daily
         WHERE day >= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .bind(sinceDay)
      .all<{ day: string; dau: number }>(),
    db
      .prepare(
        `SELECT method, route, SUM(count) AS count, SUM(total_ms) AS total_ms, MAX(max_ms) AS max_ms, MAX(last_at) AS last_at
         FROM slow_requests_daily
         WHERE day >= ?
         GROUP BY method, route
         ORDER BY count DESC, max_ms DESC
         LIMIT 20`,
      )
      .bind(sinceDay)
      .all<{ method: string; route: string; count: number; total_ms: number; max_ms: number; last_at: number }>(),
    db
      .prepare(`SELECT COALESCE(SUM(count), 0) AS total FROM slow_requests_daily WHERE day >= ?`)
      .bind(sinceDay)
      .first<{ total: number }>(),
    db
      .prepare(`SELECT job, last_run_at, last_ok_at, last_status, last_ms, last_error, run_count, fail_count FROM cron_runs ORDER BY job ASC`)
      .all<{ job: string; last_run_at: number; last_ok_at: number | null; last_status: string; last_ms: number; last_error: string | null; run_count: number; fail_count: number }>(),
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM drive_deletions) AS driveDeletions,
           (SELECT COUNT(*) FROM reports WHERE card_id IS NULL) AS pendingReports,
           (SELECT COUNT(*) FROM attachment_uploads) AS activeUploads`,
      )
      .first<{ driveDeletions: number; pendingReports: number; activeUploads: number }>(),
    db
      .prepare(`SELECT alert_key, last_sent_at, last_count FROM monitoring_alerts_sent ORDER BY last_sent_at DESC`)
      .all<{ alert_key: string; last_sent_at: number; last_count: number }>(),
    db
      .prepare(
        `SELECT day, COALESCE(SUM(count), 0) AS calls, COUNT(DISTINCT user_id) AS users
         FROM translation_counts
         WHERE day >= ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .bind(sinceDay)
      .all<{ day: string; calls: number; users: number }>(),
    db
      .prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM translation_counts WHERE day >= ?`)
      .bind(sinceDay)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM translation_counts WHERE day = ? AND count >= ?`)
      .bind(utcDay(now), DAILY_TRANSLATIONS)
      .first<{ n: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM card_translations`).first<{ n: number }>(),
    db
      .prepare(
        `SELECT target_lang AS lang, COUNT(*) AS count
         FROM card_translations
         GROUP BY target_lang
         ORDER BY count DESC, target_lang ASC
         LIMIT 10`,
      )
      .all<{ lang: string; count: number }>(),
  ]);

  const byProvider = new Map(integrationRows.results.map((r) => [r.provider, r.n]));

  let mcpCalls = 0;
  let mcpErrors = 0;
  let mcpTotalMs = 0;
  let mcpMaxMs = 0;
  for (const d of mcpDailyRows.results) {
    mcpCalls += d.calls;
    mcpErrors += d.errors;
    mcpTotalMs += d.total_ms;
    if (d.max_ms > mcpMaxMs) mcpMaxMs = d.max_ms;
  }

  const byTool: AdminMcpToolStat[] = mcpToolRows.results.map((r) => ({
    operation: r.operation,
    scope: r.scope,
    calls: r.calls,
    errors: r.errors,
    avgMs: r.calls > 0 ? Math.round(r.total_ms / r.calls) : 0,
    maxMs: r.max_ms,
  }));

  const byClient: AdminMcpClientStat[] = mcpClientRows.results.map((r) => ({
    client: r.client_name,
    calls: r.calls,
    errors: r.errors,
    avgMs: r.calls > 0 ? Math.round(r.total_ms / r.calls) : 0,
  }));

  // Fill every UTC day in the window so the chart always has a continuous timeline.
  const dailyMap = new Map(mcpDailyRows.results.map((r) => [r.day, r]));
  const daily: AdminMcpDailyPoint[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = utcDay(now - i * DAY);
    const row = dailyMap.get(day);
    daily.push({ day, calls: row?.calls ?? 0, errors: row?.errors ?? 0 });
  }

  const recentErrors: AdminServerErrorRow[] = errorRecentRows.results.map((r) => ({
    day: r.day,
    method: r.method,
    route: r.route,
    status: r.status,
    errorName: r.error_name,
    count: r.count,
    lastAt: r.last_at,
  }));

  let pageViews = 0;
  let featureActions = 0;
  const analyticsDailyMap = new Map(analyticsDailyRows.results.map((r) => [r.day, r]));
  const analyticsDaily: AdminAnalyticsDailyPoint[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = utcDay(now - i * DAY);
    const row = analyticsDailyMap.get(day);
    const pv = row?.pageViews ?? 0;
    const act = row?.actions ?? 0;
    pageViews += pv;
    featureActions += act;
    analyticsDaily.push({ day, pageViews: pv, actions: act });
  }

  const topPages: AdminPageCount[] = analyticsPageRows.results.map((r) => ({ route: r.route, views: r.views }));
  const topFeatures: AdminEventCount[] = analyticsFeatureRows.results.map((r) => ({ event: r.event, count: r.count }));
  const recentClientErrors: AdminClientErrorRow[] = clientErrorRecentRows.results.map((r) => ({
    day: r.day,
    platform: r.platform,
    appVersion: r.app_version,
    route: r.route,
    errorName: r.error_name,
    messageKey: r.message_key,
    count: r.count,
    lastAt: r.last_at,
  }));

  const dauMap = new Map(dauRows.results.map((r) => [r.day, r.dau]));
  const dailyActive: AdminDauPoint[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = utcDay(now - i * DAY);
    dailyActive.push({ day, dau: dauMap.get(day) ?? 0 });
  }

  const slowRoutes: AdminSlowRouteRow[] = slowRouteRows.results.map((r) => ({
    method: r.method,
    route: r.route,
    count: r.count,
    avgMs: r.count > 0 ? Math.round(r.total_ms / r.count) : 0,
    maxMs: r.max_ms,
    lastAt: r.last_at,
  }));

  const cronJobs: AdminCronJobRow[] = cronRows.results.map((r) => ({
    job: r.job,
    lastRunAt: r.last_run_at,
    lastOkAt: r.last_ok_at,
    lastStatus: r.last_status,
    lastMs: r.last_ms,
    lastError: r.last_error,
    runCount: r.run_count,
    failCount: r.fail_count,
  }));

  const alertSent: AdminAlertStateRow[] = alertSentRows.results.map((r) => ({
    alertKey: r.alert_key,
    lastSentAt: r.last_sent_at,
    lastCount: r.last_count,
  }));

  const todayKey = utcDay(now);
  const trDailyMap = new Map(translateDailyRows.results.map((r) => [r.day, r]));
  let translateWindowCalls = 0;
  const translateDaily: AdminTranslateDailyPoint[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const day = utcDay(now - i * DAY);
    const row = trDailyMap.get(day);
    const calls = row?.calls ?? 0;
    translateWindowCalls += calls;
    translateDaily.push({ day, calls, users: row?.users ?? 0 });
  }
  const todayTranslateRow = trDailyMap.get(todayKey);

  return {
    generatedAt: now,
    days: windowDays,
    platform: platformFilter,
    users: {
      total: userStats?.total ?? 0,
      dau: userStats?.dau ?? 0,
      wau: userStats?.wau ?? 0,
      mau: userStats?.mau ?? 0,
      activeSessions: sessionStats?.n ?? 0,
      new7d: userStats?.new7d ?? 0,
      new30d: userStats?.new30d ?? 0,
      dailyActive,
    },
    content: {
      vaults: vaultStats?.total ?? 0,
      sharedVaults: sharedVaultStats?.n ?? 0,
      encryptedVaults: vaultStats?.encrypted ?? 0,
      pinLockedVaults: vaultStats?.pinned ?? 0,
      activeCards: cardStats?.active ?? 0,
      trashedCards: cardStats?.trashed ?? 0,
      attachments: attachmentStats?.n ?? 0,
      attachmentBytes: attachmentStats?.bytes ?? 0,
      openReports: openReportsRow?.n ?? 0,
    },
    integrations: {
      drive: driveRow?.n ?? 0,
      notion: byProvider.get('notion') ?? 0,
      googlePhotos: byProvider.get('google_photos') ?? 0,
      telegramUsers: telegramRow?.n ?? 0,
      aiApps: aiAppsRow?.n ?? 0,
    },
    mcp: {
      totalCalls: mcpCalls,
      totalErrors: mcpErrors,
      avgMs: mcpCalls > 0 ? Math.round(mcpTotalMs / mcpCalls) : 0,
      maxMs: mcpMaxMs,
      byTool,
      byClient,
      daily,
    },
    translations: {
      model: TRANSLATE_MODEL,
      dailyLimit: DAILY_TRANSLATIONS,
      todayCalls: todayTranslateRow?.calls ?? 0,
      todayUsers: todayTranslateRow?.users ?? 0,
      cappedUsersToday: translateTodayCappedRow?.n ?? 0,
      windowCalls: translateWindowCalls,
      windowUsers: translateWindowUsersRow?.n ?? 0,
      storedEntries: translateStoredRow?.n ?? 0,
      daily: translateDaily,
      byTargetLang: translateByLangRows.results,
    },
    analytics: {
      pageViews,
      featureActions,
      topPages,
      topFeatures,
      byPlatform: analyticsPlatformRows.results,
      daily: analyticsDaily,
    },
    clientErrors: {
      total24h: clientErrorTotalsRow?.total24h ?? 0,
      totalWindow: clientErrorTotalsRow?.totalWindow ?? 0,
      byPlatform: clientErrorPlatformRows.results,
      recent: recentClientErrors,
    },
    slowRequests: {
      totalWindow: slowTotalRow?.total ?? 0,
      routes: slowRoutes,
    },
    crons: {
      jobs: cronJobs,
      queues: {
        driveDeletions: queueCountsRow?.driveDeletions ?? 0,
        pendingReports: queueCountsRow?.pendingReports ?? 0,
        activeUploads: queueCountsRow?.activeUploads ?? 0,
      },
    },
    alerts: {
      thresholds: { ...DEFAULT_ALERT_THRESHOLDS },
      cooldownHours: Math.round(ALERT_COOLDOWN_MS / 3_600_000),
      sent: alertSent,
    },
    external: externalDashboardLinks(options?.env),
    errors: {
      total24h: errorTotalsRow?.total24h ?? 0,
      totalWindow: errorTotalsRow?.totalWindow ?? 0,
      recent: recentErrors,
    },
  };
}

const MAX_TELEMETRY_EVENTS_BYTES = 16 * 1024;
const MAX_TELEMETRY_ERROR_BYTES = 4 * 1024;
const RATE_WINDOW_MS = 60_000;
const MAX_EVENTS_PER_MIN = 60;
const MAX_ERRORS_PER_MIN = 30;
const MAX_RATE_KEYS = 5_000;

async function readBoundedJson(c: Context<AppEnv>, maxBytes: number): Promise<Record<string, unknown> | null | 'too_large'> {
  const cl = Number(c.req.header('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) return 'too_large';
  const text = await c.req.text().catch(() => '');
  if (text.length > maxBytes) return 'too_large';
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Registers authenticated telemetry ingest endpoints and the owner-only `/api/admin/health` dashboard API. */
export function monitoringRoutes(app: Hono<AppEnv>, now: () => number) {
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  const allowRate = (key: string, limit: number, ts: number): boolean => {
    if (rateBuckets.size > MAX_RATE_KEYS) rateBuckets.clear();
    const cur = rateBuckets.get(key);
    if (!cur || ts - cur.windowStart >= RATE_WINDOW_MS) {
      rateBuckets.set(key, { windowStart: ts, count: 1 });
      return true;
    }
    if (cur.count >= limit) return false;
    cur.count++;
    return true;
  };

  app.post('/telemetry/events', async (c) => {
    const ts = now();
    if (!allowRate(`ev:${c.get('user').id}`, MAX_EVENTS_PER_MIN, ts)) {
      return c.json({ error: 'Too many telemetry requests' }, 429);
    }
    const body = await readBoundedJson(c, MAX_TELEMETRY_EVENTS_BYTES);
    if (body === 'too_large') return c.json({ error: 'Telemetry payload too large' }, 413);
    if (!body || !Array.isArray(body.events)) return c.json({ error: 'Invalid events' }, 400);
    const accepted = await recordProductEvents(
      c.env.DB,
      body.platform,
      body.events as { event?: unknown; route?: unknown; count?: unknown }[],
      ts,
    );
    return c.json({ ok: true as const, accepted });
  });

  app.post('/telemetry/errors', async (c) => {
    const ts = now();
    if (!allowRate(`err:${c.get('user').id}`, MAX_ERRORS_PER_MIN, ts)) {
      return c.json({ error: 'Too many error reports' }, 429);
    }
    const body = await readBoundedJson(c, MAX_TELEMETRY_ERROR_BYTES);
    if (body === 'too_large') return c.json({ error: 'Error report payload too large' }, 413);
    if (!body) return c.json({ error: 'Invalid error report' }, 400);
    const hasName = typeof body.errorName === 'string' && body.errorName.trim().length > 0;
    const hasMsg = typeof body.message === 'string' && body.message.trim().length > 0;
    if (!hasName && !hasMsg) return c.json({ error: 'Invalid error report' }, 400);
    await recordClientError(c.env.DB, {
      platform: body.platform,
      appVersion: body.appVersion,
      route: body.route,
      errorName: body.errorName,
      message: body.message,
      at: ts,
    });
    return c.json({ ok: true as const });
  });

  app.get('/admin/health', async (c) => {
    if (!isOwner(c.env, c.get('user'))) {
      return c.json({ error: 'Only the owner of this app can view monitoring health' }, 403);
    }
    const rawDays = Number(c.req.query('days') ?? 7);
    const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(90, Math.floor(rawDays)) : 7;
    const platform = c.req.query('platform') ?? null;
    return c.json<AdminHealthResponse>(await loadAdminHealth(c.env.DB, days, now(), { platform, env: c.env }));
  });

  app.post('/admin/alerts/test', async (c) => {
    if (!isOwner(c.env, c.get('user'))) {
      return c.json({ error: 'Only the owner of this app can send test monitoring alerts' }, 403);
    }
    const ts = now();
    const delivered = await postOwnerSystemCard(
      c.env.DB,
      c.env,
      {
        id: `alert-test-${ts}`,
        title: 'Test alert: Proactive monitoring alerts are active',
        lines: [
          `Thresholds: >= ${DEFAULT_ALERT_THRESHOLDS.serverErrors24h} server 5xx / 24h, >= ${DEFAULT_ALERT_THRESHOLDS.clientErrors24h} client crashes / 24h, or any failing background cron job.`,
          'Open /admin to inspect monitoring health.',
        ],
        kind: 'bug',
      },
      ts,
    );
    return c.json({ ok: true as const, delivered });
  });
}
