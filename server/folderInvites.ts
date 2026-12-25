import type { Hono } from 'hono';
import type { ChatFolder } from '../src/domain/chatFolders';
import { DAY } from '../src/domain/dates';
import type { FolderInviteLink, FolderInvitePreview, JoinFolderResult } from '../src/sync/protocol';
import { randomToken } from './auth';
import type { AppEnv, Database } from './db';
import { wakeUsers } from './live';
import { logSettings, peopleChange } from './settingsLog';
import { getChatFolders, setChatFolders } from './vaults';

const MAX_ACTIVE_LINKS = 20;
const MAX_BUNDLE_SPACES = 30;
const MAX_FOLDER_NAME = 40;
const MAX_EXPIRES_DAYS = 365;
const MAX_USES_CAP = 1000;
const MAX_USER_FOLDERS = 20;

interface FolderLinkRow {
  token: string;
  creator_id: string;
  name: string;
  vault_ids: string;
  role: 'editor' | 'viewer';
  created_at: number;
  expires_at: number | null;
  max_uses: number | null;
  uses: number;
  revoked_at: number | null;
  creator_name: string | null;
}

function parseVaultIdList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 80);
  } catch {
    return [];
  }
}

async function fetchFolderLink(db: Database, token: string): Promise<FolderLinkRow | null> {
  return (
    (await db
      .prepare(
        `SELECT l.token, l.creator_id, l.name, l.vault_ids, l.role, l.created_at, l.expires_at, l.max_uses, l.uses, l.revoked_at,
                u.name AS creator_name
         FROM folder_invite_links l
         LEFT JOIN users u ON u.id = l.creator_id
         WHERE l.token = ?`,
      )
      .bind(token)
      .first<FolderLinkRow>()) ?? null
  );
}

function linkError(row: FolderLinkRow | null, at: number): { status: 404 | 410; message: string } | null {
  if (!row) return { status: 404, message: 'Folder invite link not found' };
  if (row.revoked_at !== null) return { status: 410, message: 'This folder invite link has been revoked' };
  if (row.expires_at !== null && row.expires_at <= at) return { status: 410, message: 'This folder invite link has expired' };
  if (row.max_uses !== null && row.uses >= row.max_uses) return { status: 410, message: 'This folder invite link has reached its limit' };
  return null;
}

async function eligibleSpacesInBundle(
  db: Database,
  creatorId: string,
  vaultIds: readonly string[],
): Promise<{ id: string; name: string; membersCount: number; creatorAlias: string | null }[]> {
  if (!vaultIds.length) return [];
  const { results } = await db
    .prepare(
      `SELECT v.id, v.name,
              (SELECT COUNT(*) FROM vault_members x WHERE x.vault_id = v.id) AS members_count,
              mc.alias AS creator_alias
       FROM vaults v
       JOIN vault_access a ON a.vault_id = v.id AND a.user_id = ?
       LEFT JOIN vault_members mc ON mc.vault_id = v.id AND mc.user_id = ?
       WHERE v.id IN (SELECT value FROM json_each(?))
         AND a.role IN ('owner', 'admin')
         AND v.lock = 'none'
         AND v.encryption IS NULL
         AND v.hidden = 0
         AND v.members_need_pin = 0
         AND v.id NOT LIKE 'vault-%'
         AND v.id NOT LIKE 'diary-%'
         AND v.id NOT LIKE 'notes-%'
         AND v.id NOT LIKE 'reports-%'`,
    )
    .bind(creatorId, creatorId, JSON.stringify(vaultIds))
    .all<{ id: string; name: string; members_count: number; creator_alias: string | null }>();
  const byId = new Map(results.map((r) => [r.id, { id: r.id, name: r.name, membersCount: r.members_count, creatorAlias: r.creator_alias }]));
  return vaultIds.flatMap((id) => {
    const hit = byId.get(id);
    return hit ? [hit] : [];
  });
}

async function listCreatorLinks(db: Database, creatorId: string, at: number): Promise<FolderInviteLink[]> {
  const { results } = await db
    .prepare(
      `SELECT token, name, vault_ids, role, created_at, expires_at, max_uses, uses
       FROM folder_invite_links
       WHERE creator_id = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
         AND (max_uses IS NULL OR uses < max_uses)
       ORDER BY created_at DESC`,
    )
    .bind(creatorId, at)
    .all<{
      token: string;
      name: string;
      vault_ids: string;
      role: 'editor' | 'viewer';
      created_at: number;
      expires_at: number | null;
      max_uses: number | null;
      uses: number;
    }>();
  return results.map((r) => ({
    token: r.token,
    name: r.name,
    vaultIds: parseVaultIdList(r.vault_ids),
    role: r.role,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    maxUses: r.max_uses,
    uses: r.uses,
  }));
}

