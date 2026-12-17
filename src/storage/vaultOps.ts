import type { ChatFolder } from '../domain/chatFolders';
import { isVaultAdmin, type VaultChatSettings } from '../domain/chatSettings';
import { parseLockedDisplay, type LockedDisplay } from '../domain/lockedDisplay';
import type { VaultNotify } from '../domain/notifications';
import type { VaultPin } from '../domain/pin';
import type { AiAccess, AiAccessSetting, Vault } from '../domain/types';

export interface VaultChanges {
  id?: string;
  name?: string;
  pin?: VaultPin | null;
  hidden?: boolean;
  locked_display?: LockedDisplay | null;
  ai_access?: AiAccessSetting;
  cloud_translate?: boolean;
  photo_ocr?: boolean;
  encryption?: Vault['encryption'];
  members_need_pin?: boolean;
  notify?: VaultNotify | null;
  chat?: VaultChatSettings | null;
  pinned_at?: number | null;
  archived_at?: number | null;
}

export type PendingVaultOp =
  | { op: 'create'; id: string; changes: VaultChanges }
  | { op: 'update'; id: string; changes: VaultChanges }
  | { op: 'ai_default'; ai_access: AiAccess }
  | { op: 'folders'; folders: ChatFolder[] };

export const PENDING_VAULT_OPS_KEY = 'pendingVaultOps';
export const AI_DEFAULT_ACCESS_KEY = 'aiDefaultAccess';
export const CHAT_FOLDERS_KEY = 'chatFolders';

/** The longest name the server takes, in UTF-16 units as it counts them. */
export const MAX_SPACE_NAME = 80;

/**
 * A new space's name as the server takes it: trimmed, never empty, and cut to its limit, so a space made here can
 * always reach it (a refused create stays queued for good).
 */
export function spaceName(name: string | undefined): string {
  const trimmed = (name ?? '').trim() || 'Untitled space';
  let out = '';
  // Whole characters only, so an emoji is never cut in half.
  for (const ch of trimmed) {
    if (out.length + ch.length > MAX_SPACE_NAME) break;
    out += ch;
  }
  return out.trimEnd();
}

/** What AI apps may do in a vault, as the server works it out: never in an encrypted one, else its own setting, else off behind a PIN, else the account's default. */
function aiAccessFor(encryption: Vault['encryption'], override: AiAccess | null, pin: VaultPin | null, defaultAi: AiAccess): AiAccess {
  return encryption ? 'off' : (override ?? (pin ? 'off' : defaultAi));
}

/** Builds the local Vault record for a vault created offline, matching the server's defaults. */
export function newLocalVault(id: string, ownerId: string, changes: VaultChanges, now: number, defaultAi: AiAccess = 'write'): Vault {
  const rawPin = changes.pin ?? null;
  const encryption = changes.encryption && !('member' in changes.encryption) ? changes.encryption : null;
  // E2EE vaults unlock via Argon2id key unwrap and never store a weaker PBKDF2 PIN hash alongside it.
  const pin = encryption ? null : rawPin;
  const hasLock = !!(pin || encryption);
  const override = !encryption && changes.ai_access && changes.ai_access !== 'default' ? changes.ai_access : null;
  const normalizedLd = hasLock ? (parseLockedDisplay(changes.locked_display) ?? null) : null;
  return {
    id,
    name: spaceName(changes.name),
    owner_id: ownerId,
    lock: hasLock ? 'pin' : 'none',
    ai_access: aiAccessFor(encryption, override, pin, defaultAi),
    ai_access_override: override,
    created_at: now,
    pin,
    hidden: !!(hasLock && changes.hidden),
    ...(normalizedLd ? { locked_display: normalizedLd } : {}),
    role: 'owner',
    members: 1,
    encryption,
    cloud_translate: !encryption && changes.cloud_translate !== false,
    photo_ocr: !encryption && changes.photo_ocr !== false,
    members_need_pin: !!(pin && !encryption && changes.members_need_pin),
    ...(changes.chat ? { chat: changes.chat } : {}),
    ...(changes.notify ? { notify: changes.notify } : {}),
    ...(changes.pinned_at ? { pinned_at: changes.pinned_at } : {}),
    ...(changes.archived_at ? { archived_at: changes.archived_at } : {}),
  };
}

