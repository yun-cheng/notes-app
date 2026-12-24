import type { Hono } from 'hono';
import { writableVault } from './access';
import type { AppEnv } from './db';

const MAX_LINKS_PER_PROVIDER = 200;
import { TELEGRAM_LEASE_TTL_MS, type TelegramDevicePlatform, type TelegramLeaseResponse } from './telegramSync';

/**
 * Generalized multi-device sync coordinator routes for connected integrations (Notion, Telegram, Google Photos,
 * Google Calendar, `.ics` feeds, and automatic Google Drive backups):
 * 1. Priority sync/upload lease (`POST/DELETE /api/integrations/:provider/lease`):
 *    mac_desktop (30) > web_desktop (20) > mobile_app (10) > web_mobile (5), 60s TTL, automatic failover.
 * 2. Synced linked sources (`GET/PUT/DELETE /api/integrations/:provider/links`):
 *    keeps linked pages/databases/channels, lastSyncedAt watermarks, and unlink tombstones synced across devices.
 */

export const INTEGRATION_LEASE_TTL_MS = TELEGRAM_LEASE_TTL_MS;

const ALLOWED_PROVIDERS = new Set(['notion', 'telegram', 'google_photos', 'google_calendar', 'ics', 'drive_backup']);
const PLATFORM_PRIORITY: Record<TelegramDevicePlatform, number> = {
  mac_desktop: 30,
  web_desktop: 20,
  mobile_app: 10,
  web_mobile: 5,
};

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{6,120}$/;
const SOURCE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SOURCE_TYPE_RE = /^[a-z0-9_-]{1,32}$/;
const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

export interface SyncedIntegrationLink {
  provider: string;
  sourceId: string;
  sourceType: string;
  title: string;
  vaultId: string;
  lastSyncedAt: number;
  meta: Record<string, unknown> | null;
  deleted: boolean;
  updatedAt: number;
}

function isPlatform(value: unknown): value is TelegramDevicePlatform {
  return typeof value === 'string' && value in PLATFORM_PRIORITY;
}

function validProvider(raw: string): string | null {
  const p = raw.trim().toLowerCase();
  return ALLOWED_PROVIDERS.has(p) ? p : null;
}

function parseMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function integrationSyncSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  /** Claims, renews, or checks the account's desktop-first sync/upload lease for `provider`. */
  app.post('/integrations/:provider/lease', async (c) => {
    const provider = validProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown integration provider' }, 400);

    const body = await c.req.json<{ deviceId?: unknown; platform?: unknown }>().catch(() => null);
    const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
    const platform = body?.platform;
    if (!DEVICE_ID_RE.test(deviceId) || !isPlatform(platform)) {
      return c.json({ error: 'Invalid deviceId or platform' }, 400);
    }

    const userId = c.get('user').id;
    const at = now();
    const expiresAt = at + INTEGRATION_LEASE_TTL_MS;
    const priority = PLATFORM_PRIORITY[platform];

    await c.env.DB.prepare(
      `INSERT INTO integration_sync_leases (user_id, provider, device_id, platform, priority, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         device_id = excluded.device_id,
         platform = excluded.platform,
         priority = excluded.priority,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at
       WHERE integration_sync_leases.device_id = excluded.device_id
          OR integration_sync_leases.expires_at <= excluded.updated_at
          OR excluded.priority > integration_sync_leases.priority`,
    )
      .bind(userId, provider, deviceId, platform, priority, expiresAt, at)
      .run();

    const holder = await c.env.DB.prepare(
      `SELECT device_id, platform, priority, expires_at FROM integration_sync_leases WHERE user_id = ? AND provider = ?`,
    )
      .bind(userId, provider)
      .first<{ device_id: string; platform: string; priority: number; expires_at: number }>();

    if (!holder) {
      return c.json({
        isLeader: true,
        leaderDeviceId: deviceId,
        leaderPlatform: platform,
        leaderPriority: priority,
        expiresAt,
        ttlMs: INTEGRATION_LEASE_TTL_MS,
      } satisfies TelegramLeaseResponse);
    }

    return c.json({
      isLeader: holder.device_id === deviceId,
      leaderDeviceId: holder.device_id,
      leaderPlatform: isPlatform(holder.platform) ? holder.platform : platform,
      leaderPriority: holder.priority,
      expiresAt: holder.expires_at,
      ttlMs: INTEGRATION_LEASE_TTL_MS,
    } satisfies TelegramLeaseResponse);
  });

  /** Releases the provider sync lease immediately when the holding device closes or disconnects. */
  app.delete('/integrations/:provider/lease', async (c) => {
    const provider = validProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown integration provider' }, 400);
    const queryId = c.req.query('deviceId')?.trim() ?? '';
    let deviceId = queryId;
    if (!deviceId) {
      const body = await c.req.json<{ deviceId?: unknown }>().catch(() => null);
      deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
    }
    if (!DEVICE_ID_RE.test(deviceId)) return c.json({ error: 'Invalid deviceId' }, 400);
    await c.env.DB.prepare(`DELETE FROM integration_sync_leases WHERE user_id = ? AND provider = ? AND device_id = ?`)
      .bind(c.get('user').id, provider, deviceId)
      .run();
    return c.json({ ok: true as const });
  });

  /** Lists all synced links for `provider` (including unlink tombstones). */
  app.get('/integrations/:provider/links', async (c) => {
    const provider = validProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown integration provider' }, 400);

    const rows = await c.env.DB.prepare(
      `SELECT source_id, source_type, title, vault_id, last_synced_at, meta, deleted, updated_at
       FROM integration_synced_links
       WHERE user_id = ? AND provider = ?
       ORDER BY deleted ASC, updated_at DESC
       LIMIT ?`,
    )
      .bind(c.get('user').id, provider, MAX_LINKS_PER_PROVIDER * 2)
      .all<{
        source_id: string;
        source_type: string;
        title: string;
        vault_id: string;
        last_synced_at: number;
        meta: string | null;
        deleted: number;
        updated_at: number;
      }>();

    const links: SyncedIntegrationLink[] = rows.results.map((r) => ({
      provider,
      sourceId: r.source_id,
      sourceType: r.source_type,
      title: r.title,
      vaultId: r.vault_id,
      lastSyncedAt: r.last_synced_at,
      meta: parseMeta(r.meta),
      deleted: r.deleted !== 0,
      updatedAt: r.updated_at,
    }));
    return c.json({ links });
  });

  /** Upserts a linked source for `provider`, keeping the highest `lastSyncedAt` watermark across devices. */
  app.put('/integrations/:provider/links/:sourceId', async (c) => {
    const provider = validProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown integration provider' }, 400);
    const sourceId = c.req.param('sourceId');
    if (!SOURCE_ID_RE.test(sourceId)) return c.json({ error: 'Invalid sourceId' }, 400);

    const body = await c.req
      .json<{ sourceType?: unknown; title?: unknown; vaultId?: unknown; lastSyncedAt?: unknown; meta?: unknown; ifActiveOnly?: unknown }>()
      .catch(() => null);
    const sourceType = typeof body?.sourceType === 'string' ? body.sourceType.trim().toLowerCase() : '';
    const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 160) : '';
    const vaultId = typeof body?.vaultId === 'string' ? body.vaultId.trim() : '';
    const ifActiveOnly = body?.ifActiveOnly === true;
    const lastSyncedAt =
      typeof body?.lastSyncedAt === 'number' && Number.isFinite(body.lastSyncedAt) && body.lastSyncedAt >= 0
        ? Math.floor(body.lastSyncedAt)
        : 0;
    const metaObj =
      body?.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? (body.meta as Record<string, unknown>) : null;
    const metaJson = metaObj ? JSON.stringify(metaObj) : null;
    if (metaJson && new TextEncoder().encode(metaJson).byteLength > 2000) {
      return c.json({ error: 'Integration link metadata exceeds 2000 bytes' }, 400);
    }
    if (!SOURCE_TYPE_RE.test(sourceType) || !title || !VAULT_ID_RE.test(vaultId)) {
      return c.json({ error: 'Invalid integration link payload' }, 400);
    }
    const userId = c.get('user').id;
    if (!(await writableVault(c.env.DB, vaultId, userId))) {
      return c.json({ error: 'Space not found' }, 404);
    }

    const existing = await c.env.DB.prepare(
      `SELECT deleted FROM integration_synced_links WHERE user_id = ? AND provider = ? AND source_id = ?`,
    )
      .bind(userId, provider, sourceId)
      .first<{ deleted: number }>();
    if (ifActiveOnly && !existing) {
      return c.json({ error: 'Integration link not found' }, 404);
    }
    if (!ifActiveOnly && (!existing || existing.deleted !== 0)) {
      const countRow = await c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM integration_synced_links WHERE user_id = ? AND provider = ? AND deleted = 0`,
      )
        .bind(userId, provider)
        .first<{ n: number }>();
      if ((countRow?.n ?? 0) >= MAX_LINKS_PER_PROVIDER) {
        return c.json({ error: `Too many synced links (max ${MAX_LINKS_PER_PROVIDER})` }, 409);
      }
    }

    const at = now();
    if (ifActiveOnly) {
      // Background watermark updates must never resurrect a link another device has unlinked (`deleted = 1`).
      await c.env.DB.prepare(
        `UPDATE integration_synced_links SET
           source_type = ?,
           title = ?,
           vault_id = ?,
           last_synced_at = CASE
             WHEN vault_id != ? THEN ?
             ELSE MAX(last_synced_at, ?)
           END,
           meta = COALESCE(?, meta),
           updated_at = ?
         WHERE user_id = ? AND provider = ? AND source_id = ? AND deleted = 0`,
      )
        .bind(sourceType, title, vaultId, vaultId, lastSyncedAt, lastSyncedAt, metaJson, at, userId, provider, sourceId)
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO integration_synced_links (user_id, provider, source_id, source_type, title, vault_id, last_synced_at, meta, deleted, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(user_id, provider, source_id) DO UPDATE SET
           source_type = excluded.source_type,
           title = excluded.title,
           vault_id = excluded.vault_id,
           last_synced_at = CASE
             WHEN integration_synced_links.deleted = 1 OR integration_synced_links.vault_id != excluded.vault_id
               THEN excluded.last_synced_at
             ELSE MAX(integration_synced_links.last_synced_at, excluded.last_synced_at)
           END,
           meta = COALESCE(excluded.meta, integration_synced_links.meta),
           deleted = 0,
           updated_at = excluded.updated_at`,
      )
        .bind(userId, provider, sourceId, sourceType, title, vaultId, lastSyncedAt, metaJson, at)
        .run();
    }

    const saved = await c.env.DB.prepare(
      `SELECT source_id, source_type, title, vault_id, last_synced_at, meta, deleted, updated_at
       FROM integration_synced_links
       WHERE user_id = ? AND provider = ? AND source_id = ?`,
    )
      .bind(userId, provider, sourceId)
      .first<{
        source_id: string;
        source_type: string;
        title: string;
        vault_id: string;
        last_synced_at: number;
        meta: string | null;
        deleted: number;
        updated_at: number;
      }>();
    if (!saved) return c.json({ error: 'Integration link not found' }, 404);

    return c.json({
      link: {
        provider,
        sourceId: saved.source_id,
        sourceType: saved.source_type,
        title: saved.title,
        vaultId: saved.vault_id,
        lastSyncedAt: saved.last_synced_at,
        meta: parseMeta(saved.meta),
        deleted: saved.deleted !== 0,
        updatedAt: saved.updated_at,
      } satisfies SyncedIntegrationLink,
    });
  });

  /** Marks an existing linked source as unlinked (`deleted = 1`) so other devices stop syncing it too. */
  app.delete('/integrations/:provider/links/:sourceId', async (c) => {
    const provider = validProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown integration provider' }, 400);
    const sourceId = c.req.param('sourceId');
    if (!SOURCE_ID_RE.test(sourceId)) return c.json({ error: 'Invalid sourceId' }, 400);

    const at = now();
    const userId = c.get('user').id;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE integration_synced_links SET deleted = 1, updated_at = ?
         WHERE user_id = ? AND provider = ? AND source_id = ?`,
      ).bind(at, userId, provider, sourceId),
      // Keep at most MAX_LINKS_PER_PROVIDER recent tombstones per (user, provider) so unlinks stay bounded.
      c.env.DB.prepare(
        `DELETE FROM integration_synced_links
         WHERE user_id = ? AND provider = ? AND deleted = 1
           AND source_id NOT IN (
             SELECT source_id FROM integration_synced_links
             WHERE user_id = ? AND provider = ? AND deleted = 1
             ORDER BY updated_at DESC LIMIT ?
           )`,
      ).bind(userId, provider, userId, provider, MAX_LINKS_PER_PROVIDER),
    ]);
    return c.json({ ok: true as const });
  });
}
