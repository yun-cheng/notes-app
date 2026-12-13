import { DAY } from '../src/domain/dates';
import type { Bindings, Database } from './db';
import { ownerEmails } from './reports';
import { postOwnerSystemCard } from './reportsSpace';
import { utcDay } from './translate';
import type { SendPush } from './webpush';

/**
 * Proactive monitoring alerts posted directly into the owner's Reports space when server 5xx errors,
 * client crashes, or background cron failures cross alert thresholds.
 *
 * Strictly metadata-only: never includes user IDs, emails, note text, titles, or entity IDs.
 */

export const ALERT_COOLDOWN_MS = 6 * 60 * 60_000; // 6 hours between repeat alerts for the same signal
export const ALERT_ESCALATION_MIN_GAP_MS = 30 * 60_000; // At least 30 minutes before re-alerting on a 2x spike
export const ALERT_STATE_RETENTION_MS = 30 * DAY;

export interface MonitoringAlertThresholds {
  /** Minimum 24h server 5xx count before alerting. Default: 10. */
  serverErrors24h: number;
  /** Minimum 24h client crash/error count before alerting. Default: 10. */
  clientErrors24h: number;
}

export const DEFAULT_ALERT_THRESHOLDS: MonitoringAlertThresholds = {
  serverErrors24h: 10,
  clientErrors24h: 10,
};

export interface MonitoringAlertResult {
  sent: string[];
}

type AlertEnv = Pick<Bindings, 'OWNER_EMAILS' | 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'PUSH_SUBJECT'>;

interface SentState {
  alert_key: string;
  last_sent_at: number;
  last_count: number;
}

function shouldSendAlert(
  state: SentState | undefined,
  count: number,
  now: number,
  allowEscalation = true,
): { send: boolean; escalated: boolean } {
  if (!state) return { send: true, escalated: false };
  const age = now - state.last_sent_at;
  if (age >= ALERT_COOLDOWN_MS) return { send: true, escalated: false };
  if (allowEscalation && age >= ALERT_ESCALATION_MIN_GAP_MS && state.last_count > 0 && count >= state.last_count * 2) {
    return { send: true, escalated: true };
  }
  return { send: false, escalated: false };
}

