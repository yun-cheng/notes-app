import type { Hono } from 'hono';
import type { AppEnv } from './db';

/**
 * Multi-device Telegram coordinator routes:
 * 1. Priority upload lease (`POST/DELETE /api/telegram/lease`) so desktop/web-desktop owns heavy Telegram
 *    media downloads & Drive uploads while online, with automatic failover to mobile after TTL expiry.
 * 2. Synced linked-chat registry (`GET/PUT/DELETE /api/telegram/links`) so signing into Telegram on another
 *    device auto-adopts linked chats and mirrors unlinks across Web, Mac, iPhone, and Android.
 */

export type TelegramDevicePlatform = 'mac_desktop' | 'web_desktop' | 'mobile_app' | 'web_mobile';

export const TELEGRAM_LEASE_TTL_MS = 60_000;

const PLATFORM_PRIORITY: Record<TelegramDevicePlatform, number> = {
  mac_desktop: 30,
  web_desktop: 20,
  mobile_app: 10,
  web_mobile: 5,
};

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{6,120}$/;
const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

export interface TelegramLeaseResponse {
  isLeader: boolean;
  leaderDeviceId: string;
  leaderPlatform: TelegramDevicePlatform;
  leaderPriority: number;
  expiresAt: number;
  ttlMs: number;
}

export interface SyncedTelegramLink {
  chatId: string;
  peerId: number;
  vaultId: string;
  name: string;
  mode: 'all' | 'scroll';
  since: number;
  deleted: boolean;
  updatedAt: number;
}

function isPlatform(value: unknown): value is TelegramDevicePlatform {
  return typeof value === 'string' && value in PLATFORM_PRIORITY;
}

