import type { Hono } from 'hono';
import {
  ALL_FEATURE_SET,
  defaultServerFeatureFlags,
  DEVELOPER_FLAG_MODE_SET,
  resolveFeatures,
  resolveServerAllowed,
  sanitizeUsageGoals,
  sanitizeUserOverrides,
  type DeveloperFlagMode,
  type FeatureKey,
  type ServerFeatureFlags,
  type UserFeatureOverrides,
  type UserFeaturesState,
} from '../src/domain/features';
import type { Account } from '../src/sync/protocol';
import type { AppEnv, Bindings, Database } from './db';
import { pauseFor } from './pausedVersions';
import { isOwner } from './reports';

/**
 * Developer feature flags (`/admin`) and synced per-user feature toggles (`/api/me/features`).
 *
 * Gracefully degrades to defaults if migrations haven't created the tables yet.
 */

export async function loadServerFeatureFlags(db: Database): Promise<ServerFeatureFlags> {
  const flags = defaultServerFeatureFlags();
  try {
    const { results } = await db.prepare(`SELECT key, mode FROM feature_flags`).all<{ key: string; mode: string }>();
    for (const row of results) {
      if (ALL_FEATURE_SET.has(row.key) && DEVELOPER_FLAG_MODE_SET.has(row.mode)) {
        flags[row.key as FeatureKey] = row.mode as DeveloperFlagMode;
      }
    }
  } catch {
    // Fallback to defaults if migration 0059 hasn't been applied yet.
  }
  return flags;
}

export async function loadUserFeatureState(
  db: Database,
  env: Pick<Bindings, 'OWNER_EMAILS'>,
  user: Pick<Account, 'id' | 'email'>,
  /** A paused version may write nowhere, Telegram included, which it asks about here before it does (`stillAllowed`). */
  paused = false,
): Promise<UserFeaturesState> {
  const [serverFlags, row] = await Promise.all([
    loadServerFeatureFlags(db),
    db
      .prepare(`SELECT overrides, goals FROM user_feature_prefs WHERE user_id = ?`)
      .bind(user.id)
      .first<{ overrides: string; goals: string }>()
      .catch(() => null),
  ]);
  let overrides: UserFeatureOverrides = {};
  let goals = sanitizeUsageGoals([]);
  if (row) {
    try {
      overrides = sanitizeUserOverrides(JSON.parse(row.overrides));
    } catch {
      overrides = {};
    }
    try {
      goals = sanitizeUsageGoals(JSON.parse(row.goals));
    } catch {
      goals = [];
    }
  }
  if (paused) serverFlags.telegram_sync = 'off';
  const owner = isOwner(env, user);
  return {
    resolved: resolveFeatures(serverFlags, overrides, owner),
    serverAllowed: resolveServerAllowed(serverFlags, owner),
    serverFlags,
    overrides,
    goals,
  };
}

export async function saveUserFeaturePrefs(
  db: Database,
  env: Pick<Bindings, 'OWNER_EMAILS'>,
  user: Pick<Account, 'id' | 'email'>,
  patch: { overrides?: unknown; goals?: unknown },
  now: number,
): Promise<UserFeaturesState> {
  const current = await loadUserFeatureState(db, env, user);
  const nextOverrides: UserFeatureOverrides =
    patch.overrides !== undefined ? { ...current.overrides, ...sanitizeUserOverrides(patch.overrides) } : current.overrides;
  const nextGoals = patch.goals !== undefined ? sanitizeUsageGoals(patch.goals) : current.goals;

  await db
    .prepare(
      `INSERT INTO user_feature_prefs (user_id, overrides, goals, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         overrides = excluded.overrides,
         goals = excluded.goals,
         updated_at = excluded.updated_at`,
    )
    .bind(user.id, JSON.stringify(nextOverrides), JSON.stringify(nextGoals), now)
    .run();

  const owner = isOwner(env, user);
  return {
    resolved: resolveFeatures(current.serverFlags, nextOverrides, owner),
    serverAllowed: resolveServerAllowed(current.serverFlags, owner),
    serverFlags: current.serverFlags,
    overrides: nextOverrides,
    goals: nextGoals,
  };
}

export async function setServerFeatureFlag(db: Database, key: FeatureKey, mode: DeveloperFlagMode, now: number): Promise<ServerFeatureFlags> {
  await db
    .prepare(
      `INSERT INTO feature_flags (key, mode, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         mode = excluded.mode,
         updated_at = excluded.updated_at`,
    )
    .bind(key, mode, now)
    .run();
  return loadServerFeatureFlags(db);
}

/** Registers authenticated `/me/features` and owner-only `/admin/features` routes. */
export function featureRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/me/features', async (c) => {
    const state = await loadUserFeatureState(c.env.DB, c.env, c.get('user'), !!(await pauseFor(c, now())));
    return c.json<UserFeaturesState>(state);
  });

  app.put('/me/features', async (c) => {
    const body = await c.req.json<{ overrides?: unknown; goals?: unknown }>().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ error: 'Invalid feature preferences' }, 400);
    const state = await saveUserFeaturePrefs(c.env.DB, c.env, c.get('user'), body, now());
    return c.json<UserFeaturesState>(state);
  });

  app.get('/admin/features', async (c) => {
    if (!isOwner(c.env, c.get('user'))) {
      return c.json({ error: 'Only the owner of this app can view developer feature flags' }, 403);
    }
    const flags = await loadServerFeatureFlags(c.env.DB);
    return c.json({ flags });
  });

  app.put('/admin/features/:key', async (c) => {
    if (!isOwner(c.env, c.get('user'))) {
      return c.json({ error: 'Only the owner of this app can change developer feature flags' }, 403);
    }
    const key = c.req.param('key');
    if (!ALL_FEATURE_SET.has(key)) return c.json({ error: 'Unknown feature flag' }, 400);
    const body = await c.req.json<{ mode?: unknown }>().catch(() => null);
    if (!body || typeof body.mode !== 'string' || !DEVELOPER_FLAG_MODE_SET.has(body.mode)) {
      return c.json({ error: 'Invalid mode (expected on, owner, or off)' }, 400);
    }
    const flags = await setServerFeatureFlag(c.env.DB, key as FeatureKey, body.mode as DeveloperFlagMode, now());
    return c.json({ ok: true as const, flags });
  });
}
