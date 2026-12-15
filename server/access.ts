import type { SharedCard, VaultShare } from '../src/sync/protocol';
import type { Database } from './db';

/**
 * Who can do what with a card. A person reaches a card through its vault (owner, editor or
 * viewer), or through a share of that one card (to them, or to a vault they belong to).
 *
 * - read: see it
 * - comment: also comment on it (vault viewers, and shares with comment access)
 * - write: also edit it (vault owners and editors, and shares with edit access)
 *
 * A card shared with a vault is in that vault too, so its members get no more than the vault gives them: a viewer
 * can comment on it at most, whatever the share allows.
 */
export type AccessLevel = 'read' | 'comment' | 'write';

const RANK: Record<AccessLevel, number> = { read: 1, comment: 2, write: 3 };
const SHARE_LEVEL: Record<string, AccessLevel> = { edit: 'write', comment: 'comment', view: 'read' };

export interface CardAccess {
  level: AccessLevel;
  /** True when access comes from the card's own vault. */
  member: boolean;
  /** True when the user can write in the card's own vault, which is needed to share or move it. */
  memberWrite: boolean;
}

/**
 * A member's role as the app names it, from `vault_members` row `alias`: an editor made admin is `admin` (the
 * `vault_access` view has it already).
 */
export const ROLE_SQL = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `CASE WHEN ${p}role = 'editor' AND ${p}is_admin = 1 THEN 'admin' ELSE ${p}role END`;
};

/** SQL condition on `vault_access` row `alias` for whether the user may write in that vault. */
export const CAN_WRITE_ACCESS = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `(${p}role IN ('owner', 'admin') OR (${p}role = 'editor' AND ${p}only_admins_post = 0))`;
};

/** SQL matching shares that reach `?` (the user, bound twice): directly, or through a vault they belong to. */
export const SHARED_WITH = `((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))`;

/** SQL matching shares that let `?` (the user, bound twice) edit: directly, or through a vault they can edit. */
export const EDITABLE_SHARE = `(s.role = 'edit' AND ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ? AND ${CAN_WRITE_ACCESS()}))))`;

/** SQL for a share's role as it reaches `?` (the user): edit through a vault they only view is comment. */
const REACHING_ROLE = `CASE WHEN s.role = 'edit' AND s.target_type = 'vault' AND NOT EXISTS (SELECT 1 FROM vault_access vm WHERE vm.vault_id = s.target_id AND vm.user_id = ? AND ${CAN_WRITE_ACCESS('vm')}) THEN 'comment' ELSE s.role END`;

export async function cardAccess(db: Database, userId: string, cardId: string): Promise<CardAccess | null> {
  const [member, shares] = await Promise.all([
    db
      .prepare(`SELECT ${CAN_WRITE_ACCESS('m')} AS can_write FROM cards c JOIN vault_access m ON m.vault_id = c.vault_id AND m.user_id = ? WHERE c.id = ?`)
      .bind(userId, cardId)
      .first<{ can_write: number }>(),
    db
      .prepare(`SELECT ${REACHING_ROLE} AS role FROM card_shares s WHERE s.card_id = ? AND ${SHARED_WITH}`)
      .bind(userId, cardId, userId, userId)
      .all<{ role: string }>(),
  ]);
  // Every member may comment; those who may post may write too.
  let best: AccessLevel | null = member ? (member.can_write ? 'write' : 'comment') : null;
  for (const { role } of shares.results) {
    const level = SHARE_LEVEL[role];
    if (!best || RANK[level] > RANK[best]) best = level;
  }
  return best ? { level: best, member: !!member, memberWrite: !!member?.can_write } : null;
}

export const allows = (access: CardAccess | null, need: AccessLevel) => !!access && RANK[access.level] >= RANK[need];

/** Cards shared with everyone in a vault the user belongs to, wherever they live: theirs too, so they show in that vault. */
export async function sharedIntoVaults(db: Database, userId: string): Promise<VaultShare[]> {
  const { results } = await db
    .prepare(
      `SELECT s.card_id, s.target_id AS vault_id FROM card_shares s
       WHERE s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
       ORDER BY s.card_id, s.target_id`,
    )
    .bind(userId)
    .all<VaultShare>();
  return results;
}

/** Cards shared with the user outside their own vaults, with the strongest role each. */
export async function sharedWith(db: Database, userId: string): Promise<SharedCard[]> {
  const { results } = await db
    .prepare(
      `SELECT s.card_id, ${REACHING_ROLE} AS role, u.name AS shared_by FROM card_shares s JOIN users u ON u.id = s.shared_by
       WHERE ${SHARED_WITH}
         AND s.card_id NOT IN (SELECT c.id FROM cards c JOIN vault_access m ON m.vault_id = c.vault_id WHERE m.user_id = ?)`,
    )
    .bind(userId, userId, userId, userId)
    .all<SharedCard>();
  const best = new Map<string, SharedCard>();
  const rank = { view: 1, comment: 2, edit: 3 };
  for (const share of results) {
    const seen = best.get(share.card_id);
    if (!seen || rank[share.role] > rank[seen.role]) best.set(share.card_id, share);
  }
  return [...best.values()];
}

/** Whether a card's own vault is encrypted: its words then never reach the server readable. */
export async function inEncryptedVault(db: Database, cardId: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS yes FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = ? AND v.encryption IS NOT NULL`).bind(cardId).first());
}

/** SQL listing the vaults `?` (the user) can change: as their owner, admin, or an editor when posting isn't admin-only. */
export const EDITABLE_VAULTS = `SELECT vault_id FROM vault_access WHERE user_id = ? AND ${CAN_WRITE_ACCESS()}`;

/** A vault this account can change (as its owner, admin, or editor when posting isn't admin-only), with its privacy flags; null otherwise. */
export async function writableVault(
  db: Database,
  vaultId: string,
  userId: string,
): Promise<{ encrypted: boolean; pinned: boolean; cloudTranslate: boolean; photoOcr: boolean } | null> {
  const row = await db
    .prepare(`SELECT v.encryption, v.lock, v.cloud_translate, v.photo_ocr FROM vaults v JOIN vault_access m ON m.vault_id = v.id WHERE v.id = ? AND m.user_id = ? AND ${CAN_WRITE_ACCESS('m')}`)
    .bind(vaultId, userId)
    .first<{ encryption: string | null; lock: string; cloud_translate: number; photo_ocr: number }>();
  if (!row) return null;
  const encrypted = !!row.encryption;
  return {
    encrypted,
    pinned: row.lock === 'pin',
    cloudTranslate: !encrypted && row.cloud_translate !== 0,
    photoOcr: !encrypted && row.photo_ocr !== 0,
  };
}
