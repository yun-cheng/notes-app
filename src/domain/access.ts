import type { SharedCard } from '../sync/protocol';
import { canPinWithRole, canPostWithRole, isFeedSpace } from './chatSettings';
import type { Card, Vault } from './types';

export interface Permissions {
  /** Change the text and fields. */
  edit: boolean;
  comment: boolean;
  /** Trash it or move it to another vault, which only members of its vault can do. */
  manage: boolean;
  /** Share it onward. */
  share: boolean;
  /** Pin or unpin it inside its vault. */
  pin: boolean;
  /** Turn the card's own view only on or off: whoever could edit it without that. */
  protect: boolean;
  /** Set when the card reaches this account through a share rather than a vault. */
  sharedBy: string | null;
  /** A short description of how this account reaches the card, when it isn't simply its own. */
  note: string | null;
}

const NONE: Permissions = { edit: false, comment: false, manage: false, share: false, pin: false, protect: false, sharedBy: null, note: null };
const SHARE_NOTE = { view: 'You can view it', comment: 'You can view and comment', edit: 'You can edit it' };

/** What this account may do with a card, from its role in the card's vault or the share that reached it. */
export function permissions(card: Card, vaults: Vault[], shared: ReadonlyMap<string, SharedCard>): Permissions {
  const can = reach(card, vaults, shared);
  // A card set to view only can still be read, commented on and shared; nothing changes it until that's turned off.
  if (card.viewOnly) return { ...can, edit: false, manage: false, pin: false, protect: can.edit };
  // A line about the chat ("Sam pinned …") is what happened: never edited, pinned or shared, as in Telegram, only
  // archived or removed.
  if (card.type === 'note' && card.service) return { ...can, edit: false, comment: false, share: false, pin: false, protect: false };
  return { ...can, protect: can.edit };
}

function reach(card: Card, vaults: Vault[], shared: ReadonlyMap<string, SharedCard>): Omit<Permissions, 'protect'> {
  const vault = vaults.find((v) => v.id === card.vaultId);
  if (vault) {
    const role = vault.role ?? 'owner';
    const write = canPostWithRole(role, vault.chat);
    const pin = canPinWithRole(role, vault.chat);
    const roleWord = role === 'admin' ? 'an admin' : role === 'editor' ? 'an editor' : 'a viewer';
    const note =
      role === 'owner'
        ? null
        : vault.chat?.onlyAdminsPost && role === 'editor'
          ? `In ${vault.name} (only admins can post)`
          : `In ${vault.name}, shared with you as ${roleWord}`;
    return { edit: write, comment: true, manage: write, share: write && !vault.encryption, pin, sharedBy: null, note };
  }
  const share = shared.get(card.id);
  if (!share) return NONE;
  return {
    edit: share.role === 'edit',
    comment: share.role !== 'view',
    manage: false,
    share: false,
    pin: false,
    sharedBy: share.shared_by,
    note: `Shared with you by ${share.shared_by}. ${SHARE_NOTE[share.role]}.`,
  };
}

/** The account's own main vault, which new cards go into. */
/**
 * Whether the server may work on what's in a vault for this account: one it can change, and not private (encrypted),
 * whose contents never reach the server. Sharing by a Google Drive link and transcribing voice both ask this.
 */
/**
 * Whether this account can maintain a vault's stored records/attachments (sweeping orphaned Drive files, sealing
 * encrypted blobs, managing Trash): includes unlocked Feed Spaces where the user has post/admin role.
 */
export const canMaintainVault = (vault: Vault, locked: ReadonlySet<string>) => !locked.has(vault.id) && !vault.withheld && canPostWithRole(vault.role, vault.chat);

/**
 * Whether this account can write new user-authored entries in a vault right now: not locked here, not waiting to be
 * let into it, not a read-only Feed Space, and allowed to post.
 */
export const canWriteIn = (vault: Vault, locked: ReadonlySet<string>) => canMaintainVault(vault, locked) && !isFeedSpace(vault);

export const canChangeInTheOpen = (vault: Vault | undefined) => !!vault && canPostWithRole(vault.role, vault.chat) && !vault.encryption;

export const mainVault = (vaults: Vault[], accountId: string) => vaults.find((v) => v.id === `vault-${accountId}`) ?? vaults[0];

/** The account's diary: the vault made for it at sign-in, whatever it has been renamed to. `#diary` files an entry there. */
export const diaryVault = (vaults: Vault[], accountId: string) => vaults.find((v) => v.id === `diary-${accountId}`);

/** The ID of an account's Quick notes, made for it at sign-in (or by the app, for an account from before it). */
export const quickNotesId = (accountId: string) => `notes-${accountId}`;

/**
 * The account's Quick notes, whatever it has been renamed to: a space of its own for what's written outside any space
 * (from Today, a tag, New note), as a chat app has a chat with yourself. The main space stands in until it exists.
 */
export const quickNotesVault = (vaults: Vault[], accountId: string) => vaults.find((v) => v.id === quickNotesId(accountId)) ?? mainVault(vaults, accountId);
