import { createApp } from './app';
import { removeExpired } from './cleanup';
import type { Bindings } from './db';
import { runReminders } from './reminders';
import { fillReportsSpace } from './reportsSpace';
import { driveConfigFor, runDriveDeletions } from './driveDeletions';
import { checkMonitoringAlerts } from './monitoringAlerts';
import { recordCronRun } from './telemetry';

let cachedApp: ReturnType<typeof createApp> | null = null;
const getApp = () => (cachedApp ??= createApp());

/**
 * The server, run as a Cloudflare Worker. Cloudflare serves the built app from `dist` on its own; only `/api/*` and
 * `/.well-known/*` (where OAuth and MCP clients look for discovery documents) reach this code, as
 * `assets.run_worker_first` in wrangler.jsonc says. On the schedules in wrangler.jsonc: once a day expired rows go,
 * and every five minutes due-date reminders are sent, reports that couldn't be put in the owner's space are, and
 * photos and files of a deleted space are deleted from Drive, a batch at a time.
 */
export default {
  fetch: (request: Request, env: Bindings, ctx: Parameters<ReturnType<typeof createApp>['fetch']>[2]) => getApp().fetch(request, env, ctx),
  scheduled(event: { cron: string }, env: Bindings, ctx: { waitUntil(work: Promise<unknown>): void }) {
    const at = Date.now();
    if (event.cron === DAILY) {
      ctx.waitUntil(recordCronRun(env.DB, 'cleanup', () => removeExpired(env.DB, at), at));
    } else {
      ctx.waitUntil(
        Promise.allSettled([
          recordCronRun(env.DB, 'reminders', () => runReminders(env, at), at),
          recordCronRun(env.DB, 'reports_space', () => fillReportsSpace(env.DB, env, at), at),
          recordCronRun(env.DB, 'drive_deletions', () => runDriveDeletions(env.DB, driveConfigFor(env), at), at),
        ]).then(() => recordCronRun(env.DB, 'monitoring_alerts', () => checkMonitoringAlerts(env.DB, env, at), at)),
      );
    }
  },
};

/** The daily schedule in wrangler.jsonc; the other is the reminders'. */
const DAILY = '17 4 * * *';
