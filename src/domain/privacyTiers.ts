import type { AiAccess, Vault } from './types';

export type PrivacyTier = 'standard' | 'locked' | 'encrypted';

export type TempAiAccess = Exclude<AiAccess, 'off'>;

export const AI_SESSION_DURATIONS = [5, 15, 30] as const;
export type AiSessionMinutes = (typeof AI_SESSION_DURATIONS)[number];

export interface PrivacyTierInfo {
  id: PrivacyTier;
  label: string;
  tagline: string;
  keeps: readonly string[];
  loses: readonly string[];
}

/**
 * The 3 space privacy tiers and their exact trade-offs, shown upfront whenever a user creates a space or changes its
 * privacy settings.
 */
export const PRIVACY_TIERS: readonly PrivacyTierInfo[] = [
  {
    id: 'standard',
    label: 'Standard',
    tagline: 'Always open while signed in. Full cloud & device features.',
    keeps: [
      'Global Search, Today, Calendar, Photos, Map, and rich notifications',
      'Cloud translation (Gemma 4), Photo search & OCR, voice transcripts, link previews',
      'MCP / AI access (permanent or timed) and instant sharing',
    ],
    loses: [],
  },
  {
    id: 'locked',
    label: 'Screen-Locked (PIN)',
    tagline: 'Keeps family or shared-device users out without giving up cloud features.',
    keeps: [
      'PIN / biometric unlock, discreet or disguised sidebar, lock on unfocus',
      'MCP / AI access (off by default; supports 5–30 min timed sessions)',
      'Cloud translation (Gemma 4), Photo search & OCR, voice transcripts, link previews',
      'Easy PIN reset (no recovery key needed) and instant sharing',
    ],
    loses: [
      'Hidden from global Search, Today, Calendar, Photos, and Map while locked',
      'Notification previews are redacted while locked',
      'Server can still read notes (trusts server admin)',
    ],
  },
  {
    id: 'encrypted',
    label: 'End-to-End Encrypted',
    tagline: 'Zero-knowledge: even the server admin cannot read notes, comments, photos, or files.',
    keeps: [
      'On-device encryption (e1:) for notes, comments, photos, files, places, and faces',
      'On-device Search, Calendar, Photos, Faces, Map, and on-device translation when unlocked',
      'Discreet or disguised sidebar, lock on unfocus, and encrypted sharing',
    ],
    loses: [
      'No cloud MCP / AI access, cloud translation (Gemma 4), or server Photo OCR',
      'No voice transcripts, link previews, or single-card sharing',
      'No server-assisted PIN reset — losing both PIN and recovery key permanently loses data',
      'Shared members must set a PIN and be manually "Let in" by the owner',
    ],
  },
];

export const HIDDEN_LOSES: readonly string[] = [
  'Removed from the sidebar and Spaces list until opened via Settings → Open a hidden space',
  'No notifications, unread badges, or Quick Capture targeting while locked',
  'Exits back to home immediately when locked',
];

export function vaultPrivacyTier(vault: Pick<Vault, 'lock' | 'encryption'>): PrivacyTier {
  if (vault.encryption) return 'encrypted';
  if (vault.lock === 'pin') return 'locked';
  return 'standard';
}

/** Whether server-side Gemma 4 translation & D1 caching is allowed for this space. */
export function vaultAllowsCloudTranslate(vault: Pick<Vault, 'encryption' | 'cloud_translate'> | null | undefined): boolean {
  if (!vault) return true;
  return !vault.encryption && vault.cloud_translate !== false;
}

/** Whether server-side photo OCR / vision indexing is allowed for this space. */
export function vaultAllowsPhotoOcr(vault: Pick<Vault, 'encryption' | 'photo_ocr'> | null | undefined): boolean {
  if (!vault) return true;
  return !vault.encryption && vault.photo_ocr !== false;
}

export interface ActiveAiSession {
  access: TempAiAccess;
  until: number;
  remainingMs: number;
}

/** Returns the active timed MCP/AI session on `vault`, or `null` if none or expired. */
export function activeAiSession(
  vault: Pick<Vault, 'encryption' | 'ai_temp_access' | 'ai_access_until'> | null | undefined,
  now = Date.now(),
): ActiveAiSession | null {
  if (!vault || vault.encryption) return null;
  if ((vault.ai_temp_access !== 'read' && vault.ai_temp_access !== 'write') || typeof vault.ai_access_until !== 'number') return null;
  const remainingMs = vault.ai_access_until - now;
  if (remainingMs <= 0) return null;
  return { access: vault.ai_temp_access, until: vault.ai_access_until, remainingMs };
}

const RANK: Record<AiAccess, number> = { off: 0, read: 1, write: 2 };

/** Higher privilege between permanent `ai_access` and an active timed session. */
export function effectiveAiAccess(
  vault: Pick<Vault, 'encryption' | 'ai_access' | 'ai_temp_access' | 'ai_access_until'>,
  now = Date.now(),
): AiAccess {
  if (vault.encryption) return 'off';
  const temp = activeAiSession(vault, now)?.access ?? 'off';
  return RANK[temp] > RANK[vault.ai_access] ? temp : vault.ai_access;
}

/** Formats remaining milliseconds for a live countdown badge (e.g. `4:32` or `0:08`). */
export function formatRemainingCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