async function markAlertSent(db: Database, alertKey: string, count: number, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO monitoring_alerts_sent (alert_key, last_sent_at, last_count)
       VALUES (?, ?, ?)
       ON CONFLICT(alert_key) DO UPDATE SET
         last_sent_at = excluded.last_sent_at,
         last_count = excluded.last_count`,
    )
    .bind(alertKey, now, count)
    .run();
}

export async function checkMonitoringAlerts(
  db: Database,
  env: AlertEnv,
  now: number,
  options?: { thresholds?: Partial<MonitoringAlertThresholds>; send?: SendPush },
): Promise<MonitoringAlertResult> {
  if (!ownerEmails(env).length) return { sent: [] };

  const thresholds: MonitoringAlertThresholds = {
    serverErrors24h: options?.thresholds?.serverErrors24h ?? DEFAULT_ALERT_THRESHOLDS.serverErrors24h,
    clientErrors24h: options?.thresholds?.clientErrors24h ?? DEFAULT_ALERT_THRESHOLDS.clientErrors24h,
  };

  const since24h = now - DAY;
  const sinceDay = utcDay(since24h);

  const [serverTotalRow, clientTotalRow, cronRows, sentRows] = await Promise.all([
    db
      .prepare(`SELECT COALESCE(SUM(CASE WHEN last_at >= ? THEN count ELSE 0 END), 0) AS total FROM server_errors_daily WHERE day >= ?`)
      .bind(since24h, sinceDay)
      .first<{ total: number }>(),
    db
      .prepare(`SELECT COALESCE(SUM(CASE WHEN last_at >= ? THEN count ELSE 0 END), 0) AS total FROM client_errors_daily WHERE day >= ?`)
      .bind(since24h, sinceDay)
      .first<{ total: number }>(),
    db
      .prepare(`SELECT job, last_run_at, last_status, last_error, fail_count FROM cron_runs WHERE job != 'monitoring_alerts'`)
      .all<{ job: string; last_run_at: number; last_status: string; last_error: string | null; fail_count: number }>(),
    db.prepare(`SELECT alert_key, last_sent_at, last_count FROM monitoring_alerts_sent`).all<SentState>(),
  ]);

  const sentMap = new Map(sentRows.results.map((r) => [r.alert_key, r]));
  const sent: string[] = [];

  // 1. Server 5xx spike
  const serverErrors24h = serverTotalRow?.total ?? 0;
  if (serverErrors24h >= thresholds.serverErrors24h) {
    const key = 'server_errors_24h';
    const decision = shouldSendAlert(sentMap.get(key), serverErrors24h, now);
    if (decision.send) {
      const top = await db
        .prepare(
          `SELECT method, route, status, error_name, SUM(count) AS count
           FROM server_errors_daily
           WHERE day >= ? AND last_at >= ?
           GROUP BY method, route, status, error_name
           ORDER BY count DESC
           LIMIT 3`,
        )
        .bind(sinceDay, since24h)
        .all<{ method: string; route: string; status: number; error_name: string; count: number }>();

      const lines = [
        `${serverErrors24h} server 5xx errors occurred in the last 24 hours (threshold: ${thresholds.serverErrors24h}).`,
        ...top.results.map((r) => `• ${r.method} ${r.route} (${r.status} ${r.error_name}): ${r.count}`),
        'Open /admin to inspect server health and recent errors.',
      ];
      const title = decision.escalated
        ? `Alert: Server errors escalated (${serverErrors24h} in 24h)`
        : `Alert: Server 5xx spike (${serverErrors24h} in 24h)`;
      const ok = await postOwnerSystemCard(
        db,
        env,
        { id: `alert-server-errors-${now}`, title, lines, kind: 'bug' },
        now,
        options?.send,
      );
      if (ok) {
        await markAlertSent(db, key, serverErrors24h, now);
        sent.push(key);
      }
    }
  } else if (serverErrors24h === 0 && sentMap.has('server_errors_24h')) {
    await db.prepare(`DELETE FROM monitoring_alerts_sent WHERE alert_key = ?`).bind('server_errors_24h').run();
  }

  // 2. Client crash/error spike across Web, Android, macOS, and iOS
  const clientErrors24h = clientTotalRow?.total ?? 0;
  if (clientErrors24h >= thresholds.clientErrors24h) {
    const key = 'client_errors_24h';
    const decision = shouldSendAlert(sentMap.get(key), clientErrors24h, now);
    if (decision.send) {
      const [platforms, top] = await Promise.all([
        db
          .prepare(
            `SELECT platform, SUM(count) AS count
             FROM client_errors_daily
             WHERE day >= ? AND last_at >= ?
             GROUP BY platform
             ORDER BY count DESC, platform ASC`,
          )
          .bind(sinceDay, since24h)
          .all<{ platform: string; count: number }>(),
        db
          .prepare(
            `SELECT platform, app_version, route, error_name, SUM(count) AS count
             FROM client_errors_daily
             WHERE day >= ? AND last_at >= ?
             GROUP BY platform, app_version, route, error_name
             ORDER BY count DESC
             LIMIT 3`,
          )
          .bind(sinceDay, since24h)
          .all<{ platform: string; app_version: string; route: string; error_name: string; count: number }>(),
      ]);

      const byPlatform = platforms.results.map((p) => `${p.platform}: ${p.count}`).join(', ');
      const lines = [
        `${clientErrors24h} client crashes/errors reported in the last 24 hours (threshold: ${thresholds.clientErrors24h}).`,
        ...(byPlatform ? [`Platforms: ${byPlatform}`] : []),
        ...top.results.map((r) => `• [${r.platform} v${r.app_version}] ${r.error_name} at ${r.route}: ${r.count}`),
        'Open /admin to inspect crash trends and Sentry details.',
      ];
      const title = decision.escalated
        ? `Alert: Client crashes escalated (${clientErrors24h} in 24h)`
        : `Alert: Client crash spike (${clientErrors24h} in 24h)`;
      const ok = await postOwnerSystemCard(
        db,
        env,
        { id: `alert-client-errors-${now}`, title, lines, kind: 'bug' },
        now,
        options?.send,
      );
      if (ok) {
        await markAlertSent(db, key, clientErrors24h, now);
        sent.push(key);
      }
    }
  } else if (clientErrors24h === 0 && sentMap.has('client_errors_24h')) {
    await db.prepare(`DELETE FROM monitoring_alerts_sent WHERE alert_key = ?`).bind('client_errors_24h').run();
  }

  // 3. Background cron failures (strict 6h cooldown — never escalate on repeated scheduled retries)
  for (const job of cronRows.results) {
    const key = `cron_error:${job.job}`;
    if (job.last_status === 'error' && job.last_run_at >= since24h) {
      const count = Math.max(1, job.fail_count);
      const decision = shouldSendAlert(sentMap.get(key), count, now, false);
      if (decision.send) {
        const lines = [
          `Scheduled Worker job "${job.job}" failed on its latest run (total failures: ${count}).`,
          ...(job.last_error ? [`Error: ${job.last_error}`] : []),
          'Open /admin to inspect cron health and queues.',
        ];
        const safeJob = job.job.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'cron';
        const ok = await postOwnerSystemCard(
          db,
          env,
          { id: `alert-cron-${safeJob}-${now}`, title: `Alert: Background job "${job.job}" failing`, lines, kind: 'bug' },
          now,
          options?.send,
        );
        if (ok) {
          await markAlertSent(db, key, count, now);
          sent.push(key);
        }
      }
    } else if (job.last_status === 'ok' && sentMap.has(key)) {
      await db.prepare(`DELETE FROM monitoring_alerts_sent WHERE alert_key = ?`).bind(key).run();
    }
  }

  return { sent };
}
