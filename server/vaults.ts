import { parseChatFolders, parseStoredChatFolders } from '../src/domain/chatFolders';
import type { VaultChatSettings, VaultRole } from '../src/domain/chatSettings';
import { parseVaultChatSettings } from '../src/domain/chatSettings';
import type { LockedDisplay } from '../src/domain/lockedDisplay';
import { parseLockedDisplay } from '../src/domain/lockedDisplay';
import type { VaultNotify } from '../src/domain/notifications';
import { parseNotifyMode, parseVaultNotify } from '../src/domain/notifications';
import type { VaultPin } from '../src/domain/pin';
import type { AnyEncryption, MemberKey, VaultEncryption } from '../src/crypto/vaultKeys';
import { AI_SESSION_DURATIONS, AI_SESSION_MAX_MS, type TempAiAccess } from '../src/domain/privacyTiers';
import type { AiAccess, AiAccessSetting, CardRecord, Vault } from '../src/domain/types';
import { MAX_PAYLOAD_BYTES } from '../src/sync/protocol';
import type { Context, Hono } from 'hono';
import { ROLE_SQL } from './access';
import { jsonColumn, type AppEnv, type Database } from './db';
import { PHOTOS_CHANGED } from './photoVersions';
import { unshare } from './shares';
import { notifyVaultMembers, wakeUsers } from './live';
import { syncReminders } from './reminders';
import type { GoogleFetch } from './drive';
import { driveConfigFor, runDriveDeletions } from './driveDeletions';
import { accountChange, logSettings, vaultChanges, type Actor } from './settingsLog';
import type { ChatFolder } from '../src/domain/chatFolders';
import type { NotifyMode } from '../src/domain/notifications';

interface VaultRow extends Omit<Vault, 'pin' | 'hidden' | 'locked_display' | 'encryption' | 'members_need_pin' | 'withheld' | 'waiting' | 'ai_access_override' | 'ai_temp_access' | 'ai_access_until' | 'cloud_translate' | 'photo_ocr' | 'notify' | 'chat' | 'pinned_at' | 'archived_at' | 'my_alias' | 'my_alias_id'> {
  ai_access_override: AiAccess | null;
  ai_temp_access: TempAiAccess | null;
  ai_access_until: number | null;
  cloud_translate: number;
  photo_ocr: number;
  encryption: string | null;
  member_key: string | null;
  key_grant: string | null;
  notify: string | null;
  chat_settings: string | null;
  locked_display: string | null;
  pinned_at: number | null;
  archived_at: number | null;
  my_alias: string | null;
  my_alias_id: string | null;
  waiting: number;
  role: VaultRole;
  members: number;
  pin_salt: string | null;
  pin_hash: string | null;
  pin_iterations: number | null;
  hidden: number;
  members_need_pin: number;
  withheld: number;
}

/**
 * A vault as one member sees it. Its lock is theirs: the owner's lock/encryption is on the vault;
 * anyone else's is on their membership, as is whether it hides the vault.
 */
const mine = (column: string) => `CASE WHEN m.role = 'owner' THEN v.${column} ELSE m.${column} END AS ${column}`;
/**
 * A member the server sends nothing in the vault yet (as `vault_access` reads it): without the PIN its owner asks
 * for, or, in an encrypted vault, not let in by the owner.
 */
const WITHHELD = `(m.role != 'owner' AND ((v.members_need_pin = 1 AND m.pin_hash IS NULL) OR (v.encryption IS NOT NULL AND m.key_grant IS NULL)))`;
const COLUMNS = `v.id, v.name, v.owner_id,
  CASE
    WHEN v.encryption IS NOT NULL THEN 'off'
    WHEN v.lock != 'none' THEN COALESCE(v.ai_access_override, 'off')
    ELSE COALESCE(v.ai_access_override, o.ai_default_access)
  END AS ai_access,
  CASE WHEN v.encryption IS NOT NULL THEN NULL ELSE v.ai_access_override END AS ai_access_override,
  CASE WHEN v.encryption IS NULL AND m.role = 'owner' THEN v.ai_temp_access ELSE NULL END AS ai_temp_access,
  CASE WHEN v.encryption IS NULL AND m.role = 'owner' THEN v.ai_access_until ELSE NULL END AS ai_access_until,
  CASE WHEN v.encryption IS NOT NULL THEN 0 ELSE v.cloud_translate END AS cloud_translate,
  CASE WHEN v.encryption IS NOT NULL THEN 0 ELSE v.photo_ocr END AS photo_ocr,
  v.created_at, v.encryption, v.members_need_pin, v.chat_settings,
  ${ROLE_SQL('m')} AS role,
  m.encryption AS member_key, m.key_grant, m.notify, m.pinned_at, m.archived_at, m.alias AS my_alias, m.alias_id AS my_alias_id,
  CASE WHEN m.role = 'owner' THEN v.lock WHEN ${WITHHELD} THEN 'none' WHEN m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL THEN 'pin' ELSE 'none' END AS lock,
  ${['pin_salt', 'pin_hash', 'pin_iterations', 'hidden', 'locked_display'].map(mine).join(', ')},
  ${WITHHELD} AS withheld,
  (CASE WHEN m.role = 'owner' AND v.encryption IS NOT NULL
    THEN (SELECT COUNT(*) FROM vault_members x WHERE x.vault_id = v.id AND x.encryption IS NOT NULL AND x.key_grant IS NULL) ELSE 0 END) AS waiting,
  (SELECT COUNT(*) FROM vault_members x WHERE x.vault_id = v.id) AS members`;

/** The owner gets the vault's own encryption; anyone else only their own copy of its key, never the owner's. */
function encryptionFor(row: VaultRow): AnyEncryption | null {
  if (!row.encryption) return null;
  if (row.role === 'owner') return JSON.parse(row.encryption) as VaultEncryption;
  const own = row.member_key ? (JSON.parse(row.member_key) as Omit<MemberKey, 'grant'>) : null;
  return { version: 1, member: own && { ...own, grant: row.key_grant } };
}

/** `now` (ms) decides whether the owner's timed AI session is still running: an ended one isn't sent. */
function toVault(row: VaultRow, now: number): Vault {
  const { pin_salt, pin_hash, pin_iterations, hidden, locked_display: rawLockedDisplay, encryption: _e, member_key: _k, key_grant: _g, notify: rawNotify, chat_settings: rawChat, pinned_at, archived_at, my_alias, my_alias_id, members_need_pin, withheld, waiting, ai_temp_access, ai_access_until, cloud_translate, photo_ocr, ...rest } = row;
  // Someone the server sends nothing in it has nothing to lock, and nothing to hide.
  const encryption = encryptionFor(row);
  const pin = !encryption && pin_salt && pin_hash && pin_iterations ? { salt: pin_salt, hash: pin_hash, iterations: pin_iterations } : null;
  const hasLock = !!(pin || encryption);
  const notify = jsonColumn(rawNotify, parseVaultNotify);
  const chat = jsonColumn(rawChat, parseVaultChatSettings);
  const locked_display = hasLock && !withheld ? jsonColumn(rawLockedDisplay, parseLockedDisplay) : null;
  const hasTempAi = !encryption && (ai_temp_access === 'read' || ai_temp_access === 'write') && typeof ai_access_until === 'number' && ai_access_until > now;
  return {
    ...rest,
    pin,
    hidden: hasLock && !!hidden && !withheld,
    ...(locked_display ? { locked_display } : {}),
    encryption,
    cloud_translate: !encryption && cloud_translate !== 0,
    photo_ocr: !encryption && photo_ocr !== 0,
    ...(hasTempAi ? { ai_temp_access, ai_access_until } : {}),
    members_need_pin: !!members_need_pin,
    withheld: !!withheld,
    ...(waiting ? { waiting } : {}),
    ...(notify ? { notify } : {}),
    ...(chat ? { chat } : {}),
    ...(pinned_at ? { pinned_at } : {}),
    ...(archived_at ? { archived_at } : {}),
    ...(my_alias ? { my_alias } : {}),
    ...(my_alias_id ? { my_alias_id } : {}),
  };
}