export function telegramSyncSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  /** Claims, renews, or checks the account's primary Telegram media-upload lease. */
  app.post('/telegram/lease', async (c) => {
    const body = await c.req.json<{ deviceId?: unknown; platform?: unknown }>().catch(() => null);
    const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
    const platform = body?.platform;
    if (!DEVICE_ID_RE.test(deviceId) || !isPlatform(platform)) {
      return c.json({ error: 'Invalid deviceId or platform' }, 400);
    }

    const userId = c.get('user').id;
    const at = now();
    const expiresAt = at + TELEGRAM_LEASE_TTL_MS;
    const priority = PLATFORM_PRIORITY[platform];

    // Atomic claim/renew/preempt: takes the lease if none exists, caller already owns it, previous lease expired,
    // or caller has strictly higher platform priority (e.g. desktop preempting mobile).
    await c.env.DB.prepare(
      `INSERT INTO telegram_upload_leases (user_id, device_id, platform, priority, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         device_id = excluded.device_id,
         platform = excluded.platform,
         priority = excluded.priority,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at
       WHERE telegram_upload_leases.device_id = excluded.device_id
          OR telegram_upload_leases.expires_at <= excluded.updated_at
          OR excluded.priority > telegram_upload_leases.priority`,
    )
      .bind(userId, deviceId, platform, priority, expiresAt, at)
      .run();

    const holder = await c.env.DB.prepare(
      `SELECT device_id, platform, priority, expires_at FROM telegram_upload_leases WHERE user_id = ?`,
    )
      .bind(userId)
      .first<{ device_id: string; platform: string; priority: number; expires_at: number }>();

    if (!holder) {
      return c.json({
        isLeader: true,
        leaderDeviceId: deviceId,
        leaderPlatform: platform,
        leaderPriority: priority,
        expiresAt,
        ttlMs: TELEGRAM_LEASE_TTL_MS,
      } satisfies TelegramLeaseResponse);
    }

    return c.json({
      isLeader: holder.device_id === deviceId,
      leaderDeviceId: holder.device_id,
      leaderPlatform: isPlatform(holder.platform) ? holder.platform : platform,
      leaderPriority: holder.priority,
      expiresAt: holder.expires_at,
      ttlMs: TELEGRAM_LEASE_TTL_MS,
    } satisfies TelegramLeaseResponse);
  });

  /** Releases the lease immediately when the holding device disconnects or closes its tab/app. */
  app.delete('/telegram/lease', async (c) => {
    const queryId = c.req.query('deviceId')?.trim() ?? '';
    let deviceId = queryId;
    if (!deviceId) {
      const body = await c.req.json<{ deviceId?: unknown }>().catch(() => null);
      deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
    }
    if (!DEVICE_ID_RE.test(deviceId)) return c.json({ error: 'Invalid deviceId' }, 400);
    await c.env.DB.prepare(`DELETE FROM telegram_upload_leases WHERE user_id = ? AND device_id = ?`)
      .bind(c.get('user').id, deviceId)
      .run();
    return c.json({ ok: true as const });
  });

  /** Lists all synced Telegram chat links (including tombstones so unlinks propagate across devices). */
  app.get('/telegram/links', async (c) => {
    const rows = await c.env.DB.prepare(
      `SELECT chat_id, peer_id, vault_id, name, mode, since, deleted, updated_at
       FROM telegram_synced_links
       WHERE user_id = ?
       ORDER BY updated_at DESC`,
    )
      .bind(c.get('user').id)
      .all<{
        chat_id: string;
        peer_id: number;
        vault_id: string;
        name: string;
        mode: string;
        since: number;
        deleted: number;
        updated_at: number;
      }>();

    const links: SyncedTelegramLink[] = rows.results.map((r) => ({
      chatId: r.chat_id,
      peerId: r.peer_id,
      vaultId: r.vault_id,
      name: r.name,
      mode: r.mode === 'scroll' ? 'scroll' : 'all',
      since: r.since,
      deleted: r.deleted !== 0,
      updatedAt: r.updated_at,
    }));
    return c.json({ links });
  });

  /** Upserts a linked Telegram chat so other devices auto-adopt it once signed in to Telegram. */
  app.put('/telegram/links/:chatId', async (c) => {
    const chatId = c.req.param('chatId');
    if (!CHAT_ID_RE.test(chatId)) return c.json({ error: 'Invalid chatId' }, 400);
    const body = await c.req
      .json<{ peerId?: unknown; vaultId?: unknown; name?: unknown; mode?: unknown; since?: unknown }>()
      .catch(() => null);
    const peerId =
      typeof body?.peerId === 'number' && Number.isSafeInteger(body.peerId) && body.peerId !== 0 ? body.peerId : null;
    const vaultId = typeof body?.vaultId === 'string' ? body.vaultId.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 120) : '';
    const mode = body?.mode === 'scroll' ? 'scroll' : 'all';
    const since = typeof body?.since === 'number' && Number.isFinite(body.since) && body.since > 0 ? Math.floor(body.since) : now();
    if (peerId === null || !VAULT_ID_RE.test(vaultId) || !name) {
      return c.json({ error: 'Invalid Telegram link payload' }, 400);
    }

    const at = now();
    await c.env.DB.prepare(
      `INSERT INTO telegram_synced_links (user_id, chat_id, peer_id, vault_id, name, mode, since, deleted, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(user_id, chat_id) DO UPDATE SET
         peer_id = excluded.peer_id,
         vault_id = excluded.vault_id,
         name = excluded.name,
         mode = excluded.mode,
         since = excluded.since,
         deleted = 0,
         updated_at = excluded.updated_at`,
    )
      .bind(c.get('user').id, chatId, peerId, vaultId, name, mode, since, at)
      .run();

    return c.json({
      link: { chatId, peerId, vaultId, name, mode, since, deleted: false, updatedAt: at } satisfies SyncedTelegramLink,
    });
  });

  /** Marks a linked Telegram chat as unlinked so other devices stop syncing it too. */
  app.delete('/telegram/links/:chatId', async (c) => {
    const chatId = c.req.param('chatId');
    if (!CHAT_ID_RE.test(chatId)) return c.json({ error: 'Invalid chatId' }, 400);
    const at = now();
    await c.env.DB.prepare(
      `INSERT INTO telegram_synced_links (user_id, chat_id, peer_id, vault_id, name, mode, since, deleted, updated_at)
       VALUES (?, ?, 0, '', '', 'all', ?, 1, ?)
       ON CONFLICT(user_id, chat_id) DO UPDATE SET
         deleted = 1,
         updated_at = excluded.updated_at`,
    )
      .bind(c.get('user').id, chatId, at, at)
      .run();
    return c.json({ ok: true as const });
  });
}