/** Public preview for `/join-folder/:token` so recipients see which Spaces are bundled before signing in. */
export function folderInvitePublicRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/join-folder/:token', async (c) => {
    const token = c.req.param('token');
    const row = await fetchFolderLink(c.env.DB, token);
    const err = linkError(row, now());
    if (err) return c.json({ error: err.message }, err.status);
    const r = row!;
    const spaces = await eligibleSpacesInBundle(c.env.DB, r.creator_id, parseVaultIdList(r.vault_ids));
    if (!spaces.length) return c.json({ error: 'No joinable spaces remain in this folder link' }, 410);
    // Never leak real Google name if the bundle creator is anonymous in any eligible space.
    const aliases = spaces.map((s) => s.creatorAlias).filter((a): a is string => !!a);
    let inviterName = r.creator_name || 'Someone';
    if (aliases.length > 0) {
      const uniqueAliases = new Set(aliases);
      inviterName = aliases.length === spaces.length && uniqueAliases.size === 1 ? aliases[0] : 'Someone';
    }
    return c.json<FolderInvitePreview>({
      name: r.name,
      inviterName,
      role: r.role,
      spaces: spaces.map(({ id, name, membersCount }) => ({ id, name, membersCount })),
      expiresAt: r.expires_at,
      remainingUses: r.max_uses !== null ? Math.max(0, r.max_uses - r.uses) : null,
    });
  });
}

