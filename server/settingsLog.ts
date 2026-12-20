import type { Hono } from 'hono';
import type { Vault } from '../src/domain/types';
import type { AppEnv, Database } from './db';
import type { SettingsChange, SettingsScope } from '../src/domain/settingsChanges';

/** Where a settings change was made: who made it, and the AI app it came through, if any. */
export interface Actor {
  id: string;
  via?: string | null;
}

export type { SettingsChange, SettingsScope };

interface Entry {
  scope: SettingsScope;
  vaultId: string | null;
  userId: string;
  field: string;
  before: unknown;
  after: unknown;
}

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Keeps the changes that changed something. */
export async function logSettings(db: Database, actor: Actor, at: number, entries: Entry[]): Promise<void> {
  const real = entries.filter((e) => !same(e.before, e.after));
  if (!real.length) return;
  await db.batch(
    real.map((e) =>
      db
        .prepare(`INSERT INTO settings_changes (id, at, scope, vault_id, user_id, actor_id, via, field, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), at, e.scope, e.vaultId, e.userId, actor.id, actor.via ?? null, e.field, json(e.before), json(e.after)),
    ),
  );
}

const CHAT_FIELDS = ['description', 'defaultLayout', 'onlyAdminsPost', 'onlyAdminsPin', 'slowModeSeconds', 'autoDeleteSeconds', 'archiveDoneDays', 'sharePlaces'] as const;

/**
 * What a change to a space changed, as `updateVault` left it: the space's own settings (its name, rules, AI access,
 * lock and encryption, by its owner) for everyone in it, and the member's own (notifications, pinning, their lock).
 * A PIN or key is said only as there or not.
 */
export function vaultChanges(userId: string, before: Vault, after: Vault): Entry[] {
  const owner = before.owner_id === userId;
  const space = (field: string, b: unknown, a: unknown): Entry => ({ scope: 'space', vaultId: before.id, userId, field, before: b, after: a });
  const mine = (field: string, b: unknown, a: unknown): Entry => ({ scope: 'member', vaultId: before.id, userId, field, before: b, after: a });
  const out: Entry[] = [space('name', before.name, after.name)];
  for (const f of CHAT_FIELDS) out.push(space(f, before.chat?.[f] ?? null, after.chat?.[f] ?? null));
  if (owner) {
    out.push(space('ai_access', before.ai_access_override ?? 'default', after.ai_access_override ?? 'default'));
    out.push(space('cloud_translate', before.cloud_translate !== false, after.cloud_translate !== false));
    out.push(space('photo_ocr', before.photo_ocr !== false, after.photo_ocr !== false));
    out.push(space('private', before.lock === 'pin', after.lock === 'pin'));
    out.push(space('encrypted', !!before.encryption, !!after.encryption));
    out.push(space('members_need_pin', !!before.members_need_pin, !!after.members_need_pin));
    // A timed AI session ended by encrypting the space or making it private: in the owner's own history only.
    const session = (v: Vault) => (v.ai_temp_access && v.ai_access_until ? { access: v.ai_temp_access, until: v.ai_access_until } : null);
    if (session(before) && !session(after)) out.push(mine('ai_session', session(before), null));
  } else {
    out.push(mine('own_pin', before.lock === 'pin', after.lock === 'pin'));
  }
  out.push(mine('hidden', !!before.hidden, !!after.hidden));
  out.push(mine('notify', before.notify ?? null, after.notify ?? null));
  out.push(mine('pinned', !!before.pinned_at, !!after.pinned_at));
  out.push(mine('archived', !!before.archived_at, !!after.archived_at));
  return out;
}

/** A person's place in a space, given, changed or ended, for everyone in it. */
export const peopleChange = (vaultId: string, actorId: string, who: string, before: string | null, after: string | null): Entry => ({
  scope: 'space',
  vaultId,
  userId: actorId,
  field: 'member',
  before: before && { who, role: before },
  after: after && { who, role: after },
});

/** An account's own setting. */
export const accountChange = (userId: string, field: string, before: unknown, after: unknown): Entry => ({ scope: 'account', vaultId: null, userId, field, before, after });

/** The History's settings changes: a space's (for its members) with this member's own there, or all of this account's. */
export function settingsLogRoutes(app: Hono<AppEnv>) {
  app.get('/settings-history', async (c) => {
    const me = c.get('user').id;
    const vaultId = c.req.query('vault');
    const cols = `s.id, s.at, s.scope, s.vault_id, v.name AS vault_name,
      CASE
        WHEN s.user_id = ? THEN s.user_id
        WHEN s.scope = 'space' AND mu.user_id IS NULL THEN 'former'
        ELSE COALESCE(mu.alias_id, s.user_id)
      END AS user_id,
      CASE
        WHEN s.actor_id = ? THEN s.actor_id
        WHEN s.scope = 'space' AND ma.user_id IS NULL THEN 'former'
        ELSE COALESCE(ma.alias_id, s.actor_id)
      END AS actor_id,
      CASE
        WHEN s.actor_id = ? THEN COALESCE(ma.alias, u.name)
        WHEN s.scope = 'space' AND ma.user_id IS NULL THEN 'Former member'
        ELSE COALESCE(ma.alias, u.name)
      END AS actor_name,
      s.via, s.field, s.before, s.after`;
    const from = `FROM settings_changes s
      LEFT JOIN vaults v ON v.id = s.vault_id
      LEFT JOIN users u ON u.id = s.actor_id
      LEFT JOIN vault_members ma ON ma.vault_id = s.vault_id AND ma.user_id = s.actor_id
      LEFT JOIN vault_members mu ON mu.vault_id = s.vault_id AND mu.user_id = s.user_id`;
    const member = `SELECT 1 FROM vault_access m WHERE m.vault_id = s.vault_id AND m.user_id = ?`;
    // Never leak hidden spaces' history in the global settings-history feed; also drop member-scoped rows for vaults the user left.
    const notHidden = `NOT EXISTS (SELECT 1 FROM vault_members hm WHERE hm.vault_id = s.vault_id AND hm.user_id = ? AND ((hm.role = 'owner' AND v.hidden = 1) OR (hm.role != 'owner' AND hm.hidden = 1)))`;
    const { results } = vaultId
      ? await c.env.DB.prepare(
          `SELECT ${cols} ${from}
           WHERE s.vault_id = ? AND EXISTS (${member})
             AND (s.scope = 'space' OR (s.scope = 'member' AND s.user_id = ?))
           ORDER BY s.at DESC LIMIT 300`,
        )
          .bind(me, me, me, vaultId, me, me)
          .all<Record<string, unknown>>()
      : await c.env.DB.prepare(
          `SELECT ${cols} ${from}
           WHERE ((s.scope = 'space' AND EXISTS (${member}))
                  OR (s.scope = 'member' AND s.user_id = ? AND EXISTS (${member}))
                  OR (s.scope = 'account' AND s.user_id = ?))
             AND (s.vault_id IS NULL OR ${notHidden})
           ORDER BY s.at DESC LIMIT 300`,
        )
          .bind(me, me, me, me, me, me, me, me)
          .all<Record<string, unknown>>();
    const parse = (v: unknown) => (typeof v === 'string' ? (JSON.parse(v) as unknown) : null);
    return c.json({ changes: results.map((r) => ({ ...r, before: parse(r.before), after: parse(r.after) }) as SettingsChange) });
  });
}

