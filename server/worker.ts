import { createApp } from './app';
import { removeExpired } from './cleanup';
import type { Bindings } from './db';
import { runReminders } from './reminders';
import { fillReportsSpace } from './reportsSpace';
import { driveConfigFor, runDriveDeletions } from './driveDeletions';

const app = createApp();

/**
 * The server, run as a Cloudflare Worker. Cloudflare serves the built app from `dist` on its own; only `/api/*` and
 * `/.well-known/*` (where OAuth and MCP clients look for discovery documents) reach this code, as
 * `assets.run_worker_first` in wrangler.jsonc says. On the schedules in wrangler.jsonc: once a day expired rows go,
 * and every five minutes due-date reminders are sent, reports that couldn't be put in the owner's space are, and
 * photos and files of a deleted space are deleted from Drive, a batch at a time.
 */
export default {
  fetch: app.fetch,
  scheduled(event: { cron: string }, env: Bindings, ctx: { waitUntil(work: Promise<unknown>): void }) {
    if (event.cron === DAILY) ctx.waitUntil(removeExpired(env.DB, Date.now()));
    else {
      ctx.waitUntil(runReminders(env, Date.now()));
      ctx.waitUntil(fillReportsSpace(env.DB, env, Date.now()));
      ctx.waitUntil(runDriveDeletions(env.DB, driveConfigFor(env), Date.now()));
    }
  },
};

/** The daily schedule in wrangler.jsonc; the other is the reminders'. */
const DAILY = '17 4 * * *';
