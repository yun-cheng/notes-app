/** Admin-controlled settings for a shared vault / chat room. */
export interface VaultChatSettings {
  /** Short room description / topic / rules (max 280 chars). */
  description?: string | null;
  /** Announcement / broadcast mode: only owners and admins can send or edit entries. */
  onlyAdminsPost?: boolean;
  /** Only owners and admins can pin or unpin messages in this vault. */
  onlyAdminsPin?: boolean;
  /** Minimum seconds between new messages for non-admin members (0 = off). */
  slowModeSeconds?: number;
  /**
   * Done todos left unchanged this many days are archived, by the devices of its members who can (`autoArchive`).
   * Missing is never.
   */
  archiveDoneDays?: number;
  /**
   * Whether everyone in it sees where photos were taken (since 2026-12-05), as a shared album's "Share photo
   * locations" does: off, each sees only their own, and the originals the others get don't say. Missing is off.
   */
  sharePlaces?: boolean;
}

/** How long a done todo is left before it's archived, as a space's settings offer it. */
export const ARCHIVE_DONE_OPTIONS = [
  { days: 0, label: 'Never' },
  { days: 1, label: 'After a day' },
  { days: 7, label: 'After a week' },
  { days: 30, label: 'After 30 days' },
] as const;

const MAX_ARCHIVE_DONE_DAYS = 365;

export const SLOW_MODE_OPTIONS = [
  { seconds: 0, label: 'Off' },
  { seconds: 10, label: '10 seconds' },
  { seconds: 30, label: '30 seconds' },
  { seconds: 60, label: '1 minute' },
  { seconds: 300, label: '5 minutes' },
  { seconds: 900, label: '15 minutes' },
  { seconds: 3600, label: '1 hour' },
] as const;

const MAX_DESCRIPTION = 280;
const MAX_SLOW_MODE = 3600;

export type VaultRole = 'owner' | 'admin' | 'editor' | 'viewer';
/** A role someone can be given in a vault: any but its owner's. */
export type MemberRole = Exclude<VaultRole, 'owner'>;

/**
 * Whether someone with role `mine` may change or remove someone with role `theirs`: the owner may anyone else, an
 * admin editors and viewers, and nobody the owner.
 */
export const canManageRole = (mine: VaultRole, theirs: VaultRole): boolean => theirs !== 'owner' && (mine === 'owner' || (mine === 'admin' && theirs !== 'admin'));

/** Validates and normalizes `VaultChatSettings` from API input or DB; returns undefined if invalid. */
export function parseVaultChatSettings(raw: unknown): VaultChatSettings | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: VaultChatSettings = {};

  if (obj.description !== undefined && obj.description !== null) {
    if (typeof obj.description !== 'string' || obj.description.length > MAX_DESCRIPTION) return undefined;
    const trimmed = obj.description.trim();
    if (trimmed) out.description = trimmed;
  }

  if (obj.onlyAdminsPost !== undefined) {
    if (typeof obj.onlyAdminsPost !== 'boolean') return undefined;
    if (obj.onlyAdminsPost) out.onlyAdminsPost = true;
  }

  if (obj.onlyAdminsPin !== undefined) {
    if (typeof obj.onlyAdminsPin !== 'boolean') return undefined;
    if (obj.onlyAdminsPin) out.onlyAdminsPin = true;
  }

  if (obj.slowModeSeconds !== undefined && obj.slowModeSeconds !== null) {
    if (typeof obj.slowModeSeconds !== 'number' || !Number.isFinite(obj.slowModeSeconds) || obj.slowModeSeconds < 0 || obj.slowModeSeconds > MAX_SLOW_MODE) {
      return undefined;
    }
    const sec = Math.floor(obj.slowModeSeconds);
    if (sec > 0) out.slowModeSeconds = sec;
  }

  if (obj.archiveDoneDays !== undefined && obj.archiveDoneDays !== null) {
    const days = obj.archiveDoneDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_ARCHIVE_DONE_DAYS) return undefined;
    if (days > 0) out.archiveDoneDays = days;
  }

  if (obj.sharePlaces !== undefined) {
    if (typeof obj.sharePlaces !== 'boolean') return undefined;
    if (obj.sharePlaces) out.sharePlaces = true;
  }

  return Object.keys(out).length ? out : null;
}

export const isVaultAdmin = (role: VaultRole | undefined): boolean => role === undefined || role === 'owner' || role === 'admin';

export const canPostWithRole = (role: VaultRole | undefined, chat?: VaultChatSettings | null): boolean => {
  if (isVaultAdmin(role)) return true;
  if (role === 'viewer') return false;
  return !chat?.onlyAdminsPost;
};

export const canPinWithRole = (role: VaultRole | undefined, chat?: VaultChatSettings | null): boolean => {
  if (!canPostWithRole(role, chat)) return false;
  if (chat?.onlyAdminsPin) return isVaultAdmin(role);
  return true;
};

export function formatDuration(seconds: number): string {
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}
