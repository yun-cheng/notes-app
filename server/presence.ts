import type { Hono } from 'hono';
import type { VaultRole } from '../src/domain/chatSettings';
import type { ChatPrivacy, SpaceMemberPresence, SpacePresenceResponse } from '../src/sync/protocol';
import { CAN_WRITE_ACCESS } from './access';
import type { AppEnv, Database } from './db';
import { dailyUserHash } from './telemetry';
import { utcDay } from './translate';

/** A user whose last activity was within this window counts as Online (2x headroom over 90s client poll). */
export const ONLINE_WINDOW_MS = 180_000;
/** Minimum gap between `last_seen_at` D1 writes per user to keep write volume low. */
export const PRESENCE_WRITE_GAP_MS = 30_000;
/** How long a typing indicator remains active without renewal (exceeds 5s client poll and 6.5s idle timeout). */
export const TYPING_TTL_MS = 10_000;
/** Max custom avatar data URL size (64 KB). */
export const MAX_AVATAR_BYTES = 65_536;

const DATA_IMAGE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

/** Validates a custom avatar: null to reset, a short emoji/icon string (<=16 chars), or a small resized image data URL. */
export function parseAvatar(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:')) {
    if (trimmed.length > MAX_AVATAR_BYTES || !DATA_IMAGE.test(trimmed)) return undefined;
    return trimmed;
  }
  if (trimmed.length > 16 || /[\r\n<>]/.test(trimmed)) return undefined;
  return trimmed;
}

const lastSeenTouchByDb = new WeakMap<Database, Map<string, { at: number; day: string }>>();

/** Updates `users.last_seen_at` at most once per `PRESENCE_WRITE_GAP_MS` and records an unlinkable daily active bucket. */
export async function touchLastSeen(db: Database, userId: string, at: number): Promise<void> {
  const day = utcDay(at);
  let perUser = lastSeenTouchByDb.get(db);
  if (!perUser) {
    perUser = new Map();
    lastSeenTouchByDb.set(db, perUser);
  }
  const prev = perUser.get(userId);
  if (prev && prev.day === day && at >= prev.at && at - prev.at < PRESENCE_WRITE_GAP_MS) {
    return;
  }
  if (perUser.size > 1000) perUser.clear();
  const hash = prev?.day === day ? null : await dailyUserHash(day, userId).catch(() => null);
  const update = db
    .prepare(`UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`)
    .bind(at, userId, at - PRESENCE_WRITE_GAP_MS);
  const work = hash
    ? db.batch([update, db.prepare(`INSERT OR IGNORE INTO active_users_daily (day, user_hash) VALUES (?, ?)`).bind(day, hash)])
    : update.run();
  try {
    await work;
    perUser.set(userId, { at, day });
  } catch {
    // Presence tracking is best-effort.
  }
}

async function readPrivacy(db: Database, userId: string): Promise<ChatPrivacy> {
  const row = await db
    .prepare(`SELECT share_online, share_read, avatar, picture FROM users WHERE id = ?`)
    .bind(userId)
    .first<{ share_online: number; share_read: number; avatar: string | null; picture: string | null }>();
  return {
    shareOnline: (row?.share_online ?? 1) !== 0,
    shareRead: (row?.share_read ?? 1) !== 0,
    avatar: row?.avatar ?? null,
    googlePicture: row?.picture ?? null,
  };
}

async function activeRoleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT role FROM vault_access WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

