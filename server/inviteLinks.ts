import type { Hono } from 'hono';
import { generateAlias, mentionHandle, normalizeAlias } from '../src/domain/aliases';
import { DAY } from '../src/domain/dates';
import type { VaultRole } from '../src/domain/chatSettings';
import type { InviteLinkPreview, JoinInviteResult, VaultInviteLink } from '../src/sync/protocol';
import { ROLE_SQL } from './access';
import { randomToken } from './auth';
import type { AppEnv, Database } from './db';
import { notifyVaultMembers, wakeUsers } from './live';
import { logSettings, peopleChange } from './settingsLog';

/** Maximum number of active invite links a single space can hold at once. */
export const MAX_INVITE_LINKS = 20;
const MAX_EXPIRES_DAYS = 365;
const MAX_USES_CAP = 1000;

interface LinkRow {
  token: string;
  vault_id: string;
  role: 'editor' | 'viewer';
  allow_anonymous: number;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  max_uses: number | null;
  uses: number;
  revoked_at: number | null;
  vault_name: string;
  inviter_name: string | null;
  creator_can_invite: number;
  encryption: string | null;
  members_need_pin: number;
  members_count: number;
}

async function activeRoleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT role FROM vault_access WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

async function roleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT ${ROLE_SQL()} AS role FROM vault_members WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

async function takenHandlesIn(db: Database, vaultId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `SELECT COALESCE(m.alias, u.name) AS label
       FROM vault_members m JOIN users u ON u.id = m.user_id
       WHERE m.vault_id = ?`,
    )
    .bind(vaultId)
    .all<{ label: string }>();
  const set = new Set<string>();
  for (const r of results) {
    const h = mentionHandle(r.label).toLowerCase();
    if (h) set.add(h);
  }
  return set;
}

async function fetchLink(db: Database, token: string): Promise<LinkRow | null> {
  return (
    (await db
      .prepare(
        `SELECT l.token, l.vault_id, l.role, l.allow_anonymous, l.created_by, l.created_at, l.expires_at, l.max_uses, l.uses, l.revoked_at,
                v.name AS vault_name,
                CASE WHEN mc.user_id IS NOT NULL THEN COALESCE(mc.alias, u.name) ELSE 'Someone' END AS inviter_name,
                EXISTS (
                  SELECT 1 FROM vault_access ca
                  WHERE ca.vault_id = l.vault_id AND ca.user_id = l.created_by AND ca.role IN ('owner', 'admin')
                ) AS creator_can_invite,
                v.encryption, v.members_need_pin,
                (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = l.vault_id) AS members_count
         FROM vault_invite_links l
         JOIN vaults v ON v.id = l.vault_id
         LEFT JOIN users u ON u.id = l.created_by
         LEFT JOIN vault_members mc ON mc.vault_id = l.vault_id AND mc.user_id = l.created_by
         WHERE l.token = ?`,
      )
      .bind(token)
      .first<LinkRow>()) ?? null
  );
}

function linkError(row: LinkRow | null, at: number): { status: 404 | 410; message: string } | null {
  if (!row) return { status: 404, message: 'Invite link not found' };
  if (row.revoked_at !== null || !row.creator_can_invite) return { status: 410, message: 'This invite link has been revoked' };
  if (row.expires_at !== null && row.expires_at <= at) return { status: 410, message: 'This invite link has expired' };
  if (row.max_uses !== null && row.uses >= row.max_uses) return { status: 410, message: 'This invite link has reached its limit' };
  return null;
}

