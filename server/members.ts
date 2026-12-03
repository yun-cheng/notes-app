import type { Hono } from 'hono';
import type { VaultRole } from '../src/domain/chatSettings';
import type { AppEnv, Database } from './db';

export type MemberRole = 'admin' | 'editor' | 'viewer';

export interface Member {
  user_id: string;
  name: string;
  email: string;
  role: VaultRole;
  /** Whether they've locked the vault with a PIN of their own, as its owner may ask everyone to. */
  locked: boolean;
  /**
   * In an encrypted vault, someone who asked for its key: their public key, for the owner to seal it to and to show as
   * a code to compare, and whether the owner let them in.
   */
  key?: { public: string; given: boolean } | null;
}

export interface VaultPeople {
  members: Member[];
  /** Invited by email, not signed in yet. */
  invites: { email: string; role: MemberRole }[];
}

/** A vault key sealed for one member: an ephemeral public key, a nonce, the key and its tag, in base64. */
const MAX_GRANT = 400;

/** Something like an email address, short enough to keep: who an invite is for. */
export const isEmail = (text: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && text.length <= 200;

async function roleIn(db: Database, vaultId: string, userId: string): Promise<VaultRole | null> {
  const row = await db
    .prepare(`SELECT CASE WHEN role = 'editor' AND is_admin = 1 THEN 'admin' ELSE role END AS role FROM vault_members WHERE vault_id = ? AND user_id = ?`)
    .bind(vaultId, userId)
    .first<{ role: VaultRole }>();
  return row?.role ?? null;
}

export async function vaultPeople(db: Database, vaultId: string): Promise<VaultPeople> {
  const [members, invites] = await Promise.all([
    db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.email,
           CASE WHEN m.role = 'editor' AND m.is_admin = 1 THEN 'admin' ELSE m.role END AS role,
           (CASE WHEN m.role = 'owner' THEN v.lock = 'pin' ELSE m.pin_hash IS NOT NULL END) AS locked,
           v.encryption IS NOT NULL AS sealed, m.encryption AS copy, m.key_grant IS NOT NULL AS given
         FROM vault_members m JOIN users u ON u.id = m.user_id JOIN vaults v ON v.id = m.vault_id
         WHERE m.vault_id = ? ORDER BY m.role = 'owner' DESC, m.is_admin DESC, u.name`,
      )
      .bind(vaultId)
      .all<Omit<Member, 'locked' | 'key'> & { locked: number; sealed: number; copy: string | null; given: number }>(),
    db
      .prepare(`SELECT email, CASE WHEN role = 'editor' AND is_admin = 1 THEN 'admin' ELSE role END AS role FROM vault_invites WHERE vault_id = ? ORDER BY email`)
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
    if (!(await roleIn(c.env.DB, vaultId, c.get('user').id))) return c.json({ error: 'Vault not found' }, 404);
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });

  /** Adds someone, or changes their role. Owners may assign admin/editor/viewer; admins may manage editors/viewers. */
  app.post('/vaults/:id/members', async (c) => {
    const vaultId = c.req.param('id');
    const me = c.get('user');
    const myRole = await roleIn(c.env.DB, vaultId, me.id);
    if (myRole !== 'owner' && myRole !== 'admin') return c.json({ error: 'Vault not found' }, 404);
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
    } else {
      const existingInvite = await c.env.DB.prepare(`SELECT is_admin FROM vault_invites WHERE vault_id = ? AND email = ?`)
        .bind(vaultId, email)
        .first<{ is_admin: number }>();
      if (myRole === 'admin' && existingInvite?.is_admin) return c.json({ error: 'Only the owner can change an admin invite' }, 403);
      await c.env.DB.prepare(
        `INSERT INTO vault_invites (vault_id, email, role, is_admin, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(vault_id, email) DO UPDATE SET role = excluded.role, is_admin = excluded.is_admin`,
      )
        .bind(vaultId, email, dbRole, isAdmin, me.id, now())
        .run();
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
    if (!vault || vault.owner_id !== c.get('user').id) return c.json({ error: 'Vault not found' }, 404);
    if (!vault.encryption) return c.json({ error: 'The vault is not encrypted' }, 400);
    const body = await c.req.json<{ public?: unknown; grant?: unknown }>().catch(() => null);
    if (typeof body?.public !== 'string' || typeof body.grant !== 'string' || body.grant.length > MAX_GRANT) return c.json({ error: 'Give the key and who it is for' }, 400);
    const row = await c.env.DB.prepare(`SELECT encryption FROM vault_members WHERE vault_id = ? AND user_id = ? AND role != 'owner'`)
      .bind(vaultId, target)
      .first<{ encryption: string | null }>();
    if (!row) return c.json({ error: 'Member not found' }, 404);
    if (!row.encryption || (JSON.parse(row.encryption) as { public: string }).public !== body.public) return c.json({ error: 'They asked for the key again: try once more' }, 409);
    await c.env.DB.prepare(`UPDATE vault_members SET key_grant = ? WHERE vault_id = ? AND user_id = ?`).bind(body.grant, vaultId, target).run();
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });

  /** The owner removes anyone, an admin removes editors/viewers, or any non-owner member leaves. */
  app.delete('/vaults/:id/members/:userId', async (c) => {
    const vaultId = c.req.param('id');
    const target = c.req.param('userId');
    const me = c.get('user').id;
    const [mine, theirs] = await Promise.all([roleIn(c.env.DB, vaultId, me), roleIn(c.env.DB, vaultId, target)]);
    if (!mine || !theirs || theirs === 'owner') return c.json({ error: 'Member not found' }, 404);
    const canRemove = target === me || mine === 'owner' || (mine === 'admin' && theirs !== 'admin');
    if (!canRemove) return c.json({ error: 'Member not found' }, 404);
    await c.env.DB.prepare(`DELETE FROM vault_members WHERE vault_id = ? AND user_id = ?`).bind(vaultId, target).run();
    return c.json(target === me ? { ok: true } : await vaultPeople(c.env.DB, vaultId));
  });

  app.delete('/vaults/:id/invites/:email', async (c) => {
    const vaultId = c.req.param('id');
    const mine = await roleIn(c.env.DB, vaultId, c.get('user').id);
    if (mine !== 'owner' && mine !== 'admin') return c.json({ error: 'Vault not found' }, 404);
    const targetEmail = c.req.param('email').toLowerCase();
    if (mine === 'admin') {
      const inv = await c.env.DB.prepare(`SELECT is_admin FROM vault_invites WHERE vault_id = ? AND email = ?`)
        .bind(vaultId, targetEmail)
        .first<{ is_admin: number }>();
      if (inv?.is_admin) return c.json({ error: 'Only the owner can cancel an admin invite' }, 403);
    }
    await c.env.DB.prepare(`DELETE FROM vault_invites WHERE vault_id = ? AND email = ?`).bind(vaultId, targetEmail).run();
    return c.json(await vaultPeople(c.env.DB, vaultId));
  });
}
