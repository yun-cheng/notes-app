import type { Hono } from 'hono';
import { canManageRole, type MemberRole, type VaultRole } from '../src/domain/chatSettings';
import type { Member, VaultPeople } from '../src/sync/protocol';
import { eventOf, type EventRow, type SpaceEvent } from '../src/domain/spaceEvents';
import { ROLE_SQL } from './access';
import type { AppEnv, Database } from './db';
import { logSettings, peopleChange } from './settingsLog';


/** A vault key sealed for one member: an ephemeral public key, a nonce, the key and its tag, in base64. */
const MAX_GRANT = 400;

/** Something like an email address, short enough to keep: who an invite is for. */
export const isEmail = (text: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && text.length <= 200;

async function roleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT ${ROLE_SQL()} AS role FROM vault_members WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

/** A member's role once not withheld (has set the required PIN and been granted the key if encrypted). */
async function activeRoleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT role FROM vault_access WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

/** The role `email` is currently invited into the vault with, or null if not invited. */
async function inviteRoleIn(db: Database, vaultId: string, email: string): Promise<MemberRole | null> {
  const row = await db.prepare(`SELECT ${ROLE_SQL()} AS role FROM vault_invites WHERE vault_id = ? AND email = ?`).bind(vaultId, email).first<{ role: MemberRole }>();
  return row?.role ?? null;
}

export async function vaultPeople(db: Database, vaultId: string): Promise<VaultPeople> {
  const [members, invites] = await Promise.all([
    db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.email,
           ${ROLE_SQL('m')} AS role,
           (CASE WHEN m.role = 'owner' THEN v.lock = 'pin' ELSE m.pin_hash IS NOT NULL END) AS locked,
           v.encryption IS NOT NULL AS sealed, m.encryption AS copy, m.key_grant IS NOT NULL AS given
         FROM vault_members m JOIN users u ON u.id = m.user_id JOIN vaults v ON v.id = m.vault_id
         WHERE m.vault_id = ? ORDER BY m.role = 'owner' DESC, m.is_admin DESC, u.name`,
      )
      .bind(vaultId)
      .all<Omit<Member, 'locked' | 'key'> & { locked: number; sealed: number; copy: string | null; given: number }>(),
    db
      .prepare(`SELECT email, ${ROLE_SQL()} AS role FROM vault_invites WHERE vault_id = ? ORDER BY email`)
      .bind(vaultId)
      .all<{ email: string; role: MemberRole }>(),
  ]);
  return {
    members: members.results.map(({ sealed, copy, given, ...m }) => ({
      ...m,
      locked: !!m.locked,
      ...(sealed && m.role !== 'owner' ? { key: copy ? { public: (JSON.parse(copy) as { public: string }).public, given: !!given } : null } : {}),
    })),
    invites: invites.results,
  };
}

/** Sharing a whole vault: owners (and admins for editors/viewers) manage members by email. Anyone may leave. */
export function memberRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/vaults/:id/members', async (c) => {
    const vaultId = c.req.param('id');
    if (!(await roleIn(c.env.DB, vaultId, c.get('user').id))) return c.json({ error: 'Space not found' }, 404);
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });

  /**
   * What happened in the space, oldest first, as lines for its chat (`spaceEvents.ts`): made, people added, joining,
   * leaving and removed, renamed. From the record of its changes, so it holds what happened before this was built.
   */
  app.get('/vaults/:id/events', async (c) => {
    const vaultId = c.req.param('id');
    if (!(await activeRoleIn(c.env.DB, vaultId, c.get('user').id))) return c.json({ error: 'Space not found' }, 404);
    const [made, changes] = await Promise.all([
      c.env.DB.prepare(`SELECT v.created_at, v.owner_id, u.name FROM vaults v LEFT JOIN users u ON u.id = v.owner_id WHERE v.id = ?`)
        .bind(vaultId)
        .first<{ created_at: number; owner_id: string; name: string | null }>(),
      c.env.DB.prepare(
        `SELECT s.id, s.at, s.actor_id, a.name AS actor_name, s.field, s.before, s.after, w.id AS who_id, w.name AS who_name
         FROM settings_changes s
         LEFT JOIN users a ON a.id = s.actor_id
         LEFT JOIN users w ON lower(w.email) = lower(coalesce(json_extract(s.after, '$.who'), json_extract(s.before, '$.who')))
         WHERE s.vault_id = ? AND s.scope = 'space' AND s.field IN ('member', 'name')
         ORDER BY s.at, s.rowid LIMIT 2000`,
      )
        .bind(vaultId)
        .all<Omit<EventRow, 'before' | 'after'> & { before: string | null; after: string | null }>(),
    ]);
    const parse = (v: string | null): unknown => (v === null ? null : (JSON.parse(v) as unknown));
    const events: SpaceEvent[] = made ? [{ id: `created-${vaultId}`, at: made.created_at, actor: { id: made.owner_id, name: made.name || 'Someone' }, kind: 'created' }] : [];
    for (const row of changes.results) {
      const event = eventOf({ ...row, before: parse(row.before), after: parse(row.after) });
      if (event) events.push(event);
    }
    return c.json({ events });
  });

  /** Adds someone, or changes their role. Owners may assign admin/editor/viewer; admins may manage editors/viewers. */
  app.post('/vaults/:id/members', async (c) => {
    const vaultId = c.req.param('id');
    const me = c.get('user');
    const myRole = await activeRoleIn(c.env.DB, vaultId, me.id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ email?: unknown; role?: unknown }>().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const role = body?.role;
    if (!isEmail(email) || (role !== 'admin' && role !== 'editor' && role !== 'viewer')) {
      return c.json({ error: 'Give an email address and a role' }, 400);
    }
    if (email === me.email.toLowerCase()) return c.json({ error: 'You cannot change your own role' }, 400);
    if (myRole === 'admin' && role === 'admin') return c.json({ error: 'Only the owner can assign admins' }, 403);

    const dbRole = role === 'admin' ? 'editor' : role;
    const isAdmin = role === 'admin' ? 1 : 0;

    const user = await c.env.DB.prepare(`SELECT id FROM users WHERE lower(email) = ?`).bind(email).first<{ id: string }>();
    if (user) {
      const targetRole = await roleIn(c.env.DB, vaultId, user.id);
      if (targetRole === 'owner') return c.json({ error: 'The owner cannot be changed' }, 400);
      if (myRole === 'admin' && targetRole === 'admin') return c.json({ error: 'Only the owner can change another admin' }, 403);
      await c.env.DB.prepare(
        `INSERT INTO vault_members (vault_id, user_id, role, is_admin) VALUES (?, ?, ?, ?)
         ON CONFLICT(vault_id, user_id) DO UPDATE SET role = excluded.role, is_admin = excluded.is_admin`,
      )
        .bind(vaultId, user.id, dbRole, isAdmin)
        .run();
      await logSettings(c.env.DB, { id: me.id }, now(), [peopleChange(vaultId, me.id, email, targetRole ?? null, role)]);
    } else {
      const priorInvite = await inviteRoleIn(c.env.DB, vaultId, email);
      if (myRole === 'admin' && priorInvite === 'admin') return c.json({ error: 'Only the owner can change an admin invite' }, 403);
      await c.env.DB.prepare(
        `INSERT INTO vault_invites (vault_id, email, role, is_admin, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(vault_id, email) DO UPDATE SET role = excluded.role, is_admin = excluded.is_admin`,
      )
        .bind(vaultId, email, dbRole, isAdmin, me.id, now())
        .run();
      await logSettings(c.env.DB, { id: me.id }, now(), [peopleChange(vaultId, me.id, email, priorInvite ? `invited, ${priorInvite}` : null, `invited, ${role}`)]);
    }
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });

  /**
   * The owner lets someone into an encrypted vault: their device sealed its key to the public key the member asked
   * with, which must still be the one they hold, so a key asked for again since isn't given what the old one was.
   */
  app.put('/vaults/:id/members/:userId/key', async (c) => {
    const vaultId = c.req.param('id');
    const target = c.req.param('userId');
    const vault = await c.env.DB.prepare(`SELECT owner_id, encryption FROM vaults WHERE id = ?`).bind(vaultId).first<{ owner_id: string; encryption: string | null }>();
    if (!vault || vault.owner_id !== c.get('user').id) return c.json({ error: 'Space not found' }, 404);
    if (!vault.encryption) return c.json({ error: 'The space is not encrypted' }, 400);
    const body = await c.req.json<{ public?: unknown; grant?: unknown }>().catch(() => null);
    if (typeof body?.public !== 'string' || typeof body.grant !== 'string' || !body.grant || body.grant.length > MAX_GRANT) return c.json({ error: 'Give the key and who it is for' }, 400);
    const row = await c.env.DB.prepare(`SELECT encryption FROM vault_members WHERE vault_id = ? AND user_id = ? AND role != 'owner'`)
      .bind(vaultId, target)
      .first<{ encryption: string | null }>();
    if (!row) return c.json({ error: 'Member not found' }, 404);
    if (!row.encryption || (JSON.parse(row.encryption) as { public: string }).public !== body.public) return c.json({ error: 'They asked for the key again: try once more' }, 409);
    const updated = await c.env.DB.prepare(`UPDATE vault_members SET key_grant = ? WHERE vault_id = ? AND user_id = ? AND encryption = ? RETURNING user_id`)
      .bind(body.grant, vaultId, target, row.encryption)
      .first<{ user_id: string }>();
    if (!updated) return c.json({ error: 'They asked for the key again: try once more' }, 409);
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });

  /** The owner removes anyone, an active admin removes editors/viewers, or any non-owner member leaves (even while withheld). */
  app.delete('/vaults/:id/members/:userId', async (c) => {
    const vaultId = c.req.param('id');
    const target = c.req.param('userId');
    const me = c.get('user').id;
    const myRole = target === me ? roleIn : activeRoleIn;
    const [mine, theirs] = await Promise.all([myRole(c.env.DB, vaultId, me), roleIn(c.env.DB, vaultId, target)]);
    if (!mine || !theirs || theirs === 'owner') return c.json({ error: 'Member not found' }, 404);
    const canRemove = target === me || canManageRole(mine, theirs);
    if (!canRemove) return c.json({ error: 'Member not found' }, 404);
    const who = await c.env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(target).first<{ email: string }>();
    await c.env.DB.prepare(`DELETE FROM vault_members WHERE vault_id = ? AND user_id = ?`).bind(vaultId, target).run();
    await logSettings(c.env.DB, { id: me }, now(), [peopleChange(vaultId, me, who?.email ?? target, theirs, null)]);
    return c.json(target === me ? { ok: true } : await vaultPeople(c.env.DB, vaultId));
  });

  app.delete('/vaults/:id/invites/:email', async (c) => {
    const vaultId = c.req.param('id');
    const mine = await activeRoleIn(c.env.DB, vaultId, c.get('user').id);
    if (mine !== 'owner' && mine !== 'admin') return c.json({ error: 'Space not found' }, 404);
    const targetEmail = c.req.param('email').toLowerCase();
    if (mine === 'admin' && (await inviteRoleIn(c.env.DB, vaultId, targetEmail)) === 'admin') return c.json({ error: 'Only the owner can cancel an admin invite' }, 403);
    await c.env.DB.prepare(`DELETE FROM vault_invites WHERE vault_id = ? AND email = ?`).bind(vaultId, targetEmail).run();
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });
}