export async function listActiveInviteLinks(db: Database, vaultId: string, at: number): Promise<VaultInviteLink[]> {
  const rows = await db
    .prepare(
      `SELECT l.token, l.role, l.allow_anonymous, l.created_at, l.expires_at, l.max_uses, l.uses,
              CASE WHEN mc.user_id IS NOT NULL THEN COALESCE(mc.alias, u.name) ELSE 'Someone' END AS created_by_name
       FROM vault_invite_links l
       LEFT JOIN users u ON u.id = l.created_by
       LEFT JOIN vault_members mc ON mc.vault_id = l.vault_id AND mc.user_id = l.created_by
       WHERE l.vault_id = ?
         AND l.revoked_at IS NULL
         AND EXISTS (
           SELECT 1 FROM vault_access ca
           WHERE ca.vault_id = l.vault_id AND ca.user_id = l.created_by AND ca.role IN ('owner', 'admin')
         )
         AND (l.expires_at IS NULL OR l.expires_at > ?)
         AND (l.max_uses IS NULL OR l.uses < l.max_uses)
       ORDER BY l.created_at DESC`,
    )
    .bind(vaultId, at)
    .all<{
      token: string;
      role: 'editor' | 'viewer';
      allow_anonymous: number;
      created_at: number;
      expires_at: number | null;
      max_uses: number | null;
      uses: number;
      created_by_name: string | null;
    }>();
  return rows.results.map((r) => ({
    token: r.token,
    role: r.role,
    allowAnonymous: !!r.allow_anonymous,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    maxUses: r.max_uses,
    uses: r.uses,
    createdByName: r.created_by_name || 'Someone',
  }));
}

/** Public preview endpoint so anyone opening an invite link sees what space they are joining. */
export function inviteLinkPublicRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/join/:token', async (c) => {
    const token = c.req.param('token');
    const row = await fetchLink(c.env.DB, token);
    const err = linkError(row, now());
    if (err) return c.json({ error: err.message }, err.status);
    const r = row!;
    const allowAnonymous = !!r.allow_anonymous && !r.encryption;
    const suggestedAlias = allowAnonymous ? generateAlias(await takenHandlesIn(c.env.DB, r.vault_id)) : undefined;
    return c.json<InviteLinkPreview>({
      vaultName: r.vault_name,
      inviterName: r.inviter_name || 'Someone',
      role: r.role,
      allowAnonymous,
      ...(suggestedAlias ? { suggestedAlias } : {}),
      encrypted: !!r.encryption,
      membersNeedPin: !!r.members_need_pin,
      membersCount: r.members_count,
      expiresAt: r.expires_at,
      remainingUses: r.max_uses !== null ? Math.max(0, r.max_uses - r.uses) : null,
    });
  });
}

