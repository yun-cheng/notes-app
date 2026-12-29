import type { Context, Hono, MiddlewareHandler } from 'hono';
import { APP_HEADER, appOf, isPaused, isPausePlatform, PAUSED_HEADER, pauseProblem, type PausedVersions, type PausePlatform } from '../src/domain/appVersions';
import type { AppEnv, Database } from './db';
import { isOwner } from './reports';

/** Holds back what a bad version of an app sends (`src/domain/appVersions.ts`). */

/** How long an answer about what's paused is kept, so each request doesn't read the database for it. */
const KEPT_FOR = 30_000;
const kept = new WeakMap<Database, { at: number; list: PausedVersions[] }>();

export async function listPausedVersions(db: Database): Promise<PausedVersions[]> {
  const { results } = await db
    .prepare(`SELECT platform, from_version, through_version, message, updated_at FROM paused_versions ORDER BY platform`)
    .all<{ platform: PausePlatform; from_version: string | null; through_version: string | null; message: string; updated_at: number }>();
  return results.map((r) => ({ platform: r.platform, from: r.from_version, through: r.through_version, message: r.message, updatedAt: r.updated_at }));
}

/** What's paused for the app a request came from, if anything. */
export async function pauseFor(c: Context<AppEnv>, now: number): Promise<PausedVersions | null> {
  const db = c.env.DB;
  let known = kept.get(db);
  if (!known || now - known.at > KEPT_FOR || now < known.at) {
    try {
      known = { at: now, list: await listPausedVersions(db) };
    } catch {
      // Not to be known (the table isn't there yet, or the database is busy): nobody is locked out for that.
      known = { at: now, list: known?.list ?? [] };
    }
    kept.set(db, known);
  }
  if (!known.list.length) return null;
  const app = appOf(c.req.header(APP_HEADER));
  return known.list.find((p) => p.platform === app.platform && isPaused(p, app.version)) ?? null;
}

/** What a paused app may still send: nothing here changes what's in a space. `/admin` is how it's let go again. */
const STILL_TAKEN = /^\/api\/(admin|auth|me|telemetry|reports|push|presence|calls)(\/|$)/;

/**
 * Refuses a paused app's changes. As "not now" (503), never as wrong (4xx): installed apps keep what the server can't
 * take now and send it again, but drop a changed space's settings the server calls wrong.
 */
export function holdPausedVersions(now: () => number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const pause = await pauseFor(c, now());
    if (!pause) return next();
    const reading = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (reading || STILL_TAKEN.test(c.req.path)) await next();
    else c.res = c.json({ error: 'version_paused', message: pause.message }, 503);
    // A WebSocket's answer can't be written on.
    if (c.res.status !== 101) c.header(PAUSED_HEADER, encodeURIComponent(pause.message) || '1');
  };
}

export function pausedVersionRoutes(app: Hono<AppEnv>, now: () => number) {
  app.use('/admin/paused-versions/*', async (c, next) =>
    isOwner(c.env, c.get('user')) ? next() : c.json({ error: 'Only the owner of this app can pause a version' }, 403),
  );

  app.get('/admin/paused-versions', async (c) => c.json({ paused: await listPausedVersions(c.env.DB) }));

  app.put('/admin/paused-versions/:platform', async (c) => {
    const platform = c.req.param('platform');
    if (!isPausePlatform(platform)) return c.json({ error: 'Unknown app' }, 400);
    const body = await c.req.json<{ from?: unknown; through?: unknown; message?: unknown }>().catch(() => null);
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const [from, through] = [text(body?.from), text(body?.through)];
    // The apps say more after it, so it ends as a sentence.
    const message = (text(body?.message) ?? '').slice(0, 200).replace(/([^.!?…])$/, '$1.');
    const problem = body ? pauseProblem(platform, from, through) : 'Nothing was sent';
    if (problem) return c.json({ error: problem }, 400);
    await c.env.DB.prepare(
      `INSERT INTO paused_versions (platform, from_version, through_version, message, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform) DO UPDATE SET from_version = excluded.from_version, through_version = excluded.through_version,
         message = excluded.message, updated_at = excluded.updated_at`,
    )
      .bind(platform, from, through, message, now())
      .run();
    kept.delete(c.env.DB);
    return c.json({ paused: await listPausedVersions(c.env.DB) });
  });

  app.delete('/admin/paused-versions/:platform', async (c) => {
    await c.env.DB.prepare(`DELETE FROM paused_versions WHERE platform = ?`).bind(c.req.param('platform')).run();
    kept.delete(c.env.DB);
    return c.json({ paused: await listPausedVersions(c.env.DB) });
  });
}