/** Online/last-seen presence, reciprocal chat privacy settings, custom avatars, read receipts, and typing indicators. */
export function presenceRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/account/privacy', async (c) => {
    return c.json<ChatPrivacy>(await readPrivacy(c.env.DB, c.get('user').id));
  });

  app.put('/account/privacy', async (c) => {
    const userId = c.get('user').id;
    const body = await c.req.json<{ shareOnline?: unknown; shareRead?: unknown }>().catch(() => null);
    if (!body || (body.shareOnline === undefined && body.shareRead === undefined)) {
      return c.json({ error: 'Provide shareOnline or shareRead' }, 400);
    }
    if (body.shareOnline !== undefined && typeof body.shareOnline !== 'boolean') {
      return c.json({ error: 'Invalid shareOnline' }, 400);
    }
    if (body.shareRead !== undefined && typeof body.shareRead !== 'boolean') {
      return c.json({ error: 'Invalid shareRead' }, 400);
    }
    const sets: string[] = [];
    const args: unknown[] = [];
    if (body.shareOnline !== undefined) {
      sets.push('share_online = ?');
      args.push(body.shareOnline ? 1 : 0);
    }
    if (body.shareRead !== undefined) {
      sets.push('share_read = ?');
      args.push(body.shareRead ? 1 : 0);
    }
    await c.env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...args, userId).run();
    return c.json<ChatPrivacy>(await readPrivacy(c.env.DB, userId));
  });

  app.put('/account/avatar', async (c) => {
    const userId = c.get('user').id;
    const body = await c.req.json<{ avatar?: unknown }>().catch(() => null);
    const parsed = parseAvatar(body?.avatar);
    if (parsed === undefined) {
      return c.json({ error: 'Choose an emoji or an image under 64 KB' }, 400);
    }
    await c.env.DB.prepare(`UPDATE users SET avatar = ? WHERE id = ?`).bind(parsed, userId).run();
    return c.json<ChatPrivacy>(await readPrivacy(c.env.DB, userId));
  });

  app.post('/presence/ping', async (c) => {
    await touchLastSeen(c.env.DB, c.get('user').id, now());
    return c.json({ ok: true as const });
  });

  /** Shared spaces where at least one other member is currently online (reciprocal: empty when viewer hides online status). */
  app.get('/presence/online', async (c) => {
    const userId = c.get('user').id;
    const at = now();
    await touchLastSeen(c.env.DB, userId, at);
    const privacy = await readPrivacy(c.env.DB, userId);
    if (!privacy.shareOnline) {
      return c.json({ onlineVaultIds: [], shareOnline: false });
    }
    const cutoff = at - ONLINE_WINDOW_MS;
    const { results } = await c.env.DB.prepare(
      `SELECT DISTINCT o.vault_id
       FROM vault_access me
       JOIN vault_access o ON o.vault_id = me.vault_id AND o.user_id != me.user_id
       JOIN vault_members om ON om.vault_id = o.vault_id AND om.user_id = o.user_id AND om.alias IS NULL
       JOIN users u ON u.id = o.user_id
       WHERE me.user_id = ? AND u.share_online = 1 AND u.last_seen_at >= ?`,
    )
      .bind(userId, cutoff)
      .all<{ vault_id: string }>();
    return c.json({
      onlineVaultIds: results.map((r) => r.vault_id),
      shareOnline: true,
    });
  });

  /** Live presence, typing indicators, and read receipts for an open shared space. */
  app.get('/vaults/:id/presence', async (c) => {
    const vaultId = c.req.param('id');
    const userId = c.get('user').id;
    const at = now();
    if (!(await activeRoleIn(c.env.DB, vaultId, userId))) return c.json({ error: 'Space not found' }, 404);
    await touchLastSeen(c.env.DB, userId, at);

    const [viewerPrivacy, memberRows, typingRows] = await Promise.all([
      readPrivacy(c.env.DB, userId),
      c.env.DB.prepare(
        `SELECT m.user_id, m.alias, m.alias_id, m.read_at, u.name,
                COALESCE(u.avatar, u.picture) AS picture,
                u.last_seen_at, u.share_online, u.share_read
         FROM vault_access a
         JOIN vault_members m ON m.vault_id = a.vault_id AND m.user_id = a.user_id
         JOIN users u ON u.id = m.user_id
         WHERE a.vault_id = ?
         ORDER BY m.role = 'owner' DESC, m.is_admin DESC, COALESCE(m.alias, u.name)`,
      )
        .bind(vaultId)
        .all<{
          user_id: string;
          alias: string | null;
          alias_id: string | null;
          read_at: number;
          name: string;
          picture: string | null;
          last_seen_at: number | null;
          share_online: number;
          share_read: number;
        }>(),
      c.env.DB.prepare(
        `SELECT t.user_id, COALESCE(m.alias_id, t.user_id) AS id, COALESCE(m.alias, u.name) AS name
         FROM vault_typing t
         JOIN vault_members m ON m.vault_id = t.vault_id AND m.user_id = t.user_id
         JOIN users u ON u.id = t.user_id
         WHERE t.vault_id = ? AND t.until_at > ? AND t.user_id != ?`,
      )
        .bind(vaultId, at, userId)
        .all<{ user_id: string; id: string; name: string }>(),
    ]);

    const cutoff = at - ONLINE_WINDOW_MS;
    const members: SpaceMemberPresence[] = memberRows.results.map((r) => {
      const anonymous = !!r.alias;
      const isYou = r.user_id === userId;
      // Suppress global online/lastSeenAt for anonymous members so exact millisecond timestamps cannot correlate an alias with a real account in another space.
      const canSeeOnline = isYou || (!anonymous && viewerPrivacy.shareOnline && r.share_online !== 0);
      const canSeeRead = isYou || (viewerPrivacy.shareRead && r.share_read !== 0);
      return {
        id: anonymous && r.alias_id ? r.alias_id : r.user_id,
        name: anonymous ? r.alias! : r.name,
        picture: anonymous ? null : r.picture,
        ...(anonymous ? { anonymous: true } : {}),
        ...(isYou ? { isYou: true } : {}),
        online: canSeeOnline ? r.last_seen_at !== null && r.last_seen_at >= cutoff : null,
        lastSeenAt: canSeeOnline ? r.last_seen_at : null,
        readAt: canSeeRead ? (r.read_at > 0 ? r.read_at : null) : null,
      };
    });

    return c.json<SpacePresenceResponse>({
      shareOnline: viewerPrivacy.shareOnline,
      shareRead: viewerPrivacy.shareRead,
      members,
      typing: typingRows.results.map(({ id, name }) => ({ id, name })),
    });
  });

  /** Records the newest message timestamp this member has read in a space (monotonic). */
  app.post('/vaults/:id/read', async (c) => {
    const vaultId = c.req.param('id');
    const userId = c.get('user').id;
    if (!(await activeRoleIn(c.env.DB, vaultId, userId))) return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ at?: unknown }>().catch(() => null);
    const readAt = typeof body?.at === 'number' && Number.isFinite(body.at) && body.at > 0 ? Math.floor(body.at) : now();
    await c.env.DB.prepare(
      `UPDATE vault_members SET read_at = ? WHERE vault_id = ? AND user_id = ? AND read_at < ?`,
    )
      .bind(readAt, vaultId, userId, readAt)
      .run();
    return c.json({ ok: true as const });
  });

  /** Sets or clears this member's ephemeral typing indicator in a shared space. */
  app.post('/vaults/:id/typing', async (c) => {
    const vaultId = c.req.param('id');
    const userId = c.get('user').id;
    const canPost = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM vault_access m WHERE m.vault_id = ? AND m.user_id = ? AND ${CAN_WRITE_ACCESS('m')}`,
    )
      .bind(vaultId, userId)
      .first();
    if (!canPost) return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ typing?: unknown }>().catch(() => null);
    const typing = body?.typing !== false;
    const at = now();
    if (typing) {
      await touchLastSeen(c.env.DB, userId, at);
      await c.env.DB.prepare(
        `INSERT INTO vault_typing (vault_id, user_id, until_at) VALUES (?, ?, ?)
         ON CONFLICT(vault_id, user_id) DO UPDATE SET until_at = excluded.until_at`,
      )
        .bind(vaultId, userId, at + TYPING_TTL_MS)
        .run();
    } else {
      await c.env.DB.prepare(`DELETE FROM vault_typing WHERE vault_id = ? AND user_id = ?`)
        .bind(vaultId, userId)
        .run();
    }
    return c.json({ ok: true as const });
  });
}