/** Authenticated endpoints for creating/revoking shareable folder invite bundles and joining them in one click. */
export function folderInviteSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/folder-invites', async (c) => {
    return c.json({ links: await listCreatorLinks(c.env.DB, c.get('user').id, now()) });
  });

  app.post('/folder-invites', async (c) => {
    const me = c.get('user');
    const at = now();
    const body = await c.req
      .json<{ name?: unknown; vaultIds?: unknown; role?: unknown; expiresInDays?: unknown; maxUses?: unknown }>()
      .catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > MAX_FOLDER_NAME) {
      return c.json({ error: `Folder name must be 1–${MAX_FOLDER_NAME} characters` }, 400);
    }
    const role = body?.role === 'viewer' ? 'viewer' : body?.role === 'editor' ? 'editor' : null;
    if (!role) return c.json({ error: 'Pick whether people joining can edit or view' }, 400);

    if (!Array.isArray(body?.vaultIds) || !body.vaultIds.length || body.vaultIds.length > MAX_BUNDLE_SPACES) {
      return c.json({ error: `Pick between 1 and ${MAX_BUNDLE_SPACES} spaces to share` }, 400);
    }
    const vaultIds: string[] = [];
    for (const v of body.vaultIds) {
      if (
        typeof v !== 'string' ||
        !v ||
        v.length > 80 ||
        v.startsWith('vault-') ||
        v.startsWith('diary-') ||
        v.startsWith('notes-') ||
        v.startsWith('reports-')
      ) {
        return c.json({ error: 'Built-in spaces cannot be bundled in a folder invite link' }, 400);
      }
      if (!vaultIds.includes(v)) vaultIds.push(v);
    }

    let expiresAt: number | null = null;
    if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      if (typeof body.expiresInDays !== 'number' || !Number.isInteger(body.expiresInDays) || body.expiresInDays < 1 || body.expiresInDays > MAX_EXPIRES_DAYS) {
        return c.json({ error: `Expiration must be between 1 and ${MAX_EXPIRES_DAYS} days` }, 400);
      }
      expiresAt = at + body.expiresInDays * DAY;
    }

    let maxUses: number | null = null;
    if (body.maxUses !== undefined && body.maxUses !== null) {
      if (typeof body.maxUses !== 'number' || !Number.isInteger(body.maxUses) || body.maxUses < 1 || body.maxUses > MAX_USES_CAP) {
        return c.json({ error: `Usage limit must be between 1 and ${MAX_USES_CAP}` }, 400);
      }
      maxUses = body.maxUses;
    }

    const active = await listCreatorLinks(c.env.DB, me.id, at);
    if (active.length >= MAX_ACTIVE_LINKS) {
      return c.json({ error: `You can have at most ${MAX_ACTIVE_LINKS} active folder invite links` }, 400);
    }

    const eligible = await eligibleSpacesInBundle(c.env.DB, me.id, vaultIds);
    if (eligible.length !== vaultIds.length) {
      return c.json({ error: 'Only unencrypted, non-hidden spaces you own or admin can be bundled in a folder link' }, 400);
    }

    const token = randomToken();
    await c.env.DB.prepare(
      `INSERT INTO folder_invite_links (token, creator_id, name, vault_ids, role, created_at, expires_at, max_uses)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(token, me.id, name, JSON.stringify(vaultIds), role, at, expiresAt, maxUses)
      .run();

    const links = await listCreatorLinks(c.env.DB, me.id, at);
    const created = links.find((l) => l.token === token)!;
    return c.json({ link: created, links }, 201);
  });

  app.delete('/folder-invites/:token', async (c) => {
    const me = c.get('user');
    const token = c.req.param('token');
    const at = now();
    await c.env.DB.prepare(
      `UPDATE folder_invite_links SET revoked_at = ? WHERE creator_id = ? AND token = ? AND revoked_at IS NULL`,
    )
      .bind(at, me.id, token)
      .run();
    return c.json({ links: await listCreatorLinks(c.env.DB, me.id, at) });
  });

  app.post('/join-folder/:token', async (c) => {
    const token = c.req.param('token');
    const me = c.get('user');
    const at = now();
    const row = await fetchFolderLink(c.env.DB, token);
    const err = linkError(row, at);
    if (err) return c.json({ error: err.message }, err.status);
    const r = row!;

    const requestedIds = parseVaultIdList(r.vault_ids);
    const eligible = await eligibleSpacesInBundle(c.env.DB, r.creator_id, requestedIds);
    if (!eligible.length) return c.json({ error: 'No joinable spaces remain in this folder link' }, 410);
    const eligibleIds = eligible.map((s) => s.id);

    const { results: existingRows } = await c.env.DB.prepare(
      `SELECT vault_id FROM vault_members WHERE user_id = ? AND vault_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(me.id, JSON.stringify(eligibleIds))
      .all<{ vault_id: string }>();
    const alreadySet = new Set(existingRows.map((x) => x.vault_id));
    const toJoin = eligibleIds.filter((id) => !alreadySet.has(id));
    const alreadyMemberVaultIds = eligibleIds.filter((id) => alreadySet.has(id));

    let joinedVaultIds: string[] = [];
    const actualMemberSet = new Set<string>(alreadyMemberVaultIds);
    if (toJoin.length > 0) {
      // Atomically claim a use only if the caller isn't already a member of all toJoin spaces (prevents concurrent double-click burning max_uses).
      const claimed = await c.env.DB.prepare(
        `UPDATE folder_invite_links SET uses = uses + 1
         WHERE token = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND (max_uses IS NULL OR uses < max_uses)
           AND EXISTS (
             SELECT 1 FROM json_each(?) j
             WHERE NOT EXISTS (SELECT 1 FROM vault_members m WHERE m.vault_id = j.value AND m.user_id = ?)
           )
         RETURNING token`,
      )
        .bind(token, at, JSON.stringify(toJoin), me.id)
        .first<{ token: string }>();
      if (!claimed) {
        const recheck = await c.env.DB.prepare(
          `SELECT vault_id FROM vault_members WHERE user_id = ? AND vault_id IN (SELECT value FROM json_each(?))`,
        )
          .bind(me.id, JSON.stringify(eligibleIds))
          .all<{ vault_id: string }>();
        if (recheck.results.length < eligibleIds.length) {
          return c.json({ error: 'This folder invite link is no longer active' }, 410);
        }
        for (const row of recheck.results) actualMemberSet.add(row.vault_id);
      } else {
        // Atomically re-check space eligibility at insert time to prevent TOCTOU admission into locked/encrypted/hidden/demoted spaces.
        const outcomes = await c.env.DB.batch<{ vault_id: string }>(
          toJoin.map((vid) =>
            c.env.DB.prepare(
              `INSERT INTO vault_members (vault_id, user_id, role)
               SELECT ?, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM vaults v
                 JOIN vault_access a ON a.vault_id = v.id AND a.user_id = ?
                 WHERE v.id = ? AND a.role IN ('owner', 'admin')
                   AND v.lock = 'none' AND v.encryption IS NULL AND v.hidden = 0 AND v.members_need_pin = 0
               )
               ON CONFLICT(vault_id, user_id) DO NOTHING
               RETURNING vault_id`,
            ).bind(vid, me.id, r.role, r.creator_id, vid),
          ),
        );
        joinedVaultIds = outcomes.flatMap((o) => o.results.map((x) => x.vault_id));
        for (const vid of joinedVaultIds) actualMemberSet.add(vid);
        if (joinedVaultIds.length === 0) {
          // Refund the claimed use when a concurrent join or vault change prevented any new membership.
          await c.env.DB.prepare(`UPDATE folder_invite_links SET uses = MAX(0, uses - 1) WHERE token = ?`).bind(token).run().catch(() => undefined);
          const recheck = await c.env.DB.prepare(
            `SELECT vault_id FROM vault_members WHERE user_id = ? AND vault_id IN (SELECT value FROM json_each(?))`,
          )
            .bind(me.id, JSON.stringify(toJoin))
            .all<{ vault_id: string }>();
          for (const row of recheck.results) actualMemberSet.add(row.vault_id);
          if (actualMemberSet.size === 0) {
            return c.json({ error: 'This folder invite link is no longer active' }, 410);
          }
        } else {
          await c.env.DB.prepare(
            `DELETE FROM vault_invites WHERE lower(email) = ? AND vault_id IN (SELECT value FROM json_each(?))`,
          )
            .bind(me.email.toLowerCase(), JSON.stringify(joinedVaultIds))
            .run();
          await logSettings(
            c.env.DB,
            { id: me.id },
            at,
            joinedVaultIds.map((vid) => peopleChange(vid, me.id, me.email.toLowerCase(), null, r.role)),
          );
        }
      }
    }

    const actualVaultIds = eligibleIds.filter((id) => actualMemberSet.has(id));
    const joinedSet = new Set(joinedVaultIds);
    const finalAlreadyMemberVaultIds = actualVaultIds.filter((id) => !joinedSet.has(id));
    const finalSkippedVaultIds = requestedIds.filter((id) => !actualMemberSet.has(id));

    // Add or merge the folder tab into the user's `chat_folders` so the Spaces appear grouped immediately.
    const existingFolders = await getChatFolders(c.env.DB, me.id);
    const matchIdx = existingFolders.findIndex((f) => f.name.toLowerCase() === r.name.toLowerCase());
    let resultFolder: ChatFolder;
    let nextFolders = existingFolders;
    if (matchIdx >= 0) {
      const prev = existingFolders[matchIdx];
      const mergedIds = [...new Set([...prev.vaultIds, ...actualVaultIds])].slice(0, 200);
      resultFolder = { ...prev, vaultIds: mergedIds };
      nextFolders = existingFolders.map((f, i) => (i === matchIdx ? resultFolder : f));
      await setChatFolders(c.env.DB, me.id, nextFolders, { id: me.id }, at);
    } else if (existingFolders.length < MAX_USER_FOLDERS) {
      resultFolder = { id: `fld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`, name: r.name, vaultIds: actualVaultIds };
      nextFolders = [...existingFolders, resultFolder];
      await setChatFolders(c.env.DB, me.id, nextFolders, { id: me.id }, at);
    } else {
      resultFolder = { id: 'all', name: r.name, vaultIds: actualVaultIds };
    }

    if (joinedVaultIds.length > 0) {
      await c.env.DB.prepare(`UPDATE feed_taste_profiles SET last_auto_digest_seq = 0 WHERE user_id = ?`).bind(me.id).run().catch(() => undefined);
      const { results: memberRows } = await c.env.DB.prepare(
        `SELECT DISTINCT user_id FROM vault_members WHERE vault_id IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify(joinedVaultIds))
        .all<{ user_id: string }>();
      await wakeUsers(
        c.env.DB,
        memberRows.map((m) => m.user_id),
      ).catch(() => undefined);
    }

    return c.json<JoinFolderResult>({
      folder: resultFolder,
      joinedVaultIds,
      alreadyMemberVaultIds: finalAlreadyMemberVaultIds,
      skippedVaultIds: finalSkippedVaultIds,
    });
  });
}