export const defaultVaultId = (userId: string) => `vault-${userId}`;
/** Every account's diary: a vault like any other, made at the first sign-in. Unlike the default vault it can take a PIN. */
export const diaryVaultId = (userId: string) => `diary-${userId}`;
/** Every account's Quick notes: a vault like any other, made at sign-in, for what's written outside any one (the web's `quickNotesId`). */
export const quickNotesVaultId = (userId: string) => `notes-${userId}`;
/** Built-in bug/feedback Reports space: receives server-pushed report cards, so it cannot be locked or encrypted. */
export const reportsVaultId = (userId: string) => `reports-${userId}`;

/** Attaches the other member's display identity (`peer`) on 2-member shared spaces for sidebar/header avatars. */
async function attachPeers(db: Database, userId: string, vaults: Vault[]): Promise<Vault[]> {
  const twoMemberIds = vaults.filter((v) => v.members === 2).map((v) => v.id);
  if (!twoMemberIds.length) return vaults;
  const { results } = await db
    .prepare(
      `SELECT m.vault_id, m.user_id, m.alias, m.alias_id, u.name, COALESCE(u.avatar, u.picture) AS picture
       FROM vault_members m JOIN users u ON u.id = m.user_id
       WHERE m.vault_id IN (SELECT value FROM json_each(?)) AND m.user_id != ?`,
    )
    .bind(JSON.stringify(twoMemberIds), userId)
    .all<{ vault_id: string; user_id: string; alias: string | null; alias_id: string | null; name: string; picture: string | null }>();
  const peerByVault = new Map<string, NonNullable<Vault['peer']>>();
  for (const r of results) {
    const anonymous = !!r.alias;
    peerByVault.set(r.vault_id, {
      id: anonymous && r.alias_id ? r.alias_id : r.user_id,
      name: anonymous ? r.alias! : r.name,
      picture: anonymous ? null : r.picture,
      ...(anonymous ? { anonymous: true } : {}),
    });
  }
  return vaults.map((v) => (peerByVault.has(v.id) ? { ...v, peer: peerByVault.get(v.id) } : v));
}

export async function listVaults(db: Database, userId: string, now = Date.now()): Promise<Vault[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM vaults v JOIN vault_members m ON m.vault_id = v.id JOIN users o ON o.id = v.owner_id WHERE m.user_id = ? ORDER BY v.created_at, v.id`)
    .bind(userId)
    .all<VaultRow>();
  return attachPeers(db, userId, results.map((row) => toVault(row, now)));
}

/** One vault as `userId` sees it, or null if they are not a member. */
export async function getVault(db: Database, userId: string, id: string, now = Date.now()): Promise<Vault | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM vaults v JOIN vault_members m ON m.vault_id = v.id JOIN users o ON o.id = v.owner_id WHERE m.user_id = ? AND v.id = ?`)
    .bind(userId, id)
    .first<VaultRow>();
  if (!row) return null;
  const [vault] = await attachPeers(db, userId, [toVault(row, now)]);
  return vault;
}

export async function getAiDefaultAccess(db: Database, userId: string): Promise<AiAccess> {
  const row = await db.prepare(`SELECT ai_default_access FROM users WHERE id = ?`).bind(userId).first<{ ai_default_access: AiAccess }>();
  return row?.ai_default_access ?? 'write';
}

/** The account's default for its shared spaces' notifications, kept in its settings history. */
export async function setNotifyDefault(db: Database, userId: string, mode: NotifyMode, actor: Actor, at: number): Promise<void> {
  const row = await db.prepare(`SELECT notify_default FROM users WHERE id = ?`).bind(userId).first<{ notify_default: string | null }>();
  await db.prepare(`UPDATE users SET notify_default = ? WHERE id = ?`).bind(mode === 'all' ? null : mode, userId).run();
  await logSettings(db, actor, at, [accountChange(userId, 'notify_default', row?.notify_default ?? 'all', mode)]);
  await wakeUsers(db, [userId]);
}

/** The account's folders of spaces, kept in its settings history. */
export async function getChatFolders(db: Database, userId: string): Promise<ChatFolder[]> {
  const row = await db.prepare(`SELECT chat_folders FROM users WHERE id = ?`).bind(userId).first<{ chat_folders: string | null }>();
  return jsonColumn(row?.chat_folders, parseStoredChatFolders) ?? [];
}

export async function setChatFolders(db: Database, userId: string, folders: ChatFolder[], actor: Actor, at: number): Promise<void> {
  const row = await db.prepare(`SELECT chat_folders FROM users WHERE id = ?`).bind(userId).first<{ chat_folders: string | null }>();
  await db.prepare(`UPDATE users SET chat_folders = ? WHERE id = ?`).bind(folders.length ? JSON.stringify(folders) : null, userId).run();
  await logSettings(db, actor, at, [accountChange(userId, 'folders', jsonColumn(row?.chat_folders, parseStoredChatFolders) ?? [], folders)]);
  await wakeUsers(db, [userId]);
}

/** Updates the account's default AI access for all open vaults without an explicit override, and returns the updated vaults. */
export async function setAiDefaultAccess(db: Database, userId: string, access: AiAccess, actor: Actor = { id: userId }, at = Date.now()): Promise<Vault[]> {
  const before = await getAiDefaultAccess(db, userId);
  await logSettings(db, actor, at, [accountChange(userId, 'ai_default', before, access)]);
  await db.batch([
    db.prepare(`UPDATE users SET ai_default_access = ? WHERE id = ?`).bind(access, userId),
    db
      .prepare(`UPDATE vaults SET ai_access = ? WHERE owner_id = ? AND lock = 'none' AND encryption IS NULL AND ai_access_override IS NULL`)
      .bind(access, userId),
  ]);
  return listVaults(db, userId);
}

export interface VaultInput {
  /** Optional client-generated ID (for offline vault creation). */
  id?: string;
  name: string;
  pin: VaultPin | null;
  hidden: boolean;
  locked_display?: LockedDisplay | null;
  /** The wrapped vault key, if the vault is end-to-end encrypted, or a member's own copy. Opaque to the server. */
  encryption?: AnyEncryption | null;
  ai_access?: AiAccessSetting;
  cloud_translate?: boolean;
  photo_ocr?: boolean;
  members_need_pin?: boolean;
  /** What a device set on a vault it made offline, before the vault reached the server. */
  notify?: VaultNotify | null;
  chat?: VaultChatSettings | null;
  pinned_at?: number | null;
  archived_at?: number | null;
}

const CLIENT_VAULT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RESERVED_VAULT_PREFIXES = ['vault-', 'diary-', 'notes-', 'reports-'] as const;