/** Authenticated endpoints for owners/admins to manage invite links and for signed-in users to join a space. */
export function inviteLinkSessionRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/vaults/:id/invite-links', async (c) => {
    const vaultId = c.req.param('id');
    const myRole = await activeRoleIn(c.env.DB, vaultId, c.get('user').id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Space not found' }, 404);
    return c.json({ links: await listActiveInviteLinks(c.env.DB, vaultId, now()) });
  });

  app.post('/vaults/:id/invite-links', async (c) => {
    const vaultId = c.req.param('id');
    const me = c.get('user');
    const myRole = await activeRoleIn(c.env.DB, vaultId, me.id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Space not found' }, 404);
    if (vaultId.startsWith('reports-')) return c.json({ error: 'This space cannot have invite links' }, 400);

    const body = await c.req
      .json<{ role?: unknown; expiresInDays?: unknown; maxUses?: unknown; allowAnonymous?: unknown }>()
      .catch(() => null);
    const role = body?.role;
    if (role !== 'editor' && role !== 'viewer') {
      return c.json({ error: 'Pick whether people joining can edit or view' }, 400);
    }
    const allowAnonymous = body?.allowAnonymous === true;
    if (allowAnonymous) {
      const vaultRow = await c.env.DB.prepare(`SELECT encryption FROM vaults WHERE id = ?`).bind(vaultId).first<{ encryption: string | null }>();
      if (vaultRow?.encryption) {
        return c.json({ error: 'Anonymous invite links aren’t supported on encrypted spaces' }, 400);
      }
    }

    let expiresAt: number | null = null;
    const at = now();
    if (body?.expiresInDays !== undefined && body.expiresInDays !== null) {
      if (
        typeof body.expiresInDays !== 'number' ||
        !Number.isFinite(body.expiresInDays) ||
        body.expiresInDays <= 0 ||
        body.expiresInDays > MAX_EXPIRES_DAYS
      ) {
        return c.json({ error: `Expiration must be between 1 and ${MAX_EXPIRES_DAYS} days` }, 400);
      }
      expiresAt = at + Math.round(body.expiresInDays * DAY);
    }

    let maxUses: number | null = null;
    if (body?.maxUses !== undefined && body.maxUses !== null) {
      if (
        typeof body.maxUses !== 'number' ||
        !Number.isInteger(body.maxUses) ||
        body.maxUses < 1 ||
        body.maxUses > MAX_USES_CAP
      ) {
        return c.json({ error: `Usage limit must be between 1 and ${MAX_USES_CAP}` }, 400);
      }
      maxUses = body.maxUses;
    }

    const active = await listActiveInviteLinks(c.env.DB, vaultId, at);
    if (active.length >= MAX_INVITE_LINKS) {
      return c.json({ error: `A space can have at most ${MAX_INVITE_LINKS} active invite links` }, 400);
    }

    const token = randomToken();
    await c.env.DB.prepare(
      `INSERT INTO vault_invite_links (token, vault_id, role, allow_anonymous, created_by, created_at, expires_at, max_uses)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(token, vaultId, role, allowAnonymous ? 1 : 0, me.id, at, expiresAt, maxUses)
      .run();

    const links = await listActiveInviteLinks(c.env.DB, vaultId, at);
    const created = links.find((l) => l.token === token)!;
    return c.json({ link: created, links }, 201);
  });

  app.delete('/vaults/:id/invite-links/:token', async (c) => {
    const vaultId = c.req.param('id');
    const token = c.req.param('token');
    const myRole = await activeRoleIn(c.env.DB, vaultId, c.get('user').id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Space not found' }, 404);
    const at = now();
    await c.env.DB.prepare(
      `UPDATE vault_invite_links SET revoked_at = ? WHERE vault_id = ? AND token = ? AND revoked_at IS NULL`,
    )
      .bind(at, vaultId, token)
      .run();
    return c.json({ links: await listActiveInviteLinks(c.env.DB, vaultId, at) });
  });

  app.post('/join/:token', async (c) => {
    const token = c.req.param('token');
    const me = c.get('user');
    const at = now();
    const row = await fetchLink(c.env.DB, token);
    const err = linkError(row, at);
    if (err) return c.json({ error: err.message }, err.status);
    const r = row!;

    const existingRole = await roleIn(c.env.DB, r.vault_id, me.id);
    if (existingRole) {
      return c.json<JoinInviteResult>({
        vaultId: r.vault_id,
        vaultName: r.vault_name,
        role: existingRole,
        alreadyMember: true,
        encrypted: !!r.encryption,
        membersNeedPin: !!r.members_need_pin,
      });
    }

    const body = await c.req.json<{ anonymous?: unknown; alias?: unknown }>().catch(() => null);
    const anonymous = body?.anonymous === true;
    if (anonymous && (!r.allow_anonymous || r.encryption)) {
      return c.json({ error: 'This invite link does not allow joining anonymously' }, 400);
    }

    let alias: string | null = null;
    let aliasId: string | null = null;
    if (anonymous) {
      const taken = await takenHandlesIn(c.env.DB, r.vault_id);
      if (typeof body?.alias === 'string' && body.alias.trim()) {
        const clean = normalizeAlias(body.alias);
        if (!clean) {
          return c.json({ error: 'Choose an alias between 2 and 32 characters (not a date word like today)' }, 400);
        }
        if (taken.has(mentionHandle(clean).toLowerCase())) {
          return c.json({ error: `“${clean}” is already taken in this space — try another alias` }, 409);
        }
        alias = clean;
      } else {
        alias = generateAlias(taken);
      }
      aliasId = `anon:${crypto.randomUUID()}`;
    }

    // Atomically claim a use only while the vault still exists, creator is still an active owner/admin, and caller is not yet a member.
    const claimed = await c.env.DB.prepare(
      `UPDATE vault_invite_links
       SET uses = uses + 1
       WHERE token = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
         AND (max_uses IS NULL OR uses < max_uses)
         AND EXISTS (SELECT 1 FROM vaults WHERE id = vault_invite_links.vault_id)
         AND EXISTS (
           SELECT 1 FROM vault_access ca
           WHERE ca.vault_id = vault_invite_links.vault_id AND ca.user_id = vault_invite_links.created_by AND ca.role IN ('owner', 'admin')
         )
         AND NOT EXISTS (SELECT 1 FROM vault_members WHERE vault_id = vault_invite_links.vault_id AND user_id = ?)
       RETURNING vault_id`,
    )
      .bind(token, at, me.id)
      .first<{ vault_id: string }>();
    if (!claimed) {
      const racedRole = await roleIn(c.env.DB, r.vault_id, me.id);
      if (racedRole) {
        return c.json<JoinInviteResult>({
          vaultId: r.vault_id,
          vaultName: r.vault_name,
          role: racedRole,
          alreadyMember: true,
          encrypted: !!r.encryption,
          membersNeedPin: !!r.members_need_pin,
        });
      }
      return c.json({ error: 'This invite link is no longer available' }, 410);
    }

    const joinBatch = await c.env.DB.batch<{ user_id: string }>([
      c.env.DB.prepare(
        `INSERT INTO vault_members (vault_id, user_id, role, is_admin, alias, alias_id)
         SELECT ?, ?, ?, 0, ?, ?
         WHERE EXISTS (SELECT 1 FROM vaults WHERE id = ?)
         ON CONFLICT(vault_id, user_id) DO NOTHING
         RETURNING user_id`,
      ).bind(r.vault_id, me.id, r.role, alias, aliasId, r.vault_id),
      // Drop any pending email invite for this user now that they've joined.
      c.env.DB.prepare(
        `DELETE FROM vault_invites
         WHERE vault_id = ? AND lower(email) = ?
           AND EXISTS (SELECT 1 FROM vault_members WHERE vault_id = ? AND user_id = ?)`,
      ).bind(r.vault_id, me.email.toLowerCase(), r.vault_id, me.id),
      c.env.DB.prepare(`UPDATE feed_taste_profiles SET last_auto_digest_seq = 0 WHERE user_id = ?`).bind(me.id),
    ]);
    if (!joinBatch[0].results.length) {
      // Refund the claimed use when a concurrent join or vault deletion beat our insert.
      await c.env.DB.prepare(`UPDATE vault_invite_links SET uses = MAX(0, uses - 1) WHERE token = ?`).bind(token).run().catch(() => undefined);
      const racedRole = await roleIn(c.env.DB, r.vault_id, me.id);
      if (racedRole) {
        return c.json<JoinInviteResult>({
          vaultId: r.vault_id,
          vaultName: r.vault_name,
          role: racedRole,
          alreadyMember: true,
          encrypted: !!r.encryption,
          membersNeedPin: !!r.members_need_pin,
        });
      }
      return c.json({ error: 'This invite link is no longer available' }, 410);
    }
    await logSettings(c.env.DB, { id: me.id }, at, [
      peopleChange(r.vault_id, me.id, alias ?? me.email, null, r.role),
    ]);
    await notifyVaultMembers(c.env.DB, [r.vault_id]).catch(() => undefined);
    await wakeUsers(c.env.DB, [me.id]).catch(() => undefined);

    return c.json<JoinInviteResult>({
      vaultId: r.vault_id,
      vaultName: r.vault_name,
      role: r.role,
      alreadyMember: false,
      ...(anonymous ? { anonymous: true, alias, aliasId } : {}),
      encrypted: !!r.encryption,
      membersNeedPin: !!r.members_need_pin,
    });
  });
}
