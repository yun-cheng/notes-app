import type { AiAccess, Vault } from './types';

export type PrivacyTier = 'standard' | 'locked' | 'encrypted';

export type TempAiAccess = Exclude<AiAccess, 'off'>;

export const AI_SESSION_DURATIONS = [5, 15, 30] as const;
export type AiSessionMinutes = (typeof AI_SESSION_DURATIONS)[number];
/** What "+5 min" / "+15 min" add to a running session. */
export const AI_SESSION_EXTENSIONS = [5, 15] as const satisfies readonly AiSessionMinutes[];
/** The longest a session can run from now, extended or not (the server caps it too). */
export const AI_SESSION_MAX_MS = 60 * 60_000;
/**
 * How long after its end a session still shows as "Ending…" with Revoke: this device's clock may run ahead of the
 * server's, which is the one that ends it.
 */
export const AI_SESSION_GRACE_MS = 5 * 60_000;

export const AI_ACCESS_LABEL: Record<AiAccess, string> = { off: 'Off', read: 'Read', write: 'Read and write' };

export const CLOUD_TRANSLATE_LABEL = 'Cloud translation';
export const PHOTO_OCR_LABEL = 'Photo search & OCR';

/** Shown once per device in an owned Screen-Locked space's settings, after the update that kept both features on. */
export const PRIVACY_TIERS_NOTE = 'Cloud translation and Photo search now stay on in Screen-Locked spaces. You can turn them off below.';
export const PRIVACY_TIERS_NOTE_KEY = 'privacyTiersNoteSeen';

export const AI_SESSION_OFFLINE = 'Connect to the internet to change this.';
export const AI_SESSION_FAILED = 'Couldn’t change temporary AI access.';

export interface PrivacyTierInfo {
  id: PrivacyTier;
  label: string;
  tagline: string;
  keeps: readonly string[];
  loses: readonly string[];
}

/** The encrypted tier's "What you'll lose" line about shared members: only said of a space others are in. */
export const SHARED_MEMBERS_LOSES = 'Shared members must set a PIN and be manually "Let in" by the owner';

/**
 * The 3 space privacy tiers and their exact trade-offs, shown upfront whenever a user creates a space or changes its
 * privacy settings. The native apps copy this text as it is.
 */
