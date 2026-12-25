import { createApp } from './app';
import { removeExpired } from './cleanup';
import type { Bindings } from './db';
import { runReminders } from './reminders';
import { runEntryRemindersAndScheduled } from './entryReminders';
import { pruneExpiredDisappearingCards } from './disappearing';
import { pollDueSpaceFeeds } from './spaceFeeds';
import { runScheduledFeedAi } from './feedDigest';
import { fillReportsSpace } from './reportsSpace';
import { driveConfigFor, runDriveDeletions } from './driveDeletions';
import { checkMonitoringAlerts } from './monitoringAlerts';
import { recordCronRun } from './telemetry';

let cachedApp: ReturnType<typeof createApp> | null = null;
const getApp = () => (cachedApp ??= createApp());

const STATIC_ASSET_EXT =
  /\.(?:js|mjs|cjs|css|map|wasm|html?|png|jpe?g|webp|gif|avif|svg|ico|json|webmanifest|bin|txt|xml|woff2?|ttf|otf)$/i;

/**
 * Paths that represent static build/media files rather than client-side SPA routes.
 * When one of these is missing (e.g. a hashed chunk from an older deploy), the server must return 404 — never
 * index.html with HTTP 200, which would cause Workbox precaching to cache HTML under a .js URL and brick the app.
 */
export function isStaticAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/models/') ||
    pathname.startsWith('/places/') ||
    STATIC_ASSET_EXT.test(pathname)
  );
}

const notFound = () =>
  new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });

type WorkerCtx = Parameters<ReturnType<typeof createApp>['fetch']>[2];

export async function handleWorkerRequest(request: Request, env: Bindings, ctx?: WorkerCtx): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith('/.well-known/')) {
    return getApp().fetch(request, env, ctx);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return notFound();
  }
  if (isStaticAssetPath(url.pathname)) {
    return notFound();
  }
  if (env.ASSETS) {
    return env.ASSETS.fetch(new Request(new URL('/', url), { method: request.method, headers: request.headers }));
  }
  return notFound();
}

/**
 * The server, run as a Cloudflare Worker. Existing static files in `dist` bypass the Worker directly at the edge;
 * `/api/*` and `/.well-known/*` run first here (`assets.run_worker_first` in wrangler.jsonc), and any missing path
 * falls through so stale `/assets/*` files return 404 while client-side SPA routes receive `/`. On the schedules in
 * wrangler.jsonc: once a day expired rows go, and every five minutes due-date reminders are sent, reports that
 * couldn't be put in the owner's space are, and photos and files of a deleted space are deleted from Drive, a batch
 * at a time.
 */
export default {
  fetch: (request: Request, env: Bindings, ctx: WorkerCtx) => handleWorkerRequest(request, env, ctx),
  scheduled(event: { cron: string }, env: Bindings, ctx: { waitUntil(work: Promise<unknown>): void }) {
    const at = Date.now();
    if (event.cron === DAILY) {
      ctx.waitUntil(recordCronRun(env.DB, 'cleanup', () => removeExpired(env.DB, at), at));
    } else {
      const utcMin = new Date(at).getUTCMinutes();
      const runEvery15m = utcMin % 15 < 5;
      const runEvery30m = utcMin % 30 < 5;
      ctx.waitUntil(
        Promise.allSettled([
          recordCronRun(env.DB, 'reminders', () => runReminders(env, at), at),
          recordCronRun(env.DB, 'entry_reminders', () => runEntryRemindersAndScheduled(env, at), at),
          recordCronRun(
            env.DB,
            'disappearing',
            () =>
              pruneExpiredDisappearingCards(env.DB, at, {
                includeTrashed: utcMin < 5,
                includeLegacyAutoDelete: false,
              }),
            at,
          ),
          recordCronRun(env.DB, 'space_feeds', () => pollDueSpaceFeeds(env, at), at).then((pollResult) =>
            runEvery15m || (pollResult?.imported ?? 0) > 0
              ? recordCronRun(env.DB, 'feed_ai', () => runScheduledFeedAi(env, at), at)
              : undefined,
          ),
          ...(runEvery30m ? [recordCronRun(env.DB, 'reports_space', () => fillReportsSpace(env.DB, env, at), at)] : []),
          recordCronRun(env.DB, 'drive_deletions', () => runDriveDeletions(env.DB, driveConfigFor(env), at), at),
        ]).then(() =>
          runEvery30m
            ? recordCronRun(env.DB, 'monitoring_alerts', () => checkMonitoringAlerts(env.DB, env, at), at)
            : undefined,
        ),
      );
    }
  },
};

/** The daily schedule in wrangler.jsonc; the other is the reminders'. */
const DAILY = '17 4 * * *';