/** Applies a patch locally to an existing vault so UI updates immediately before syncing. */
export function applyVaultChanges(vault: Vault, changes: VaultChanges, defaultAi: AiAccess = 'write'): Vault {
  const isOwner = (vault.role ?? 'owner') === 'owner';
  const isAdmin = !vault.withheld && isVaultAdmin(vault.role);
  const rawPin = changes.pin === undefined ? vault.pin : changes.pin;
  let encryption = changes.encryption === undefined ? vault.encryption : changes.encryption;
  if (!isOwner && changes.pin === null && changes.encryption === undefined && vault.encryption && 'member' in vault.encryption) {
    encryption = { version: 1, member: null };
  }
  const hasActiveEncryption = !!(encryption && (!('member' in encryption) || encryption.member !== null));
  const pin = hasActiveEncryption ? null : rawPin;
  const hasLock = !!(pin || hasActiveEncryption);
  const hidden = hasLock && (changes.hidden === undefined ? vault.hidden : changes.hidden);
  const normalizedLd = !hasLock
    ? null
    : changes.locked_display === undefined
      ? (vault.locked_display ?? null)
      : (parseLockedDisplay(changes.locked_display) ?? null);
  const notify = changes.notify === undefined ? vault.notify : changes.notify;
  const chat = isAdmin && changes.chat !== undefined ? changes.chat : vault.chat;
  const pinned_at = changes.pinned_at === undefined ? vault.pinned_at : changes.pinned_at;
  const archived_at = changes.archived_at === undefined ? vault.archived_at : changes.archived_at;
  const name = isAdmin && changes.name !== undefined ? changes.name.trim() || vault.name : vault.name;
  const applyLd = (base: Vault): Vault => {
    if (normalizedLd) return { ...base, locked_display: normalizedLd };
    const rest = { ...base };
    delete rest.locked_display;
    return rest;
  };
  if (!isOwner) {
    const withheld = encryption && 'member' in encryption && encryption.member === null ? true : vault.withheld;
    return applyLd({ ...vault, name, lock: hasLock ? 'pin' : 'none', pin, hidden, encryption, withheld, notify, chat, pinned_at, archived_at });
  }
  const membersNeedPin =
    changes.members_need_pin === undefined ? (pin && !hasActiveEncryption ? vault.members_need_pin : false) : !!(pin && !hasActiveEncryption && changes.members_need_pin);
  const stoppedEncrypting = !hasActiveEncryption && !!vault.encryption;
  const becamePrivate = hasLock && vault.lock !== 'pin';
  let override = vault.ai_access_override ?? null;
  if (hasActiveEncryption) {
    override = null;
  } else if (changes.ai_access !== undefined) {
    override = changes.ai_access === 'default' ? null : changes.ai_access;
  } else if (becamePrivate) {
    override = null;
  }
  // As the server: off while encrypted, as set, or as they were; an encrypted vault's were off, so they stay off after.
  const cloudFeature = (set: boolean | undefined, was: boolean | undefined) => !hasActiveEncryption && (set ?? (stoppedEncrypting ? false : (was ?? true)));
  const cloudTranslate = cloudFeature(changes.cloud_translate, vault.cloud_translate);
  const photoOcr = cloudFeature(changes.photo_ocr, vault.photo_ocr);
  // Encrypting a space, or making an open one private, ends its timed AI session.
  const clearTempAi = hasActiveEncryption || becamePrivate;
  return applyLd({
    ...vault,
    name,
    lock: hasLock ? 'pin' : 'none',
    pin,
    hidden,
    encryption,
    cloud_translate: cloudTranslate,
    photo_ocr: photoOcr,
    ...(clearTempAi ? { ai_temp_access: null, ai_access_until: null } : {}),
    members_need_pin: membersNeedPin,
    ai_access: aiAccessFor(hasActiveEncryption ? encryption ?? null : null, override, pin ?? null, defaultAi),
    ai_access_override: override,
    notify,
    chat,
    pinned_at,
    archived_at,
  });
}

/** Merges a new pending vault op into the queue, coalescing repeated edits to the same vault. */
export function enqueueVaultOp(ops: readonly PendingVaultOp[], next: PendingVaultOp): PendingVaultOp[] {
  // Only the latest default AI access, or folder list, is sent.
  if (next.op === 'ai_default' || next.op === 'folders') return [...ops.filter((o) => o.op !== next.op), next];
  if (next.op === 'update') {
    const idx = ops.findIndex((o) => (o.op === 'create' || o.op === 'update') && o.id === next.id);
    if (idx >= 0) {
      const prev = ops[idx] as { op: 'create' | 'update'; id: string; changes: VaultChanges };
      const merged: PendingVaultOp = { op: prev.op, id: prev.id, changes: { ...prev.changes, ...next.changes } };
      return ops.map((o, i) => (i === idx ? merged : o));
    }
  }
  return [...ops, next];
}

/**
 * Overlays still-pending offline vault creates/updates on top of the server's vault list so an offline-created vault
 * or pending rename/lock is never overwritten by an in-flight pull.
 */
export function overlayPendingVaults(
  serverVaults: readonly Vault[],
  localVaults: readonly Vault[],
  ops: readonly PendingVaultOp[],
  defaultAi: AiAccess = 'write',
): Vault[] {
  if (!ops.length) return [...serverVaults];
  let out = [...serverVaults];
  let effectiveDefault = defaultAi;
  for (const op of ops) {
    if (op.op === 'ai_default') {
      effectiveDefault = op.ai_access;
      out = out.map((v) =>
        (v.role ?? 'owner') === 'owner' && v.lock === 'none' && !v.encryption && !v.ai_access_override ? { ...v, ai_access: effectiveDefault } : v,
      );
    } else if (op.op === 'create') {
      if (!out.some((v) => v.id === op.id)) {
        const local = localVaults.find((v) => v.id === op.id);
        if (local) out.push(local);
      }
    } else if (op.op === 'update') {
      out = out.map((v) => (v.id === op.id ? applyVaultChanges(v, op.changes, effectiveDefault) : v));
    }
  }
  return out;
}
