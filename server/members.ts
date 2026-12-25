import type { Hono } from 'hono';
import { canManageRole, type MemberRole, type VaultRole } from '../src/domain/chatSettings';
import type { Member, VaultPeople } from '../src/sync/protocol';
import { eventOf, type SpaceEvent } from '../src/domain/spaceEvents';
import { ROLE_SQL } from './access';
import type { AppEnv, Database } from './db';
import { notifyVaultMembers, wakeUsers } from './live';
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

export async function vaultPeople(db: Database, vaultId: string, viewerUserId?: string): Promise<VaultPeople> {
  const [members, invites] = await Promise.all([
    db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.email, COALESCE(u.avatar, u.picture) AS picture, m.alias, m.alias_id,
           ${ROLE_SQL('m')} AS role,
           (CASE WHEN m.role = 'owner' THEN v.lock = 'pin' ELSE (m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL) END) AS locked,
           v.encryption IS NOT NULL AS sealed, m.encryption AS copy, m.key_grant IS NOT NULL AS given
         FROM vault_members m JOIN users u ON u.id = m.user_id JOIN vaults v ON v.id = m.vault_id
         WHERE m.vault_id = ? ORDER BY m.role = 'owner' DESC, m.is_admin DESC, COALESCE(m.alias, u.name)`,
      )
      .bind(vaultId)
      .all<
        Omit<Member, 'locked' | 'key' | 'anonymous' | 'isYou'> & {
          alias: string | null;
          alias_id: string | null;
          locked: number;
          sealed: number;
          copy: string | null;
          given: number;
        }
      >(),
    db
      .prepare(`SELECT email, ${ROLE_SQL()} AS role FROM vault_invites WHERE vault_id = ? ORDER BY email`)
      .bind(vaultId)
      .all<{ email: string; role: MemberRole }>(),
  ]);
  return {
    members: members.results.map(({ sealed, copy, given, alias, alias_id, picture, ...m }) => {
      const anonymous = !!alias;
      const isYou = viewerUserId !== undefined && m.user_id === viewerUserId;
      return {
        user_id: anonymous && alias_id ? alias_id : m.user_id,
        name: anonymous ? alias! : m.name,
        email: anonymous ? '' : m.email,
        picture: anonymous ? null : (picture ?? null),
        role: m.role,
        locked: !!m.locked,
        ...(anonymous ? { anonymous: true } : {}),
        ...(isYou ? { isYou: true } : {}),
        ...(sealed && m.role !== 'owner' ? { key: copy ? { public: (JSON.parse(copy) as { public: string }).public, given: !!given } : null } : {}),
      };
    }),
    invites: invites.results,
  };
}

/** Sharing a whole vault: owners (and admins for editors/viewers) manage members by email. Anyone may leave. */
export function memberRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/vaults/:id/members', async (c) => {
    const vaultId = c.req.param('id');
    const me = c.get('user').id;
    if (!(await roleIn(c.env.DB, vaultId, me))) return c.json({ error: 'Space not found' }, 404);
    return c.json(await vaultPeople(c.env.DB, vaultId, me));
  });

  /**
   * What happened in the space, oldest first, as lines for its chat (`spaceEvents.ts`): made, people added, joining,
   * leaving and removed, renamed. From the record of its changes, so it holds what happened before this was built.
   */
  app.get('/vaults/:id/events', async (c) => {
    const vaultId = c.req.param('id');
    const viewerId = c.get('user').id;
    if (!(await activeRoleIn(c.env.DB, vaultId, viewerId))) return c.json({ error: 'Space not found' }, 404);
    const [made, changes, activeMembers] = await Promise.all([
      c.env.DB.prepare(`SELECT v.created_at, v.owner_id, u.name FROM vaults v LEFT JOIN users u ON u.id = v.owner_id WHERE v.id = ?`)
        .bind(vaultId)
        .first<{ created_at: number; owner_id: string; name: string | null }>(),
      c.env.DB.prepare(
        `SELECT s.id, s.at, s.actor_id AS raw_actor_id, a.name AS raw_actor_name, a.email AS raw_actor_email,
           ma.user_id AS actor_is_member, ma.alias AS actor_alias, ma.alias_id AS actor_alias_id,
           s.field, s.before, s.after
         FROM settings_changes s
         LEFT JOIN users a ON a.id = s.actor_id
         LEFT JOIN vault_members ma ON ma.vault_id = s.vault_id AND ma.user_id = s.actor_id
         WHERE s.vault_id = ? AND s.scope = 'space' AND s.field IN ('member', 'name')
         ORDER BY s.at, s.rowid LIMIT 2000`,
      )
        .bind(vaultId)
        .all<{
          id: string;
          at: number;
          raw_actor_id: string | null;
          raw_actor_name: string | null;
          raw_actor_email: string | null;
          actor_is_member: string | null;
          actor_alias: string | null;
          actor_alias_id: string | null;
          field: string;
          before: string | null;
          after: string | null;
        }>(),
      c.env.DB.prepare(
        `SELECT m.user_id, m.alias, m.alias_id, u.name, u.email
         FROM vault_members m JOIN users u ON u.id = m.user_id
         WHERE m.vault_id = ?`,
      )
        .bind(vaultId)
        .all<{ user_id: string; alias: string | null; alias_id: string | null; name: string; email: string }>(),
    ]);
    const memberByEmail = new Map<string, { user_id: string; name: string }>();
    const memberByAlias = new Map<string, { user_id: string; alias: string; alias_id: string | null }>();
    const activeAnonUserIds = new Set<string>();
    for (const m of activeMembers.results) {
      if (m.alias) {
        memberByAlias.set(m.alias.toLowerCase(), { user_id: m.user_id, alias: m.alias, alias_id: m.alias_id });
        activeAnonUserIds.add(m.user_id);
      } else {
        memberByEmail.set(m.email.toLowerCase(), { user_id: m.user_id, name: m.name });
      }
    }
    const parse = (v: string | null): unknown => {
      if (v === null) return null;
      try {
        return JSON.parse(v) as unknown;
      } catch {
        return null;
      }
    };
    const whoOf = (v: unknown): string | null =>
      v && typeof v === 'object' && typeof (v as { who?: unknown }).who === 'string' ? (v as { who: string }).who : null;

    // Pre-scan rows to identify any actor who participated anonymously in this space, and collect email-based `who` values
    // (never aliases) for resolving departed non-anonymous members.
    const parsedRows = changes.results.map((row) => {
      const before = parse(row.before);
      const after = parse(row.after);
      const rawWho = whoOf(after) ?? whoOf(before);
      return { row, before, after, rawWho };
    });
    const anonActorIds = new Set<string>(activeAnonUserIds);
    const emailWhos = new Set<string>();
    for (const { row, before, after, rawWho } of parsedRows) {
      if (!rawWho) continue;
      if (rawWho.includes('@')) {
        emailWhos.add(rawWho.toLowerCase());
      } else if (!before && after && row.raw_actor_id) {
        anonActorIds.add(row.raw_actor_id);
      }
    }
    // Resolve departed non-anonymous members ONLY for email-based membership records (never aliases, and never matching an anonymous user).
    const nonAnonUserByEmail = new Map<string, { id: string; name: string }>();
    if (emailWhos.size > 0) {
      const { results: emailUsers } = await c.env.DB.prepare(
        `SELECT id, name, lower(email) AS email FROM users WHERE lower(email) IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify([...emailWhos]))
        .all<{ id: string; name: string; email: string }>();
      for (const u of emailUsers) {
        if (!anonActorIds.has(u.id)) nonAnonUserByEmail.set(u.email, { id: u.id, name: u.name });
      }
    }

    const aliasJoinActor = new Map<string, string>();
    const events: SpaceEvent[] = made ? [{ id: `created-${vaultId}`, at: made.created_at, actor: { id: made.owner_id, name: made.name || 'Someone' }, kind: 'created' }] : [];
    for (const { row, before, after, rawWho } of parsedRows) {
      const isEmailWho = !!rawWho && rawWho.includes('@');
      if (rawWho && !isEmailWho && !before && after && row.raw_actor_id) {
        aliasJoinActor.set(rawWho.toLowerCase(), row.raw_actor_id);
      }

      let who_id: string | null = null;
      let who_name: string | null = null;
      let matchedRealUserId: string | null = null;

      if (rawWho) {
        if (isEmailWho) {
          const activeHit = memberByEmail.get(rawWho.toLowerCase());
          const formerHit = activeHit ? null : nonAnonUserByEmail.get(rawWho.toLowerCase());
          if (activeHit) {
            who_id = activeHit.user_id;
            who_name = activeHit.name;
            matchedRealUserId = activeHit.user_id;
          } else if (formerHit) {
            who_id = formerHit.id;
            who_name = formerHit.name;
            matchedRealUserId = formerHit.id;
          } else {
            who_id = 'former';
            who_name = 'Former member';
          }
        } else {
          const hit = memberByAlias.get(rawWho.toLowerCase());
          if (hit) {
            who_id = hit.alias_id ?? hit.user_id;
            who_name = hit.alias;
            matchedRealUserId = hit.user_id;
          } else {
            // Departed anonymous member: preserve their public alias without ever linking their real account.
            who_id = null;
            who_name = rawWho;
          }
        }
      }

      const self =
        !!row.raw_actor_id &&
        ((matchedRealUserId !== null && matchedRealUserId === row.raw_actor_id) ||
          (isEmailWho && !!row.raw_actor_email && row.raw_actor_email.toLowerCase() === rawWho!.toLowerCase()) ||
          (!isEmailWho && !!rawWho && ((!before && !!after) || aliasJoinActor.get(rawWho.toLowerCase()) === row.raw_actor_id)));

      // Mask any actor who participated anonymously once departed, so leaving/kicking never links their real identity to their alias.
      const isDepartedAnon = !row.actor_is_member && !!row.raw_actor_id && anonActorIds.has(row.raw_actor_id) && row.raw_actor_id !== viewerId;
      const actor_id = row.actor_is_member
        ? (row.actor_alias_id ?? row.raw_actor_id)
        : isDepartedAnon
          ? 'former'
          : row.raw_actor_id;
      const actor_name = row.actor_is_member
        ? (row.actor_alias ?? row.raw_actor_name)
        : isDepartedAnon
          ? 'Former member'
          : row.raw_actor_name;

      const event = eventOf({
        id: row.id,
        at: row.at,
        actor_id,
        actor_name,
        field: row.field,
        before,
        after,
        who_id,
        who_name,
        self,
      });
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
      const existing = await c.env.DB.prepare(`SELECT ${ROLE_SQL()} AS role, alias FROM vault_members WHERE vault_id = ? AND user_id = ?`)
        .bind(vaultId, user.id)
        .first<{ role: VaultRole; alias: string | null }>();
      const targetRole = existing?.role ?? null;
      if (targetRole === 'owner') return c.json({ error: 'The owner cannot be changed' }, 400);
      // Never mutate, log, or leak the role (e.g. 403 admin check) of an existing anonymous member via email lookup.
      if (existing?.alias) {
        return c.json(await vaultPeople(c.env.DB, vaultId, me.id));
      }
      if (myRole === 'admin' && targetRole === 'admin') return c.json({ error: 'Only the owner can change another admin' }, 403);
      const at = now();
      const stmts = [
        c.env.DB.prepare(
          `INSERT INTO vault_members (vault_id, user_id, role, is_admin) VALUES (?, ?, ?, ?)
           ON CONFLICT(vault_id, user_id) DO UPDATE SET role = excluded.role, is_admin = excluded.is_admin`,
        ).bind(vaultId, user.id, dbRole, isAdmin),
        c.env.DB.prepare(`UPDATE feed_taste_profiles SET last_auto_digest_seq = 0 WHERE user_id = ?`).bind(user.id),
      ];
      if (targetRole === 'admin' && role !== 'admin') {
        stmts.push(
          c.env.DB.prepare(`UPDATE vault_invite_links SET revoked_at = ? WHERE vault_id = ? AND created_by = ? AND revoked_at IS NULL`).bind(at, vaultId, user.id),
        );
      }
      await c.env.DB.batch(stmts);
      await logSettings(c.env.DB, { id: me.id }, at, [peopleChange(vaultId, me.id, email, targetRole ?? null, role)]);
      await notifyVaultMembers(c.env.DB, [vaultId]).catch(() => undefined);
      await wakeUsers(c.env.DB, [user.id]).catch(() => undefined);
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
    return c.json(await vaultPeople(c.env.DB, vaultId, me.id));
  });

  /** Updates an existing member's role by `user_id` or anonymous `alias_id` without exposing anonymous emails. */
  app.patch('/vaults/:id/members/:memberId', async (c) => {
    const vaultId = c.req.param('id');
    const targetRef = c.req.param('memberId');
    const me = c.get('user');
    const myRole = await activeRoleIn(c.env.DB, vaultId, me.id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ role?: unknown }>().catch(() => null);
    const role = body?.role;
    if (role !== 'admin' && role !== 'editor' && role !== 'viewer') {
      return c.json({ error: 'Choose a valid role' }, 400);
    }
    if (myRole === 'admin' && role === 'admin') return c.json({ error: 'Only the owner can assign admins' }, 403);
    // For anonymous members, match ONLY by alias_id (never real user_id) to block cross-space user_id probing.
    const member = await c.env.DB.prepare(
      `SELECT m.user_id, m.alias, u.email, ${ROLE_SQL('m')} AS role
       FROM vault_members m JOIN users u ON u.id = m.user_id
       WHERE m.vault_id = ? AND ((m.alias_id IS NULL AND m.user_id = ?) OR m.alias_id = ?)`,
    )
      .bind(vaultId, targetRef, targetRef)
      .first<{ user_id: string; alias: string | null; email: string; role: VaultRole }>();
    if (!member) return c.json({ error: 'Member not found' }, 404);
    if (member.user_id === me.id) return c.json({ error: 'You cannot change your own role' }, 400);
    if (member.role === 'owner') return c.json({ error: 'The owner cannot be changed' }, 400);
    if (myRole === 'admin' && member.role === 'admin') return c.json({ error: 'Only the owner can change another admin' }, 403);
    const dbRole = role === 'admin' ? 'editor' : role;
    const isAdmin = role === 'admin' ? 1 : 0;
    const at = now();
    const stmts = [
      c.env.DB.prepare(`UPDATE vault_members SET role = ?, is_admin = ? WHERE vault_id = ? AND user_id = ?`).bind(dbRole, isAdmin, vaultId, member.user_id),
    ];
    if (member.role === 'admin' && role !== 'admin') {
      stmts.push(
        c.env.DB.prepare(`UPDATE vault_invite_links SET revoked_at = ? WHERE vault_id = ? AND created_by = ? AND revoked_at IS NULL`).bind(at, vaultId, member.user_id),
      );
    }
    await c.env.DB.batch(stmts);
    await logSettings(c.env.DB, { id: me.id }, at, [
      peopleChange(vaultId, me.id, member.alias ?? member.email, member.role, role),
    ]);
    await notifyVaultMembers(c.env.DB, [vaultId]).catch(() => undefined);
    await wakeUsers(c.env.DB, [member.user_id]).catch(() => undefined);
    return c.json(await vaultPeople(c.env.DB, vaultId, me.id));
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
    // For anonymous members, require alias_id (never real user_id) to block deanonymization probing.
    const row = await c.env.DB.prepare(
      `SELECT user_id, encryption FROM vault_members
       WHERE vault_id = ? AND ((alias_id IS NULL AND user_id = ?) OR alias_id = ?) AND role != 'owner'`,
    )
      .bind(vaultId, target, target)
      .first<{ user_id: string; encryption: string | null }>();
    if (!row) return c.json({ error: 'Member not found' }, 404);
    if (!row.encryption || (JSON.parse(row.encryption) as { public: string }).public !== body.public) return c.json({ error: 'They asked for the key again: try once more' }, 409);
    const updated = await c.env.DB.prepare(`UPDATE vault_members SET key_grant = ? WHERE vault_id = ? AND user_id = ? AND encryption = ? RETURNING user_id`)
      .bind(body.grant, vaultId, row.user_id, row.encryption)
      .first<{ user_id: string }>();
    if (!updated) return c.json({ error: 'They asked for the key again: try once more' }, 409);
    await wakeUsers(c.env.DB, [row.user_id]).catch(() => undefined);
    return c.json(await vaultPeople(c.env.DB, vaultId, c.get('user').id));
  });

  /** The owner removes anyone, an active admin removes editors/viewers, or any non-owner member leaves (even while withheld). */
  app.delete('/vaults/:id/members/:userId', async (c) => {
    const vaultId = c.req.param('id');
    const targetRef = c.req.param('userId');
    const me = c.get('user').id;
    // Allow matching an anonymous row by real user_id ONLY for self-leave (user_id === me); others must target by alias_id.
    const resolved = await c.env.DB.prepare(
      `SELECT m.user_id, m.alias, u.email, ${ROLE_SQL('m')} AS role
       FROM vault_members m JOIN users u ON u.id = m.user_id
       WHERE m.vault_id = ?
         AND (m.alias_id = ? OR ((m.alias_id IS NULL OR m.user_id = ?) AND m.user_id = ?))`,
    )
      .bind(vaultId, targetRef, me, targetRef)
      .first<{ user_id: string; alias: string | null; email: string; role: VaultRole }>();
    if (!resolved || resolved.role === 'owner') return c.json({ error: 'Member not found' }, 404);
    const target = resolved.user_id;
    const myRole = target === me ? roleIn : activeRoleIn;
    const mine = await myRole(c.env.DB, vaultId, me);
    if (!mine) return c.json({ error: 'Member not found' }, 404);
    const canRemove = target === me || canManageRole(mine, resolved.role);
    if (!canRemove) return c.json({ error: 'Member not found' }, 404);
    const at = now();
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM vault_members WHERE vault_id = ? AND user_id = ?`).bind(vaultId, target),
      c.env.DB.prepare(`DELETE FROM vault_typing WHERE vault_id = ? AND user_id = ?`).bind(vaultId, target),
      // Revoke any invite links created by the departing/removed member so a kicked admin cannot self-rejoin.
      c.env.DB.prepare(`UPDATE vault_invite_links SET revoked_at = ? WHERE vault_id = ? AND created_by = ? AND revoked_at IS NULL`).bind(at, vaultId, target),
      c.env.DB.prepare(`DELETE FROM entry_reminders WHERE vault_id = ? AND user_id = ? AND sent_at IS NULL`).bind(vaultId, target),
      c.env.DB.prepare(`DELETE FROM scheduled_cards WHERE vault_id = ? AND user_id = ? AND sent_at IS NULL`).bind(vaultId, target),
      c.env.DB.prepare(`DELETE FROM feed_briefings WHERE user_id = ?`).bind(target),
      c.env.DB.prepare(`DELETE FROM feed_feedback WHERE user_id = ? AND card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(target, vaultId),
      c.env.DB
        .prepare(
          `UPDATE call_participants SET state = 'left', last_seen = ?
           WHERE user_id = ? AND state IN ('joined', 'waiting')
             AND call_id IN (SELECT id FROM calls WHERE vault_id = ? AND state IN ('ringing', 'active'))`,
        )
        .bind(at, target, vaultId),
    ]);
    await logSettings(c.env.DB, { id: me }, at, [
      peopleChange(vaultId, me, resolved.alias ?? resolved.email, resolved.role, null),
    ]);
    await notifyVaultMembers(c.env.DB, [vaultId]).catch(() => undefined);
    await wakeUsers(c.env.DB, [target]).catch(() => undefined);
    return c.json(target === me ? { ok: true } : await vaultPeople(c.env.DB, vaultId, me));
  });

  app.delete('/vaults/:id/invites/:email', async (c) => {
    const vaultId = c.req.param('id');
    const me = c.get('user').id;
    const mine = await activeRoleIn(c.env.DB, vaultId, me);
    if (mine !== 'owner' && mine !== 'admin') return c.json({ error: 'Space not found' }, 404);
    const targetEmail = c.req.param('email').toLowerCase();
    if (mine === 'admin' && (await inviteRoleIn(c.env.DB, vaultId, targetEmail)) === 'admin') return c.json({ error: 'Only the owner can cancel an admin invite' }, 403);
    await c.env.DB.prepare(`DELETE FROM vault_invites WHERE vault_id = ? AND email = ?`).bind(vaultId, targetEmail).run();
    return c.json(await vaultPeople(c.env.DB, vaultId, me));
  });
}