export const PRIVACY_TIERS: readonly PrivacyTierInfo[] = [
  {
    id: 'standard',
    label: 'Standard',
    tagline: 'Always open while signed in. Full cloud & device features.',
    keeps: [
      'Global Search, Today, Calendar, Photos, Map, and rich notifications',
      'Cloud translation, Photo search & OCR, voice transcripts, feed AI summaries, link previews',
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
      'Cloud translation, Photo search & OCR, voice transcripts, feed AI summaries, link previews',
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
      'On-device encryption for notes, comments, photos, files, places, and faces',
      'On-device Search, Calendar, Photos, Faces, Map, and on-device translation when unlocked',
      'Discreet or disguised sidebar, lock on unfocus, and encrypted sharing',
    ],
    loses: [
      'No cloud MCP / AI access, Cloud translation, or server Photo OCR',
      'No voice transcripts, link previews, or single-card sharing',
      'No server-assisted PIN reset — losing both PIN and recovery key permanently loses data',
      SHARED_MEMBERS_LOSES,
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

/** Whether the server may translate this space's text (and keep what it translated). */
export function vaultAllowsCloudTranslate(vault: Pick<Vault, 'encryption' | 'cloud_translate'> | null | undefined): boolean {
  if (!vault) return true;
  return !vault.encryption && vault.cloud_translate !== false;
}

/**
 * Whether a feed's posts in this space may be summarized, voted on and saved. A PIN keeps a space off the screen, not from
 * the server; only encryption does that. What shows while it's locked is up to where it's shown.
 */
export function vaultAllowsFeedAi(vault: Vault | null | undefined): boolean {
  return !!vault && !vault.withheld && vaultAllowsCloudTranslate(vault);
}

/**
 * Whether a space with feed AI also has no PIN and isn't hidden, so what's made from it may show and be kept at any time: on
 * this device, in a briefing over all feeds, and in what the account's taste learned.
 */
export function vaultIsOpenToFeedAi(vault: Vault | null | undefined): boolean {
  return vaultAllowsFeedAi(vault) && vault!.lock !== 'pin' && !vault!.pin && !vault!.hidden && !vault!.members_need_pin;
}

/** Whether the server may read this space's photos for search and OCR. An unknown space's aren't. */
export function vaultAllowsPhotoOcr(vault: Pick<Vault, 'encryption' | 'photo_ocr'> | null | undefined): boolean {
  if (!vault) return false;
  return !vault.encryption && vault.photo_ocr !== false;
}

type SessionVault = Pick<Vault, 'role' | 'encryption' | 'ai_temp_access' | 'ai_access_until'>;

/**
 * A timed AI session on a space of one's own: `active` until `until` (counting down), then `ending` for
 * `AI_SESSION_GRACE_MS` (still revocable, in case this device's clock runs ahead of the server's).
 */
export interface AiSession {
  phase: 'active' | 'ending';
  access: TempAiAccess;
  until: number;
}

/** The timed AI session on `vault` as of `now`, or null when there's none (or it ended a while ago). */
export function aiSessionState(vault: SessionVault | null | undefined, now = Date.now()): AiSession | null {
  if (!vault || (vault.role ?? 'owner') !== 'owner' || vault.encryption) return null;
  const access = vault.ai_temp_access;
  const until = vault.ai_access_until;
  if ((access !== 'read' && access !== 'write') || typeof until !== 'number') return null;
  if (now < until) return { phase: 'active', access, until };
  if (now < until + AI_SESSION_GRACE_MS) return { phase: 'ending', access, until };
  return null;
}

/**
 * The spaces Settings → AI apps may list a timed session for: one's own, not encrypted, with a session, and not locked,
 * hidden or not (a locked space shows nothing of itself there).
 */
export function aiSessionListVaults<V extends SessionVault & Pick<Vault, 'id'>>(vaults: readonly V[], locked: ReadonlySet<string>): V[] {
  return vaults.filter((v) => !locked.has(v.id) && !!v.ai_temp_access && (v.role ?? 'owner') === 'owner' && !v.encryption);
}

/** When `session` next changes phase on its own (ms), or null when it won't. */
export function nextAiSessionChange(session: AiSession | null): number | null {
  if (!session) return null;
  return session.phase === 'active' ? session.until : session.until + AI_SESSION_GRACE_MS;
}

/**
 * Calls `onChange` each time the session state of any of `vaults` changes on its own, with one timer at a time and
 * none once no session can change any more. Returns what stops it.
 */
export function watchAiSessions(vaults: readonly SessionVault[], onChange: () => void, now: () => number = Date.now): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const at = Math.min(...vaults.map((v) => nextAiSessionChange(aiSessionState(v, now())) ?? Infinity));
    if (at === Infinity) return;
    timer = setTimeout(() => {
      onChange();
      schedule();
    }, Math.max(0, at - now()));
  };
  schedule();
  return () => clearTimeout(timer);
}

/** Calls `onTick` on each whole second left until `until`, the last time at `until`, then stops. Returns what stops it. */
export function startCountdown(until: number, onTick: () => void, now: () => number = Date.now): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const left = until - now();
    if (left <= 0) return;
    timer = setTimeout(() => {
      onTick();
      schedule();
    }, left % 1000 || 1000);
  };
  schedule();
  return () => clearTimeout(timer);
}

/** Whether a timed session would give AI apps more than this space's permanent access: owner, not encrypted, not already "Read and write". */
export function canOpenAiSession(vault: Pick<Vault, 'role' | 'encryption' | 'ai_access'>): boolean {
  return (vault.role ?? 'owner') === 'owner' && !vault.encryption && vault.ai_access !== 'write';
}

/** The access levels a timed session can add here: both when permanent access is off, only write when it's read. */
export function aiSessionAccessOptions(vault: Pick<Vault, 'ai_access'>): readonly TempAiAccess[] {
  return vault.ai_access === 'off' ? ['read', 'write'] : vault.ai_access === 'read' ? ['write'] : [];
}

/** What the one-click "Allow AI for 5 min" opens: Read and write. */
export function quickAiSessionAccess(): TempAiAccess {
  return 'write';
}

/** Formats remaining milliseconds for a live countdown (e.g. `4:32` or `0:08`). */
export function formatRemainingCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Whether the links in a feed's post may be sent to the server for a preview, short-media ones too. Stricter than for
 * one's own notes, which keep previews in a PIN space.
 */
export function canUnfurlFeedLinksForVault(
  vault: Vault | null | undefined,
  opts: { viewOnly?: boolean; isVaultLocked?: boolean; isKeyringEncrypted?: boolean } = {},
): boolean {
  if (opts.viewOnly || opts.isVaultLocked || opts.isKeyringEncrypted || !vault) return false;
  if (vault.encryption || vault.withheld || vault.hidden || vault.lock === 'pin' || vault.pin || vault.members_need_pin) {
    return false;
  }
  return true;
}