export async function createVault(db: Database, userId: string, input: VaultInput, now: number): Promise<Vault | { error: 'conflict' }> {
  const id = input.id ?? crypto.randomUUID();
  if (input.id) {
    const existing = await db.prepare(`SELECT owner_id FROM vaults WHERE id = ?`).bind(id).first<{ owner_id: string }>();
    if (existing) {
      if (existing.owner_id !== userId) return { error: 'conflict' };
      const own = await getVault(db, userId, id);
      if (own) return own;
    }
  }
  const { name } = input;
  // A new vault is its maker's: only the owner's kind of encryption makes sense in it.
  // E2EE vaults unlock via Argon2id key unwrap and never store a weaker PBKDF2 PIN hash alongside it.
  const encryption = input.encryption && !('member' in input.encryption) ? JSON.stringify(input.encryption) : null;
  const pin = encryption ? null : input.pin;
  const hasLock = !!(pin || encryption);
  const override = !encryption && input.ai_access && input.ai_access !== 'default' ? input.ai_access : null;
  const aiAccess: AiAccess = encryption ? 'off' : override ?? (hasLock ? 'off' : await getAiDefaultAccess(db, userId));
  const membersNeedPin = pin && !encryption && input.members_need_pin ? 1 : 0;
  const lockedDisplay = hasLock && input.locked_display ? JSON.stringify(input.locked_display) : null;
  const cloudTranslate = encryption ? 0 : input.cloud_translate === false ? 0 : 1;
  const photoOcr = encryption ? 0 : input.photo_ocr === false ? 0 : 1;
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO vaults (id, owner_id, name, lock, ai_access, ai_access_override, created_at, pin_salt, pin_hash, pin_iterations, hidden, locked_display, encryption, members_need_pin, chat_settings, only_admins_post, cloud_translate, photo_ocr) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          userId,
          name,
          hasLock ? 'pin' : 'none',
          aiAccess,
          override,
          now,
          pin?.salt ?? null,
          pin?.hash ?? null,
          pin?.iterations ?? null,
          hasLock && input.hidden ? 1 : 0,
          lockedDisplay,
          encryption,
          membersNeedPin,
          input.chat ? JSON.stringify(input.chat) : null,
          input.chat?.onlyAdminsPost ? 1 : 0,
          cloudTranslate,
          photoOcr,
        ),
      db
        .prepare(`INSERT INTO vault_members (vault_id, user_id, role, notify, pinned_at, archived_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
        .bind(id, userId, input.notify ? JSON.stringify(input.notify) : null, input.pinned_at ?? null, input.archived_at ?? null),
    ]);
  } catch (err) {
    if (input.id && (String(err).includes('UNIQUE') || String(err).includes('SQLITE_CONSTRAINT'))) {
      const existing = await db.prepare(`SELECT owner_id FROM vaults WHERE id = ?`).bind(id).first<{ owner_id: string }>();
      if (existing) {
        if (existing.owner_id !== userId) return { error: 'conflict' };
        const own = await getVault(db, userId, id);
        if (own) return own;
      }
    }
    throw err;
  }
  return (await getVault(db, userId, id))!;
}

export type VaultUpdate = Partial<VaultInput>;

export type UpdateResult =
  | { vault: Vault }
  | { error: 'not_found' | 'default_vault' | 'private_ai' | 'needs_key' | 'encrypted_open' | 'not_owner' | 'sealed_cards_remain' };

/** Serializes the effective `locked_display` JSON for a vault/member lock update. */
function serializeLockedDisplay(
  hasLock: boolean,
  current: LockedDisplay | null | undefined,
  next: LockedDisplay | null | undefined,
): string | null {
  if (!hasLock) return null;
  if (next === undefined) return current ? JSON.stringify(current) : null;
  return next ? JSON.stringify(next) : null;
}

/** The vault key sealed for a member's key pair, after a change to their own lock. */
function grantKept(had: MemberKey | null, kept: Omit<MemberKey, 'grant'> | null, offered: MemberKey | null): string | null {
  // Not let in yet (whatever they send), or no PIN left to hold it.
  if (!had?.grant || !kept) return null;
  // Let in, and sealed the key to a new key pair themselves.
  if (offered?.grant) return offered.grant;
  // The same key pair keeps what the owner gave it; a new one without the key (a forgotten PIN) asks again.
  return kept.public === had.public ? had.grant : null;
}

/**
 * A member's own lock & notifications, plus room name & chat settings if they are an admin.
 */
async function updateOwnLock(db: Database, userId: string, current: Vault, update: VaultUpdate): Promise<UpdateResult> {
  const isAdmin = current.role === 'admin' && !current.withheld;
  const { pin: newPin, hidden: newHidden, locked_display: newLockedDisplay, encryption: newCopy, notify: newNotify, pinned_at: newPinnedAt, archived_at: newArchivedAt, name: newName, chat: newChat, ...rest } = update;
  if (Object.values(rest).some((v) => v !== undefined)) return { error: 'not_owner' };
  if (!isAdmin && (newName !== undefined || newChat !== undefined)) return { error: 'not_owner' };
  const sealedVault = !!current.encryption;
  const offered = newCopy && 'member' in newCopy && newCopy.member ? newCopy.member : null;
  if (newCopy !== undefined && (!sealedVault || !offered)) return { error: 'not_owner' };
  if (sealedVault && newPin && !offered) return { error: 'needs_key' };
  const rawPin = newPin === undefined ? current.pin : newPin;
  const had = (current.encryption && 'member' in current.encryption && current.encryption.member) || null;
  // In an E2EE vault, the member's lock is held by their Argon2id-wrapped keypair (no PBKDF2 hash stored).
  const kept = offered ?? (newPin === null ? null : had);
  const pin = sealedVault ? null : rawPin;
  const hasLock = !!(pin || kept);
  const hidden = hasLock && (newHidden ?? current.hidden);
  const lockedDisplay = serializeLockedDisplay(hasLock, current.locked_display, newLockedDisplay);
  const grant = grantKept(had, kept, offered);
  const copy = kept ? JSON.stringify({ kdf: kept.kdf, wrapped: kept.wrapped, public: kept.public }) : null;
  const notifyJson = newNotify === undefined ? (current.notify ? JSON.stringify(current.notify) : null) : newNotify ? JSON.stringify(newNotify) : null;
  const pinnedAt = newPinnedAt === undefined ? (current.pinned_at ?? null) : newPinnedAt;
  const archivedAt = newArchivedAt === undefined ? (current.archived_at ?? null) : newArchivedAt;
  const stmts = [
    db
      .prepare(`UPDATE vault_members SET pin_salt = ?, pin_hash = ?, pin_iterations = ?, hidden = ?, locked_display = ?, encryption = ?, key_grant = ?, notify = ?, pinned_at = ?, archived_at = ? WHERE vault_id = ? AND user_id = ?`)
      .bind(pin?.salt ?? null, pin?.hash ?? null, pin?.iterations ?? null, hidden ? 1 : 0, lockedDisplay, copy, grant, notifyJson, pinnedAt, archivedAt, current.id, userId),
  ];
  const newlyRestricted = (hasLock && !current.pin && !had) || (hidden && !current.hidden);
  if (newlyRestricted) {
    stmts.push(db.prepare(`DELETE FROM feed_briefings WHERE user_id = ?`).bind(userId));
  }
  const personalVisibilityChanged = hasLock !== !!(current.pin || had) || hidden !== !!current.hidden;
  if (personalVisibilityChanged) {
    stmts.push(db.prepare(`UPDATE feed_taste_profiles SET last_auto_digest_seq = 0 WHERE user_id = ?`).bind(userId));
  }
  let adminUpdatedVault = false;
  if (isAdmin && (newName !== undefined || newChat !== undefined)) {
    const chat = newChat === undefined ? (current.chat ?? null) : keepTelegram(newChat, current.chat);
    const prevSensitive = JSON.stringify(current.chat?.feed?.sensitiveSources ?? []);
    const nextSensitive = JSON.stringify(chat?.feed?.sensitiveSources ?? []);
    const sensitiveChanged = prevSensitive !== nextSensitive;
    if (sensitiveChanged) {
      stmts.push(
        db
          .prepare(`DELETE FROM feed_briefings WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)`)
          .bind(current.id, current.id),
      );
    }
    if (sensitiveChanged || (current.chat?.feed?.summaryLang ?? '') !== (chat?.feed?.summaryLang ?? '')) {
      stmts.push(
        db
          .prepare(
            `UPDATE feed_taste_profiles SET last_auto_digest_seq = 0
             WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)`,
          )
          .bind(current.id, current.id),
      );
    }
    stmts.push(
      db
        .prepare(`UPDATE vaults SET name = ?, chat_settings = ?, only_admins_post = ? WHERE id = ?`)
        .bind(newName ?? current.name, chat ? JSON.stringify(chat) : null, chat?.onlyAdminsPost ? 1 : 0, current.id),
    );
    adminUpdatedVault = true;
  }
  await db.batch(stmts);
  if (adminUpdatedVault) await notifyVaultMembers(db, [current.id]);
  else await wakeUsers(db, [userId]);
  return { vault: (await getVault(db, userId, current.id))! };
}

/**
 * The owner changes a vault; anyone else in it, only their own lock. A private vault never has AI access. Each
 * member's lock is their own; in an encrypted vault, so is their copy of its key, which the owner gives them.
 */
export async function updateVault(db: Database, userId: string, id: string, update: VaultUpdate, actor: Actor = { id: userId }, at = Date.now()): Promise<UpdateResult> {
  const current = await getVault(db, userId, id, at);
  if (!current) return { error: 'not_found' };
  const result = await changeVault(db, userId, current, update, at);
  // What changed, kept for the History (settings_changes), whoever made it and through whatever.
  if ('vault' in result) await logSettings(db, actor, at, vaultChanges(userId, current, result.vault));
  return result;
}

async function changeVault(db: Database, userId: string, current: Vault, update: VaultUpdate, at: number): Promise<UpdateResult> {
  const id = current.id;
  if (current.owner_id !== userId) return updateOwnLock(db, userId, current, update);
  if ((update.pin || update.encryption) && (id === defaultVaultId(userId) || id === reportsVaultId(userId))) return { error: 'default_vault' };
  if (update.encryption && 'member' in update.encryption) return { error: 'not_owner' };

  let rawPin = update.pin === undefined ? current.pin : update.pin;
  const encryption = update.encryption === undefined ? (current.encryption ?? null) : update.encryption;
  // Backwards-compat: if an older client turns off encryption with `{ encryption: null }` without specifying `pin`,
  // preserve any legacy DB `pin_hash` so their PIN lock is not silently dropped.
  if (update.encryption === null && current.encryption && update.pin === undefined && !rawPin) {
    const legacy = await db
      .prepare(`SELECT pin_salt, pin_hash, pin_iterations FROM vaults WHERE id = ?`)
      .bind(id)
      .first<{ pin_salt: string | null; pin_hash: string | null; pin_iterations: number | null }>();
    if (legacy?.pin_salt && legacy.pin_hash && legacy.pin_iterations) {
      rawPin = { salt: legacy.pin_salt, hash: legacy.pin_hash, iterations: legacy.pin_iterations };
    }
  }
  // Dropping the PIN of an encrypted vault must say the encryption goes too, after the device decrypted its cards.
  if (update.pin === null && encryption && update.encryption === undefined) return { error: 'encrypted_open' };
  // Never clear the vault's encryption key while any card or pending scheduled message on the server is still ciphertext (`e1:`).
  const disablingEncryption = !encryption && !!current.encryption;
  if (disablingEncryption) {
    const remaining = await db
      .prepare(
        `SELECT 1 AS yes FROM cards WHERE vault_id = ? AND payload GLOB 'e1:*'
         UNION ALL
         SELECT 1 AS yes FROM scheduled_cards WHERE vault_id = ? AND sent_at IS NULL AND payload GLOB 'e1:*'
         LIMIT 1`,
      )
      .bind(id, id)
      .first();
    if (remaining) return { error: 'sealed_cards_remain' };
  }
  // E2EE vaults unlock via Argon2id key unwrap and never store a weaker PBKDF2 PIN hash alongside it.
  const pin = encryption ? null : rawPin;
  const hasLock = !!(pin || encryption);
  // End-to-end encrypted vaults are unreadable by the server and can never give AI access.
  if (encryption && update.ai_access && update.ai_access !== 'off' && update.ai_access !== 'default') return { error: 'private_ai' };
  const hidden = hasLock && (update.hidden ?? current.hidden);
  const lockedDisplay = serializeLockedDisplay(hasLock, current.locked_display, update.locked_display);
  const becamePrivate = current.lock !== 'pin' && hasLock;
  // Private (PIN-locked, non-encrypted) vaults default to off and do not inherit the account default,
  // but their owner may opt them into AI access explicitly. Turning a vault private resets AI access to off unless explicitly set.
  const aiOverride: AiAccess | null = encryption
    ? null
    : update.ai_access === undefined
      ? becamePrivate
        ? null
        : (current.ai_access_override ?? null)
      : update.ai_access === 'default'
        ? null
        : update.ai_access;
  const aiAccess: AiAccess = encryption ? 'off' : hasLock ? (aiOverride ?? 'off') : (aiOverride ?? (await getAiDefaultAccess(db, userId)));
  // Asking members for a PIN of their own comes with the owner's; in an encrypted vault, each has one to hold their key.
  const needPin = !!pin && !encryption && (update.members_need_pin ?? current.members_need_pin ?? false);
  // Cloud translation and photo OCR: always off while encrypted, as set, or as they were. Turning encryption off keeps
  // them off (an encrypted vault has them off) until the owner turns them on.
  const cloudFeature = (set: boolean | undefined, was: boolean | undefined) => !encryption && (set ?? was ?? true);
  const cloudTranslate = cloudFeature(update.cloud_translate, current.cloud_translate);
  const photoOcr = cloudFeature(update.photo_ocr, current.photo_ocr);
  // Encrypting a space, or making an open one private, ends its timed AI session.
  const clearTempAi = !!encryption || becamePrivate;
  const chat = update.chat === undefined ? (current.chat ?? null) : keepTelegram(update.chat, current.chat);
  const saveSql = disablingEncryption
    ? `UPDATE vaults SET name = ?, lock = ?, ai_access = ?, ai_access_override = ?, pin_salt = ?, pin_hash = ?, pin_iterations = ?, hidden = ?, locked_display = ?, encryption = ?, members_need_pin = ?, chat_settings = ?, only_admins_post = ?, cloud_translate = ?, photo_ocr = ?, ai_temp_access = CASE WHEN ? = 1 THEN NULL ELSE ai_temp_access END, ai_access_until = CASE WHEN ? = 1 THEN NULL ELSE ai_access_until END
       WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM cards WHERE vault_id = ? AND payload GLOB 'e1:*')
         AND NOT EXISTS (SELECT 1 FROM scheduled_cards WHERE vault_id = ? AND sent_at IS NULL AND payload GLOB 'e1:*')
       RETURNING id`
    : `UPDATE vaults SET name = ?, lock = ?, ai_access = ?, ai_access_override = ?, pin_salt = ?, pin_hash = ?, pin_iterations = ?, hidden = ?, locked_display = ?, encryption = ?, members_need_pin = ?, chat_settings = ?, only_admins_post = ?, cloud_translate = ?, photo_ocr = ?, ai_temp_access = CASE WHEN ? = 1 THEN NULL ELSE ai_temp_access END, ai_access_until = CASE WHEN ? = 1 THEN NULL ELSE ai_access_until END WHERE id = ?`;
  const save = db
    .prepare(saveSql)
    .bind(
      update.name ?? current.name,
      hasLock ? 'pin' : 'none',
      aiAccess,
      aiOverride,
      pin?.salt ?? null,
      pin?.hash ?? null,
      pin?.iterations ?? null,
      hidden ? 1 : 0,
      lockedDisplay,
      encryption ? JSON.stringify(encryption) : null,
      needPin ? 1 : 0,
      chat ? JSON.stringify(chat) : null,
      chat?.onlyAdminsPost ? 1 : 0,
      cloudTranslate ? 1 : 0,
      photoOcr ? 1 : 0,
      clearTempAi ? 1 : 0,
      clearTempAi ? 1 : 0,
      id,
      ...(disablingEncryption ? [id, id] : []),
    );
  // Nobody a card was shared with can read it once it's encrypted, and its shares could no longer be managed: end them.
  const ending = encryption && !current.encryption ? unshare(db, `SELECT id FROM cards WHERE vault_id = ?`, id) : [];
  // Drop server-stored translations & feed AI enrichments/briefings once encryption or cloud_translate turns off.
  const dropTranslations = (encryption && !current.encryption) || (!cloudTranslate && current.cloud_translate !== false);
  const prevSensitive = JSON.stringify(current.chat?.feed?.sensitiveSources ?? []);
  const nextSensitive = JSON.stringify(chat?.feed?.sensitiveSources ?? []);
  const sensitiveChanged = prevSensitive !== nextSensitive;
  const newlyPrivateBriefings =
    becamePrivate ||
    (hidden && !current.hidden) ||
    (needPin && !current.members_need_pin) ||
    sensitiveChanged;
  if (dropTranslations) {
    ending.push(
      db.prepare(`DELETE FROM card_translations WHERE card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(id),
      db.prepare(`DELETE FROM feed_card_ai WHERE vault_id = ? OR card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(id, id),
    );
  }
  if (dropTranslations || newlyPrivateBriefings) {
    ending.push(
      db
        .prepare(`DELETE FROM feed_briefings WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)`)
        .bind(id, id),
    );
  }
  const feedSettingsChanged =
    sensitiveChanged ||
    (current.chat?.feed?.summaryLang ?? '') !== (chat?.feed?.summaryLang ?? '') ||
    cloudTranslate !== (current.cloud_translate !== false) ||
    hasLock !== (current.lock === 'pin') ||
    hidden !== !!current.hidden ||
    !!encryption !== !!current.encryption;
  if (feedSettingsChanged) {
    ending.push(
      db
        .prepare(
          `UPDATE feed_taste_profiles SET last_auto_digest_seq = 0
           WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)`,
        )
        .bind(id, id),
    );
  }
  if (encryption && !current.encryption) {
    const escaped = id.replace(/[\\_%]/g, '\\$&');
    ending.push(
      db
        .prepare(`UPDATE drafts SET body = NULL, updated_at = MAX(updated_at + 1, ?) WHERE kind = 'comment' AND body IS NOT NULL AND key IN (SELECT id FROM cards WHERE vault_id = ?)`)
        .bind(at, id),
      db
        .prepare(
          `UPDATE drafts SET body = NULL, updated_at = MAX(updated_at + 1, ?) WHERE kind = 'journal' AND body IS NOT NULL AND (
            key LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\'
          )`,
        )
        .bind(at, `%?vault=${escaped}`, `%?vault=${escaped}&%`, `%&vault=${escaped}`, `%&vault=${escaped}&%`),
      db.prepare(`UPDATE entry_reminders SET title = '' WHERE vault_id = ? AND title != ''`).bind(id),
      db.prepare(`DELETE FROM reminders WHERE card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(id),
      db.prepare(`DELETE FROM scheduled_cards WHERE vault_id = ? AND NOT (payload GLOB 'e1:*')`).bind(id),
      db.prepare(`UPDATE space_feeds SET paused = 1, last_error = 'Paused: space is now encrypted', updated_at = ? WHERE vault_id = ?`).bind(at, id),
      // Its readable photos and files, once sealed copies replace them, aren't left in Drive's trash.
      db.prepare(`UPDATE attachments SET erase = 1 WHERE vault_id = ? AND sealed = 0`).bind(id),
      db.prepare(`DELETE FROM ptt_comments_snapshots WHERE vault_id = ?`).bind(id),
      db.prepare(`DELETE FROM feed_feedback WHERE card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(id),
    );
  }
  // Drop what AI read in its photos when encryption turns on or photo_ocr turns off.
  if ((encryption && !current.encryption) || (!photoOcr && current.photo_ocr !== false)) {
    ending.push(
      db.prepare(PHOTOS_CHANGED('vision', `SELECT id AS vault_id FROM vaults WHERE id = ?`)).bind(id),
      db.prepare(`DELETE FROM photo_vision WHERE vault_id = ?`).bind(id),
    );
  }
  // Invalidate any active guest call invite link once a space becomes private or encrypted.
  if (becamePrivate || (encryption && !current.encryption)) {
    ending.push(db.prepare(`UPDATE calls SET invite_token = NULL WHERE vault_id = ? AND invite_token IS NOT NULL`).bind(id));
  }
  // Members' copies of a key that's gone are no use; reset their hidden/locked_display too when they have no own PIN left.
  // Guard with EXISTS (vaults.encryption IS NULL) so a concurrent e1: write never leaves wiped member keys.
  const memberGuard = disablingEncryption ? ` AND EXISTS (SELECT 1 FROM vaults WHERE id = ? AND encryption IS NULL)` : '';
  const copies = disablingEncryption
    ? [
        db
          .prepare(
            `UPDATE vault_members
             SET encryption = NULL, key_grant = NULL,
                 hidden = CASE WHEN pin_hash IS NULL THEN 0 ELSE hidden END,
                 locked_display = CASE WHEN pin_hash IS NULL THEN NULL ELSE locked_display END
             WHERE vault_id = ?${memberGuard}`,
          )
          .bind(id, id),
      ]
    : [];
  const memberUpdates = [
    ...(update.notify !== undefined
      ? [
          db
            .prepare(`UPDATE vault_members SET notify = ? WHERE vault_id = ? AND user_id = ?${memberGuard}`)
            .bind(update.notify ? JSON.stringify(update.notify) : null, id, userId, ...(disablingEncryption ? [id] : [])),
        ]
      : []),
    ...(update.pinned_at !== undefined
      ? [
          db
            .prepare(`UPDATE vault_members SET pinned_at = ? WHERE vault_id = ? AND user_id = ?${memberGuard}`)
            .bind(update.pinned_at, id, userId, ...(disablingEncryption ? [id] : [])),
        ]
      : []),
    ...(update.archived_at !== undefined
      ? [
          db
            .prepare(`UPDATE vault_members SET archived_at = ? WHERE vault_id = ? AND user_id = ?${memberGuard}`)
            .bind(update.archived_at, id, userId, ...(disablingEncryption ? [id] : [])),
        ]
      : []),
  ];
  const outcomes = await db.batch<{ id: string }>([save, ...ending, ...copies, ...memberUpdates]);
  if (disablingEncryption && outcomes[0].results.length === 0) return { error: 'sealed_cards_remain' };
  const vaultLevelChanged =
    update.name !== undefined ||
    update.pin !== undefined ||
    update.encryption !== undefined ||
    update.locked_display !== undefined ||
    update.ai_access !== undefined ||
    update.cloud_translate !== undefined ||
    update.photo_ocr !== undefined ||
    update.members_need_pin !== undefined ||
    update.chat !== undefined;
  if (vaultLevelChanged) await notifyVaultMembers(db, [id]);
  else await wakeUsers(db, [userId]);
  return { vault: (await getVault(db, userId, id, at))! };
}

function isPin(value: unknown): value is VaultPin {
  const p = value as Partial<VaultPin> | null;
  return (
    !!p &&
    typeof p.salt === 'string' &&
    p.salt.length <= 200 &&
    typeof p.hash === 'string' &&
    p.hash.length <= 200 &&
    Number.isSafeInteger(p.iterations) &&
    p.iterations! >= 100_000 &&
    p.iterations! <= 10_000_000
  );
}

const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

function isValidKdf(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const k = value as Record<string, unknown>;
  return (
    k.name === 'argon2id' &&
    typeof k.salt === 'string' &&
    k.salt.length >= 4 &&
    k.salt.length <= 128 &&
    BASE64_RE.test(k.salt) &&
    Number.isSafeInteger(k.memory) &&
    (k.memory as number) >= 8_192 &&
    (k.memory as number) <= 262_144 &&
    Number.isSafeInteger(k.iterations) &&
    (k.iterations as number) >= 1 &&
    (k.iterations as number) <= 16 &&
    (k.memory as number) * (k.iterations as number) <= 524_288 &&
    Number.isSafeInteger(k.parallelism) &&
    (k.parallelism as number) >= 1 &&
    (k.parallelism as number) <= 4
  );
}

/**
 * The server can't check a wrapped key, only its shape and size: the owner's, or a member's own copy, which comes
 * with a public key and, from a member already let in who changes their PIN, the vault key sealed to it.
 */
function isEncryption(value: unknown): boolean {
  const e = value as { version?: unknown; kdf?: unknown; wrapped?: unknown; recovery?: unknown; member?: Record<string, unknown> } | null;
  if (!e || e.version !== 1 || JSON.stringify(e).length > 4000) return false;
  if (e.member !== undefined) {
    const m = e.member;
    return (
      !!m &&
      isValidKdf(m.kdf) &&
      typeof m.wrapped === 'string' &&
      m.wrapped.length > 0 &&
      typeof m.public === 'string' &&
      m.public.length > 0 &&
      (m.grant === null || m.grant === undefined || (typeof m.grant === 'string' && m.grant.length > 0))
    );
  }
  return isValidKdf(e.kdf) && typeof e.wrapped === 'string' && e.wrapped.length > 0 && typeof e.recovery === 'string' && e.recovery.length > 0;
}

/** Reads the fields of a vault create or update, or returns null if any is invalid. */
function parseVaultBody(body: Record<string, unknown> | null, allowId = false, userId?: string): VaultUpdate | null {
  if (!body) return null;
  const out: VaultUpdate = {};
  if (allowId && body.id !== undefined) {
    const isOwnQuickNotes = !!userId && body.id === quickNotesVaultId(userId);
    if (
      typeof body.id !== 'string' ||
      (!isOwnQuickNotes && (!CLIENT_VAULT_ID.test(body.id) || RESERVED_VAULT_PREFIXES.some((p) => (body.id as string).startsWith(p))))
    ) {
      return null;
    }
    out.id = body.id;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80) return null;
    out.name = body.name.trim();
  }
  if (body.pin !== undefined) {
    if (body.pin !== null && !isPin(body.pin)) return null;
    out.pin = body.pin;
  }
  if (body.ai_access !== undefined) {
    if (body.ai_access !== 'default' && body.ai_access !== 'off' && body.ai_access !== 'read' && body.ai_access !== 'write') return null;
    out.ai_access = body.ai_access;
  }
  if (body.cloud_translate !== undefined) {
    if (typeof body.cloud_translate !== 'boolean') return null;
    out.cloud_translate = body.cloud_translate;
  }
  if (body.photo_ocr !== undefined) {
    if (typeof body.photo_ocr !== 'boolean') return null;
    out.photo_ocr = body.photo_ocr;
  }
  if (body.encryption !== undefined) {
    if (body.encryption !== null && !isEncryption(body.encryption)) return null;
    out.encryption = body.encryption as VaultUpdate['encryption'];
  }
  if (body.hidden !== undefined) {
    if (typeof body.hidden !== 'boolean') return null;
    out.hidden = body.hidden;
  }
  if (body.locked_display !== undefined) {
    const parsed = parseLockedDisplay(body.locked_display);
    if (parsed === undefined) return null;
    out.locked_display = parsed;
  }
  if (body.members_need_pin !== undefined) {
    if (typeof body.members_need_pin !== 'boolean') return null;
    out.members_need_pin = body.members_need_pin;
  }
  if (body.notify !== undefined) {
    const parsed = parseVaultNotify(body.notify);
    if (parsed === undefined) return null;
    out.notify = parsed;
  }
  if (body.chat !== undefined) {
    const parsed = parseVaultChatSettings(body.chat);
    if (parsed === undefined) return null;
    out.chat = parsed;
  }
  if (body.pinned_at !== undefined) {
    if (body.pinned_at !== null && (typeof body.pinned_at !== 'number' || !Number.isFinite(body.pinned_at) || body.pinned_at <= 0)) return null;
    out.pinned_at = body.pinned_at === null ? null : Math.floor(body.pinned_at);
  }
  if (body.archived_at !== undefined) {
    if (body.archived_at !== null && (typeof body.archived_at !== 'number' || !Number.isFinite(body.archived_at) || body.archived_at <= 0)) return null;
    out.archived_at = body.archived_at === null ? null : Math.floor(body.archived_at);
  }
  return out;
}

/**
 * Preserves imported chat markers (Telegram / WhatsApp) on partial settings updates from clients that do not carry
 * them, so editing a space's name or icon never turns an imported chat back into an ordinary space.
 */
function keepTelegram(next: VaultChatSettings | null, current: VaultChatSettings | null | undefined): VaultChatSettings | null {
  const keepTg = current?.telegram && !next?.telegram;
  const keepWa = current?.whatsapp && !next?.whatsapp;
  if (!keepTg && !keepWa) return next;
  return {
    ...(next ?? {}),
    ...(keepTg ? { telegram: current.telegram } : {}),
    ...(keepWa ? { whatsapp: current.whatsapp } : {}),
  };
}

/** The spaces every account has from the start, which the app relies on being there: never deleted. */
export const builtInVault = (userId: string, id: string) =>
  [defaultVaultId(userId), quickNotesVaultId(userId), diaryVaultId(userId), reportsVaultId(userId)].includes(id);

/**
 * Any photo or file that stayed in this space when shared across cards (unshared ones re-home immediately on move)
 * still follows a moved entry out (`card_moves`) if this space is deleted. Asked of moved entries alone.
 */
const movedHolder = (restrictLocation: boolean) => `SELECT c.vault_id FROM card_moves m JOIN cards c ON c.id = m.card_id JOIN vaults dv ON dv.id = c.vault_id
  WHERE m.vault_id = ?1 AND c.vault_id <> ?1 AND c.deleted = 0
    AND (attachments.sealed = 1 OR dv.encryption IS NULL)
    ${
      restrictLocation
        ? `AND (attachments.added_by IS NULL OR dv.owner_id = attachments.added_by OR (attachments.mime NOT LIKE 'video/%' AND attachments.id NOT LIKE '%-original'))`
        : ''
    }
    AND instr(c.payload, attachments.id) > 0
  ORDER BY m.seq DESC LIMIT 1`;

/**
 * Deletes a space for everyone in it, by its owner, all at once or not at all: its entries with their history,
 * comments, shares and public links, the entries from elsewhere shared into it, its members and invites, reminders,
 * and its photos and files with where they were taken. Those of entries moved out of it to another space go along
 * to that space and stay. With `files`, its own are deleted from the owner's Google Drive too, a batch at a time
 * after (`driveDeletions.ts`); without, they stay there. Everyone's devices let it go at their next sync, woken now.
 * Kept in the owner's settings history by name.
 */
export async function deleteVault(
  db: Database,
  userId: string,
  id: string,
  at: number,
  { files = false }: { files?: boolean } = {},
): Promise<{ deleted: true; files: number } | { error: 'not_found' | 'not_owner' | 'built_in' }> {
  const vault = await getVault(db, userId, id);
  if (!vault) return { error: 'not_found' };
  if (vault.owner_id !== userId) return { error: 'not_owner' };
  if (builtInVault(userId, id)) return { error: 'built_in' };
  const { results: members } = await db.prepare(`SELECT DISTINCT user_id FROM vault_members WHERE vault_id = ?`).bind(id).all<{ user_id: string }>();
  const sharesPlaces = !!vault.chat?.sharePlaces;
  const holder = movedHolder(!sharesPlaces);
  const rehomeAttachSql = `UPDATE attachments SET vault_id = (${holder}) WHERE vault_id = ?1 AND EXISTS (${holder})`;
  const rehomePlacesSql = sharesPlaces
    ? `UPDATE photo_places SET vault_id = (SELECT a.vault_id FROM attachments a WHERE a.id = photo_places.photo_id)
        WHERE vault_id = ?1 AND photo_id IN (
          SELECT a.id FROM attachments a JOIN vaults dv ON dv.id = a.vault_id
          WHERE a.vault_id <> ?1 AND (dv.encryption IS NULL OR photo_places.data GLOB 'e1:*')
        )`
    : `UPDATE photo_places SET vault_id = (SELECT a.vault_id FROM attachments a WHERE a.id = photo_places.photo_id)
        WHERE vault_id = ?1 AND photo_id IN (
          SELECT a.id FROM attachments a JOIN vaults dv ON dv.id = a.vault_id
          WHERE a.vault_id <> ?1 AND dv.owner_id = photo_places.user_id
            AND (dv.encryption IS NULL OR photo_places.data GLOB 'e1:*')
        )`;
  await db.batch(
    [
      // Photos and files of entries moved out of it go along (respecting destination encryption and source sharePlaces rules).
      rehomeAttachSql,
      PHOTOS_CHANGED('places', `SELECT a.vault_id FROM photo_places p JOIN attachments a ON a.id = p.photo_id WHERE p.vault_id = ?1 AND a.vault_id <> ?1`),
      rehomePlacesSql,
      PHOTOS_CHANGED('vision', `SELECT a.vault_id FROM photo_vision v JOIN attachments a ON a.id = v.photo_id WHERE v.vault_id = ?1 AND a.vault_id <> ?1`),
      `DELETE FROM photo_vision WHERE vault_id = ?1 AND photo_id IN (
        SELECT a.id FROM attachments a JOIN vaults v ON v.id = a.vault_id
        WHERE a.vault_id <> ?1 AND (v.encryption IS NOT NULL OR v.photo_ocr = 0)
      )`,
      `UPDATE photo_vision SET vault_id = (SELECT a.vault_id FROM attachments a WHERE a.id = photo_vision.photo_id), updated_at = ?2
        WHERE vault_id = ?1 AND photo_id IN (SELECT id FROM attachments WHERE vault_id <> ?1)`,
      ...(files
        ? [
            // Only the deleting owner's own Drive files; an attachment moved in from someone else's space stays in their Drive.
            `INSERT INTO drive_deletions (owner_id, drive_file_id, queued_at, erase, linked)
              SELECT owner_id, drive_file_id, ?2, erase, drive_link IS NOT NULL FROM attachments WHERE vault_id = ?1 AND owner_id = ?3 AND drive_file_id <> '' ON CONFLICT DO NOTHING`,
          ]
        : []),
      `DELETE FROM reminders WHERE vault_id = ?1`,
      `DELETE FROM attachments WHERE vault_id = ?1`,
      `DELETE FROM photo_places WHERE vault_id = ?1`,
      `DELETE FROM card_shares WHERE target_type = 'vault' AND target_id = ?1`,
      `DELETE FROM feed_briefings WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ?1 UNION SELECT owner_id FROM vaults WHERE id = ?1)`,
      // With each card go its versions, shares, invites, public links, comments and moves.
      `DELETE FROM cards WHERE vault_id = ?1`,
      // With the vault go its members, invites and the rest kept for it.
      `DELETE FROM vaults WHERE id = ?1`,
    ].map((sql) => (sql.includes('?3') ? db.prepare(sql).bind(id, at, userId) : sql.includes('?2') ? db.prepare(sql).bind(id, at) : db.prepare(sql).bind(id))),
  );
  if (!vault.hidden) {
    await logSettings(db, { id: userId }, at, [accountChange(userId, 'space_deleted', vault.name, null)]);
  }
  await wakeUsers(db, members.map((m) => m.user_id));
  const queued = files ? ((await db.prepare(`SELECT COUNT(*) AS n FROM drive_deletions WHERE owner_id = ? AND queued_at = ?`).bind(userId, at).first<{ n: number }>())?.n ?? 0) : 0;
  return { deleted: true, files: queued };
}

/** Making a vault, changing it, and dropping its readable history once it is encrypted. */
export function vaultRoutes(app: Hono<AppEnv>, now: () => number, googleFetch?: GoogleFetch) {
  app.post('/vaults', async (c) => {
    const userId = c.get('user').id;
    const input = parseVaultBody(await c.req.json<Record<string, unknown>>().catch(() => null), true, userId);
    if (!input?.name) return c.json({ error: 'Invalid space' }, 400);
    const created = await createVault(
      c.env.DB,
      userId,
      {
        id: input.id,
        name: input.name,
        pin: input.pin ?? null,
        hidden: input.hidden ?? false,
        locked_display: input.locked_display,
        encryption: input.encryption ?? null,
        ai_access: input.ai_access,
        cloud_translate: input.cloud_translate,
        photo_ocr: input.photo_ocr,
        members_need_pin: input.members_need_pin,
        notify: input.notify,
        chat: input.chat,
        pinned_at: input.pinned_at,
        archived_at: input.archived_at,
      },
      now(),
    );
    if ('error' in created) return c.json({ error: 'Space ID already exists' }, 409);
    return c.json(created, 201);
  });

  app.patch('/vaults/:id', async (c) => {
    const update = parseVaultBody(await c.req.json<Record<string, unknown>>().catch(() => null));
    if (!update) return c.json({ error: 'Invalid space' }, 400);
    const result = await updateVault(c.env.DB, c.get('user').id, c.req.param('id'), update, undefined, now());
    if ('vault' in result) return c.json(result.vault);
    if (result.error === 'not_found') return c.json({ error: 'Space not found' }, 404);
    if (result.error === 'sealed_cards_remain') return c.json({ error: 'Sync and decrypt all entries before turning off encryption' }, 409);
    const messages = {
      default_vault: 'This space cannot be locked',
      private_ai: 'An encrypted space cannot give AI access',
      needs_key: 'A PIN on an encrypted space comes with a key of your own',
      not_owner: 'Only the owner can change that',
      encrypted_open: 'Remove the encryption along with the PIN',
    };
    return c.json({ error: messages[result.error] }, 400);
  });

  app.delete('/vaults/:id', async (c) => {
    const result = await deleteVault(c.env.DB, c.get('user').id, c.req.param('id'), now(), { files: c.req.query('files') === '1' });
    if ('deleted' in result) {
      // The first batch from Drive now, the rest every five minutes.
      if (result.files) {
        const work = runDriveDeletions(c.env.DB, driveConfigFor(c.env, googleFetch), now()).catch((err) => console.error('Could not delete from Drive', err));
        try {
          c.executionCtx.waitUntil(work);
        } catch {
          await work;
        }
      }
      return c.json(result);
    }
    if (result.error === 'not_found') return c.json({ error: 'Space not found' }, 404);
    return c.json({ error: result.error === 'not_owner' ? 'Only the owner can delete a space' : 'This space comes with the account and can’t be deleted' }, 400);
  });

  /** After a vault is encrypted, its history's plaintext versions are removed. */
  app.post('/vaults/:id/purge-plaintext', async (c) => {
    const vault = await getVault(c.env.DB, c.get('user').id, c.req.param('id'));
    if (!vault || vault.owner_id !== c.get('user').id || !vault.encryption) return c.json({ error: 'Space not found' }, 404);
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM card_versions WHERE NOT (payload GLOB 'e1:*') AND card_id IN (SELECT id FROM cards WHERE vault_id = ?)`).bind(vault.id),
      c.env.DB.prepare(`UPDATE entry_reminders SET title = '' WHERE vault_id = ? AND title != ''`).bind(vault.id),
      c.env.DB.prepare(`DELETE FROM scheduled_cards WHERE vault_id = ? AND NOT (payload GLOB 'e1:*')`).bind(vault.id),
      c.env.DB.prepare(PHOTOS_CHANGED('places', `SELECT vault_id FROM photo_places WHERE vault_id = ? AND NOT (data GLOB 'e1:*')`)).bind(vault.id),
      c.env.DB.prepare(`DELETE FROM photo_places WHERE vault_id = ? AND NOT (data GLOB 'e1:*')`).bind(vault.id),
    ]);
    return c.json({ ok: true });
  });

  /**
   * Crash-safe E2EE decryption helper: lets the owner upload decrypted plaintext card batches while `vaults.encryption`
   * (and the recovery key) remain intact on the server. Only after all batches succeed does the client clear `encryption`.
   */
  app.post('/vaults/:id/decrypt-cards', async (c) => {
    const userId = c.get('user').id;
    const vault = await getVault(c.env.DB, userId, c.req.param('id'));
    if (!vault || vault.owner_id !== userId || !vault.encryption) return c.json({ error: 'Space not found' }, 404);
    const body = await c.req.json<{ records?: unknown }>().catch(() => null);
    if (!Array.isArray(body?.records) || body.records.length > 200) return c.json({ error: 'Invalid records' }, 400);
    const maxAt = now() + 5 * 60_000;
    const seen = new Set<string>();
    const updates: { id: string; payload: string; updated_at: number; seq?: number }[] = [];
    for (const raw of body.records) {
      if (!raw || typeof raw !== 'object') return c.json({ error: 'Invalid record' }, 400);
      const r = raw as { id?: unknown; payload?: unknown; updated_at?: unknown; seq?: unknown };
      if (
        typeof r.id !== 'string' ||
        !r.id ||
        r.id.length > 128 ||
        seen.has(r.id) ||
        typeof r.payload !== 'string' ||
        r.payload.startsWith('e1:') ||
        new TextEncoder().encode(r.payload).length > MAX_PAYLOAD_BYTES ||
        !Number.isSafeInteger(r.updated_at) ||
        (r.updated_at as number) <= 0 ||
        (r.updated_at as number) > maxAt ||
        (r.seq !== undefined && (!Number.isSafeInteger(r.seq) || (r.seq as number) < 0))
      ) {
        return c.json({ error: 'Invalid decrypted record' }, 400);
      }
      seen.add(r.id);
      // Local-only unsynced drafts (`seq === 0`) do not exist in D1 (server seqs start at 1); skip them safely.
      if (r.seq === 0) continue;
      updates.push({ id: r.id, payload: r.payload, updated_at: r.updated_at as number, seq: r.seq as number | undefined });
    }
    let updatedCount = 0;
    if (updates.length) {
      const stmts = [c.env.DB.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(updates.length)];
      updates.forEach((u, i) => {
        const offset = updates.length - 1 - i;
        const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${offset}`;
        stmts.push(
          u.seq !== undefined
            ? c.env.DB
                .prepare(`UPDATE cards SET payload = ?, updated_at = MAX(updated_at, ?), seq = ${seq} WHERE id = ? AND vault_id = ? AND seq = ? RETURNING id, vault_id, updated_at, deleted, seq, payload`)
                .bind(u.payload, u.updated_at, u.id, vault.id, u.seq)
            : c.env.DB
                .prepare(`UPDATE cards SET payload = ?, updated_at = MAX(updated_at, ?), seq = ${seq} WHERE id = ? AND vault_id = ? RETURNING id, vault_id, updated_at, deleted, seq, payload`)
                .bind(u.payload, u.updated_at, u.id, vault.id),
        );
      });
      const outcomes = await c.env.DB.batch<{ id: string; vault_id: string; updated_at: number; deleted: number; seq: number; payload: string }>(stmts);
      const written: CardRecord[] = [];
      for (let i = 1; i < outcomes.length; i++) {
        const row = outcomes[i].results[0];
        if (row) written.push({ ...row, deleted: !!row.deleted });
      }
      updatedCount = written.length;
      if (written.length) {
        await syncReminders(c.env.DB, written).catch((err) => console.error('Could not sync decrypted reminders', err));
        await notifyVaultMembers(c.env.DB, [vault.id], written.map((w) => w.id)).catch(() => undefined);
      }
      const writtenIds = new Set(written.map((w) => w.id));
      const seqUpdates = updates.filter((u) => u.seq !== undefined);
      const missed = seqUpdates.filter((u) => !writtenIds.has(u.id)).length;
      if (missed > 0) {
        return c.json(
          {
            error: 'Concurrent edits detected; sync and try again.',
            count: updatedCount,
            missed,
            records: written.map((w) => ({ id: w.id, seq: w.seq, updated_at: w.updated_at })),
          },
          409,
        );
      }
      return c.json({
        ok: true,
        count: updatedCount,
        records: written.map((w) => ({ id: w.id, seq: w.seq, updated_at: w.updated_at })),
      });
    }
    return c.json({ ok: true, count: 0, records: [] });
  });

  /**
   * The owner's space for a timed AI session change, with the session running in it now (if any), or the error to
   * answer with.
   */
  const ownSessionVault = async (c: Context<AppEnv>, at: number) => {
    const userId = c.get('user').id;
    const vault = await getVault(c.env.DB, userId, c.req.param('id') ?? '', at);
    if (!vault) return { error: c.json({ error: 'Space not found' }, 404) };
    if (vault.owner_id !== userId) return { error: c.json({ error: 'Only the owner can change that' }, 403) };
    const running = vault.ai_temp_access && vault.ai_access_until ? { access: vault.ai_temp_access, until: vault.ai_access_until } : null;
    return { userId, vault, running };
  };

  /** Kept in the owner's own history only: members aren't shown the owner's timed AI sessions. */
  const logSession = (db: Database, userId: string, vaultId: string, at: number, before: unknown, after: unknown) =>
    logSettings(db, { id: userId }, at, [{ scope: 'member', vaultId, userId, field: 'ai_session', before, after }]);

  /**
   * Opens a timed AI session on a non-encrypted space of this owner's: AI apps of the owner's own get `access` to it
   * for 5, 15, or 30 minutes, which the server enforces. With `extend`, a running session gets that much more time
   * instead, up to an hour from now.
   */
  app.post('/vaults/:id/ai-session', async (c) => {
    const at = now();
    const own = await ownSessionVault(c, at);
    if ('error' in own) return own.error;
    const { userId, vault, running } = own;
    if (vault.encryption) return c.json({ error: 'An encrypted space cannot give AI access' }, 400);

    const body = await c.req.json<{ access?: unknown; minutes?: unknown; extend?: unknown }>().catch(() => null);
    const access: TempAiAccess | null = body?.access === 'write' ? 'write' : body?.access === 'read' ? 'read' : null;
    const minutes = typeof body?.minutes === 'number' && (AI_SESSION_DURATIONS as readonly number[]).includes(body.minutes) ? body.minutes : null;
    if (!access || !minutes) return c.json({ error: 'Choose read or write for 5, 15, or 30 minutes' }, 400);

    const until = body?.extend === true && running ? Math.min(running.until + minutes * 60_000, at + AI_SESSION_MAX_MS) : at + minutes * 60_000;
    // Still the owner's, and still not encrypted, as it's written.
    const saved = await c.env.DB.prepare(`UPDATE vaults SET ai_temp_access = ?, ai_access_until = ? WHERE id = ? AND owner_id = ? AND encryption IS NULL RETURNING id`)
      .bind(access, until, vault.id, userId)
      .first();
    if (!saved) return c.json({ error: 'The space changed, try again' }, 409);
    await logSession(c.env.DB, userId, vault.id, at, running, { access, minutes, until });
    await wakeUsers(c.env.DB, [userId]);
    return c.json((await getVault(c.env.DB, userId, vault.id, at))!);
  });

  /** Ends the timed AI session on a space of this owner's right away. */
  app.delete('/vaults/:id/ai-session', async (c) => {
    const at = now();
    const own = await ownSessionVault(c, at);
    if ('error' in own) return own.error;
    const { userId, vault, running } = own;
    await c.env.DB.prepare(`UPDATE vaults SET ai_temp_access = NULL, ai_access_until = NULL WHERE id = ? AND owner_id = ?`).bind(vault.id, userId).run();
    if (running) await logSession(c.env.DB, userId, vault.id, at, running, null);
    await wakeUsers(c.env.DB, [userId]);
    return c.json((await getVault(c.env.DB, userId, vault.id, at))!);
  });

  /** Sets this account's default for being told of what's new in its shared spaces: every message, replies, or off. */
  app.put('/notify-default', async (c) => {
    const body = await c.req.json<{ mode?: unknown }>().catch(() => null);
    const mode = parseNotifyMode(body?.mode ?? null);
    if (mode === undefined) return c.json({ error: 'Choose all, replies or off' }, 400);
    await setNotifyDefault(c.env.DB, c.get('user').id, mode ?? 'all', { id: c.get('user').id }, now());
    return c.json({ mode: mode ?? 'all' });
  });

  /** Saves this account's custom chat folders grouping vaults. */
  app.put('/chat-folders', async (c) => {
    const body = await c.req.json<{ folders?: unknown }>().catch(() => null);
    const folders = parseChatFolders(body?.folders);
    if (!folders) return c.json({ error: 'Invalid chat folders' }, 400);
    await setChatFolders(c.env.DB, c.get('user').id, folders, { id: c.get('user').id }, now());
    return c.json({ folders });
  });
}
