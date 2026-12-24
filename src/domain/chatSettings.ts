import { MAX_DCARD_BOARDS, normalizeDcardBoardList } from './dcardParser';
import { feedSourceKey, normalizeSourceKey } from './feedAdaptive';
import { isGenericAnonymousAuthor } from './feedDisplay';
import { canonicalFeedLang } from './translatePieces';
import type { CardFeedSource } from './types';

/** The layouts a space can open on by default (since 2026-12-06). */
export const SPACE_LAYOUTS = ['list', 'board', 'calendar', 'timeline', 'map', 'photos', 'links', 'files'] as const;
export type SpaceLayout = (typeof SPACE_LAYOUTS)[number];

/** Space default layout options, in the order Space settings offers them. */
export const SPACE_LAYOUT_OPTIONS: readonly { id: SpaceLayout; label: string }[] = [
  { id: 'list', label: 'List' },
  { id: 'photos', label: 'Photos' },
  { id: 'files', label: 'Files' },
  { id: 'map', label: 'Map' },
  { id: 'board', label: 'Board' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'links', label: 'Links' },
];

/** Admin-controlled settings for a shared vault / chat room (and space defaults). */
export interface VaultChatSettings {
  /** Short room description / topic / rules (max 280 chars). */
  description?: string | null;
  /** Optional custom emoji/icon badge for the space (shown in sidebar and header). */
  icon?: string | null;
  /** Which layout opens first when opening this space (missing is 'list'). */
  defaultLayout?: SpaceLayout;
  /** Announcement / broadcast mode: only owners and admins can send or edit entries. */
  onlyAdminsPost?: boolean;
  /** Only owners and admins can pin or unpin messages in this vault. */
  onlyAdminsPin?: boolean;
  /** Minimum seconds between new messages for non-admin members (0 = off). */
  slowModeSeconds?: number;
  /** Auto-delete new entries in this space after N seconds (0 = off; e.g. 86400 = 24h, 604800 = 7d, 2592000 = 30d). */
  autoDeleteSeconds?: number;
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
  /**
   * Set on a space a Telegram chat was imported into (since 2026-12-10): its Telegram ID, which sender is this
   * account (`me`), whether it's Saved Messages (`saved`), and whether it's with one other person (`personal`: true
   * for a person or bot, false for a group; missing on chats linked before 2026-12-10). Shows as a chat even alone.
   */
  telegram?: { chat: string; me?: string; saved?: true; personal?: boolean };
  /**
   * Set on a space a WhatsApp chat was imported into (since 2026-12-12): a stable key for re-import deduplication,
   * which sender name is this account (`me`), and whether it's a 1-on-1 chat (`personal`). Shows as a chat even alone.
   */
  whatsapp?: { chat: string; me?: string; personal?: boolean };
  /**
   * Feedly / Tapestry / Reeder reader settings for a Feed-Linked Space:
   * - `retentionDays`: auto-prune old unpinned/uncommented/unreminded feed posts after N days.
   * - `mutedKeywords` / `mutedAuthors`: Tapestry soft-mute mufflers (collapse matching posts into a 1-line stub).
   * - `calmMode`: Reeder Calm Mode — hide unread badges & unread dividers on high-volume feed Spaces.
   */
  feed?: SpaceFeedSettings;
}

export interface SpaceFeedSettings {
  /** Explicit marker for a dedicated read-only Feed Space so clearing retention/mutes never drops `chat.feed`. */
  enabled?: true;
  /** Default view when opening this Feed Space (`'for-you'` when omitted). */
  defaultMode?: 'for-you' | 'latest';
  retentionDays?: number;
  mutedKeywords?: string[];
  mutedAuthors?: string[];
  calmMode?: boolean;
  /** Followed Dcard forum aliases (e.g. `['tech_job', 'stock']`) used by background extension sync. */
  dcardBoards?: string[];
  /** Number of posts to fetch per Dcard board during background sync (default 20). */
  dcardPostsPerBoard?: number;
  /** Optional background Dcard auto-sync cadence in minutes (0 = manual only, 30, 60, or 180). */
  dcardAutoSyncMinutes?: number;
  /** How many hot Dcard posts to slowly SPA-click in the background after board sync (0 = off / passive capture only, 10 = slow top 10, 30 = slow top 30). */
  dcardHotPrefetchLimit?: 0 | 10 | 30;
  /** Canonical source/board keys (e.g. `['dcard:sex', 'ptt:sex', 'rss:example.com']`) marked as sensitive (hidden by default until toggled on). */
  sensitiveSources?: string[];
  /** Optional per-space AI summary language override (`'zh-Hant'`, `'en'`, `'auto'` to match each post's language, or omitted for account/platform default). */
  summaryLang?: string;
}

export const DCARD_POSTS_PER_BOARD_OPTIONS = [
  { count: 10, label: '10 posts' },
  { count: 20, label: '20 posts' },
  { count: 30, label: '30 posts' },
] as const;

export const DCARD_AUTO_SYNC_OPTIONS = [
  { minutes: 0, label: 'Off (manual)' },
  { minutes: 30, label: 'Every 30 min' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 180, label: 'Every 3 hours' },
] as const;

export const DCARD_HOT_PREFETCH_OPTIONS = [
  { limit: 0 as const, label: 'Off · Passive capture only (Recommended)' },
  { limit: 10 as const, label: 'Slow click · Top 10 visible' },
  { limit: 30 as const, label: 'Slow click · Top 30 visible' },
] as const;

export const FEED_DEFAULT_MODE_OPTIONS = [
  { id: 'for-you', label: 'For You (Adaptive)' },
  { id: 'latest', label: 'Latest' },
] as const;

export const FEED_RETENTION_OPTIONS = [
  { days: 0, label: 'Keep forever' },
  { days: 7, label: 'After 7 days' },
  { days: 14, label: 'After 14 days' },
  { days: 30, label: 'After 30 days' },
  { days: 90, label: 'After 90 days' },
] as const;

const MAX_FEED_RETENTION_DAYS = 365;
const MAX_FEED_MUTES = 50;
const MAX_SENSITIVE_SOURCES = 50;

/** Normalizes a list of canonical board/source keys marked as sensitive (e.g. `dcard:sex`, `ptt:gossiping`). */
export function normalizeSensitiveSources(rawList: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const key = normalizeSourceKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_SENSITIVE_SOURCES) break;
  }
  return out;
}

/**
 * Toggles a canonical board/source key inside `sensitiveSources`.
 * When unmarking a specific `platform:board` while bare `platform` (e.g. `dcard` or `ptt`) is marked sensitive,
 * replaces the bare platform key with known sibling `platform:*` boards excluding `sourceKey` so users are never
 * trapped by a hidden bare-platform rule.
 */
export function toggleSensitiveSource(
  cur: readonly string[] | undefined,
  sourceKey: string,
  allKnownKeys?: readonly string[],
): string[] {
  const key = normalizeSourceKey(sourceKey);
  if (!key) return normalizeSensitiveSources(cur ?? []);
  const list = normalizeSensitiveSources(cur ?? []);
  const sep = key.indexOf(':');
  const barePlatform = sep > 0 ? key.slice(0, sep) : '';
  const hasExact = list.includes(key);
  const hasBare = !!barePlatform && list.includes(barePlatform);
  if (hasExact || hasBare) {
    const out: string[] = [];
    for (const item of list) {
      if (item === key) continue;
      if (barePlatform && item === barePlatform) {
        const prefix = `${barePlatform}:`;
        for (const raw of allKnownKeys ?? []) {
          const k = normalizeSourceKey(raw);
          if (k && k.startsWith(prefix) && k !== key) out.push(k);
        }
        continue;
      }
      out.push(item);
    }
    return normalizeSensitiveSources(out);
  }
  return normalizeSensitiveSources([...list, key]);
}

/** Returns true when a canonical board/source key matches any sensitive entry (exact or bare-platform prefix like `dcard`). */
export function isFeedSourceKeySensitive(
  sourceKey: string | null | undefined,
  settings: SpaceFeedSettings | null | undefined,
): boolean {
  if (!sourceKey || !settings?.sensitiveSources?.length) return false;
  const key = normalizeSourceKey(sourceKey);
  if (!key) return false;
  const sep = key.indexOf(':');
  const barePlatform = sep > 0 ? key.slice(0, sep) : '';
  return settings.sensitiveSources.some((s) => {
    const norm = normalizeSourceKey(s);
    if (!norm) return false;
    return norm === key || (!!barePlatform && norm === barePlatform);
  });
}

/** Returns true when a feed post belongs to a board/source marked sensitive in its Space's feed settings. */
export function isFeedCardSensitive(
  feed: CardFeedSource | null | undefined,
  settings: SpaceFeedSettings | null | undefined,
): boolean {
  if (!feed || !settings?.sensitiveSources?.length) return false;
  return isFeedSourceKeySensitive(feedSourceKey(feed), settings);
}

/** Normalizes a feed mute list (keywords or authors): trims, caps length, deduplicates case-insensitively. */
export function normalizeFeedMuteList(rawList: readonly string[], opts?: { stripLeadingAt?: boolean }): string[] {
  const seen = new Set<string>();
  const outList: string[] = [];
  for (const item of rawList) {
    let trimmed = item.trim();
    if (opts?.stripLeadingAt) trimmed = trimmed.replace(/^@+/, '').trim();
    trimmed = trimmed.slice(0, MAX_FEED_MUTE_LEN);
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      outList.push(trimmed);
      if (outList.length >= MAX_FEED_MUTES) break;
    }
  }
  return outList;
}
const MAX_FEED_MUTE_LEN = 64;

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
const MAX_AUTO_DELETE_SECONDS = 365 * 86_400;

/** Space-wide auto-delete timer options (applies to new non-pinned, non-template entries). */
export const AUTO_DELETE_OPTIONS = [
  { seconds: 0, label: 'Off' },
  { seconds: 86_400, label: '24 hours' },
  { seconds: 604_800, label: '7 days' },
  { seconds: 2_592_000, label: '30 days' },
] as const;

/** Per-entry disappearing message timer presets offered in the composer. */
export const DISAPPEAR_OPTIONS = [
  { seconds: 0, label: 'Off' },
  { seconds: 60, label: '1 minute' },
  { seconds: 300, label: '5 minutes' },
  { seconds: 3_600, label: '1 hour' },
  { seconds: 86_400, label: '24 hours' },
  { seconds: 604_800, label: '7 days' },
] as const;

/** Live location sharing duration presets. */
export const LIVE_LOCATION_OPTIONS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 480, label: '8 hours' },
] as const;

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

  if (obj.icon !== undefined && obj.icon !== null) {
    if (typeof obj.icon !== 'string' || obj.icon.length > 16) return undefined;
    const trimmed = obj.icon.trim();
    if (trimmed) out.icon = trimmed;
  }

  if (obj.defaultLayout !== undefined && obj.defaultLayout !== null) {
    if (typeof obj.defaultLayout !== 'string' || !(SPACE_LAYOUTS as readonly string[]).includes(obj.defaultLayout)) return undefined;
    if (obj.defaultLayout !== 'list') out.defaultLayout = obj.defaultLayout as SpaceLayout;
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

  if (obj.autoDeleteSeconds !== undefined && obj.autoDeleteSeconds !== null) {
    if (
      typeof obj.autoDeleteSeconds !== 'number' ||
      !Number.isFinite(obj.autoDeleteSeconds) ||
      obj.autoDeleteSeconds < 0 ||
      obj.autoDeleteSeconds > MAX_AUTO_DELETE_SECONDS
    ) {
      return undefined;
    }
    const sec = Math.floor(obj.autoDeleteSeconds);
    if (sec > 0) out.autoDeleteSeconds = sec;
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

  if (obj.telegram !== undefined && obj.telegram !== null) {
    const t = obj.telegram as Record<string, unknown>;
    if (typeof t !== 'object' || typeof t.chat !== 'string' || !/^-?\d{1,20}$/.test(t.chat)) return undefined;
    if (t.me !== undefined && (typeof t.me !== 'string' || !/^(user|chat|channel)\d{1,20}$/.test(t.me))) return undefined;
    if (t.saved !== undefined && t.saved !== true) return undefined;
    if (t.personal !== undefined && typeof t.personal !== 'boolean') return undefined;
    out.telegram = { chat: t.chat, ...(t.me ? { me: t.me as string } : {}), ...(t.saved ? { saved: true as const } : {}), ...(typeof t.personal === 'boolean' ? { personal: t.personal } : {}) };
  }

  if (obj.whatsapp !== undefined && obj.whatsapp !== null) {
    if (typeof obj.whatsapp !== 'object' || Array.isArray(obj.whatsapp)) return undefined;
    const w = obj.whatsapp as Record<string, unknown>;
    if (typeof w.chat !== 'string' || !w.chat || w.chat.length > 120) return undefined;
    if (w.me !== undefined && (typeof w.me !== 'string' || w.me.length > 120)) return undefined;
    if (w.personal !== undefined && typeof w.personal !== 'boolean') return undefined;
    out.whatsapp = { chat: w.chat, ...(w.me ? { me: w.me } : {}), ...(typeof w.personal === 'boolean' ? { personal: w.personal } : {}) };
  }

  if (obj.feed !== undefined && obj.feed !== null) {
    if (typeof obj.feed !== 'object' || Array.isArray(obj.feed)) return undefined;
    const f = obj.feed as Record<string, unknown>;
    const parsedFeed: SpaceFeedSettings = {};
    if (f.enabled !== undefined) {
      if (typeof f.enabled !== 'boolean') return undefined;
      if (f.enabled) parsedFeed.enabled = true;
    }
    if (f.defaultMode !== undefined && f.defaultMode !== null) {
      if (f.defaultMode !== 'for-you' && f.defaultMode !== 'latest') return undefined;
      if (f.defaultMode === 'latest') parsedFeed.defaultMode = 'latest';
    }
    if (f.retentionDays !== undefined && f.retentionDays !== null) {
      if (typeof f.retentionDays !== 'number' || !Number.isInteger(f.retentionDays) || f.retentionDays < 0 || f.retentionDays > MAX_FEED_RETENTION_DAYS) {
        return undefined;
      }
      if (f.retentionDays > 0) parsedFeed.retentionDays = f.retentionDays;
    }
    const cleanList = (rawList: unknown, stripLeadingAt = false): string[] | undefined | null => {
      if (rawList === undefined || rawList === null) return null;
      if (!Array.isArray(rawList) || rawList.length > MAX_FEED_MUTES) return undefined;
      for (const item of rawList) {
        if (typeof item !== 'string') return undefined;
      }
      const outList = normalizeFeedMuteList(rawList as string[], { stripLeadingAt });
      return outList.length ? outList : null;
    };
    const kw = cleanList(f.mutedKeywords, false);
    if (kw === undefined) return undefined;
    if (kw) parsedFeed.mutedKeywords = kw;
    const authors = cleanList(f.mutedAuthors, true);
    if (authors === undefined) return undefined;
    if (authors) parsedFeed.mutedAuthors = authors;
    if (f.calmMode !== undefined) {
      if (typeof f.calmMode !== 'boolean') return undefined;
      if (f.calmMode) parsedFeed.calmMode = true;
    }
    if (f.dcardBoards !== undefined && f.dcardBoards !== null) {
      if (!Array.isArray(f.dcardBoards) || f.dcardBoards.length > MAX_DCARD_BOARDS) return undefined;
      for (const item of f.dcardBoards) {
        if (typeof item !== 'string') return undefined;
      }
      const normalizedBoards = normalizeDcardBoardList(f.dcardBoards as string[]);
      if (normalizedBoards.length) parsedFeed.dcardBoards = normalizedBoards;
    }
    if (f.dcardPostsPerBoard !== undefined && f.dcardPostsPerBoard !== null) {
      if (typeof f.dcardPostsPerBoard !== 'number' || !Number.isInteger(f.dcardPostsPerBoard) || f.dcardPostsPerBoard < 5 || f.dcardPostsPerBoard > 40) {
        return undefined;
      }
      if (f.dcardPostsPerBoard !== 20) parsedFeed.dcardPostsPerBoard = f.dcardPostsPerBoard;
    }
    if (f.dcardAutoSyncMinutes !== undefined && f.dcardAutoSyncMinutes !== null) {
      if (typeof f.dcardAutoSyncMinutes !== 'number' || !Number.isInteger(f.dcardAutoSyncMinutes) || ![0, 30, 60, 180].includes(f.dcardAutoSyncMinutes)) {
        return undefined;
      }
      if (f.dcardAutoSyncMinutes > 0) parsedFeed.dcardAutoSyncMinutes = f.dcardAutoSyncMinutes;
    }
    if (f.dcardHotPrefetchLimit !== undefined && f.dcardHotPrefetchLimit !== null) {
      if (
        typeof f.dcardHotPrefetchLimit !== 'number' ||
        !Number.isInteger(f.dcardHotPrefetchLimit) ||
        ![0, 10, 30].includes(f.dcardHotPrefetchLimit)
      ) {
        return undefined;
      }
      if (f.dcardHotPrefetchLimit !== 0) parsedFeed.dcardHotPrefetchLimit = f.dcardHotPrefetchLimit as 10 | 30;
    }
    if (f.sensitiveSources !== undefined && f.sensitiveSources !== null) {
      if (!Array.isArray(f.sensitiveSources) || f.sensitiveSources.length > MAX_SENSITIVE_SOURCES) return undefined;
      for (const item of f.sensitiveSources) {
        if (typeof item !== 'string') return undefined;
      }
      const normalizedSensitive = normalizeSensitiveSources(f.sensitiveSources as string[]);
      if (normalizedSensitive.length) parsedFeed.sensitiveSources = normalizedSensitive;
    }
    if (f.summaryLang !== undefined && f.summaryLang !== null) {
      if (typeof f.summaryLang !== 'string') return undefined;
      const trimmed = f.summaryLang.trim();
      if (trimmed) {
        const canonical = canonicalFeedLang(trimmed);
        if (!canonical) return undefined;
        parsedFeed.summaryLang = canonical;
      }
    }
    if (Object.keys(parsedFeed).length) out.feed = parsedFeed;
  }

  return Object.keys(out).length ? out : null;
}

/**
 * Whether a space is one's Telegram Saved Messages, the chat with oneself: marked so, or (one linked before the mark)
 * the chat whose ID is one's own, its `me` being `user` and that ID. Everything in it is one's own, so it reads as a
 * feed, not two sides.
 */
export const isSavedMessages = (v: { chat?: VaultChatSettings | null }): boolean => {
  const t = v.chat?.telegram;
  return !!t && (!!t.saved || t.me === `user${t.chat}`);
};

/** Whether a space shows as a chat: shared with others, or a Telegram/WhatsApp chat imported into it. */
export const isChatSpace = (v: { members?: number; chat?: VaultChatSettings | null }): boolean => (v.members ?? 1) > 1 || !!v.chat?.telegram || !!v.chat?.whatsapp;

/**
 * Whether a space is a dedicated read-only Feed Space (created via "From a feed source" or configured with
 * `chat.feed`). Telegram/WhatsApp chat imports never count as Feed Spaces.
 */
export const isFeedSpace = (v: { chat?: VaultChatSettings | null } | null | undefined): boolean =>
  !!v?.chat?.feed && !v.chat.telegram && !v.chat.whatsapp;

/**
 * Whether a chat is with one other person, so its entries needn't say who wrote them, as Telegram and WhatsApp leave
 * names out of a chat with one person: a Telegram/WhatsApp chat with a person (as recorded, else by at most one other
 * having written in it, `others`), or a space shared by two.
 */
export function isOneOnOne(v: { members?: number; chat?: VaultChatSettings | null }, others: number): boolean {
  if (!isChatSpace(v) || isSavedMessages(v)) return false;
  const personal = v.chat?.telegram?.personal ?? v.chat?.whatsapp?.personal;
  if (personal !== undefined) return personal;
  return (v.members ?? 1) <= 2 && others <= 1;
}

export const isVaultAdmin = (role: VaultRole | undefined): boolean => role === undefined || role === 'owner' || role === 'admin';

/** How long someone with this role waits between messages in a space; 0 without slow mode, and for its admins. */
export const slowSecondsFor = (role: VaultRole | undefined, chat?: VaultChatSettings | null): number => (isVaultAdmin(role) ? 0 : (chat?.slowModeSeconds ?? 0));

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
  if (seconds >= 86_400) return `${Math.round(seconds / 86_400)}d`;
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

/** Compact remaining time label for disappearing entries and live location banners (e.g. "45s", "12m", "5h", "3d"). */
export function formatCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return '0s';
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHr = Math.ceil(totalMin / 60);
  if (totalHr < 48) return `${totalHr}h`;
  return `${Math.ceil(totalHr / 24)}d`;
}

/** Effective expiry epoch ms for a card, taking the earliest deadline between per-entry `expiresAt` and space-level `autoDeleteSeconds`. */
export function effectiveExpiresAt(
  card: { type?: string; createdAt: number; expiresAt?: number | null; pinnedAt?: number | null; archived?: boolean; template?: boolean; service?: unknown },
  chat?: VaultChatSettings | null,
): number | null {
  const cardExp = typeof card.expiresAt === 'number' && Number.isFinite(card.expiresAt) && card.expiresAt > 0 ? card.expiresAt : null;
  const autoSec = chat?.autoDeleteSeconds;
  const spaceExp =
    autoSec &&
    autoSec > 0 &&
    card.type !== 'tag' &&
    !card.pinnedAt &&
    !card.archived &&
    !card.template &&
    !card.service
      ? card.createdAt + autoSec * 1000
      : null;
  if (cardExp !== null && spaceExp !== null) return Math.min(cardExp, spaceExp);
  return cardExp ?? spaceExp;
}

/** Whether a card is an active (not expired, not stopped) live location share at `now`. */
export function isActiveLiveLocation(
  card: { location?: { lat: number; lng: number } | null; liveLocation?: { active: boolean; expiresAt: number } | null },
  now = Date.now(),
): boolean {
  return !!card.location && !!card.liveLocation?.active && card.liveLocation.expiresAt > now;
}

/** Normalizes a feed author name or mute rule to a canonical base key (strips leading `@` and parenthetical PTT nicknames). */
export function normalizeFeedAuthorMatchKey(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/\s*\(.*\)\s*$/, '').trim();
  return stripped || trimmed;
}

/**
 * Tapestry soft-mute muffler matcher: returns a human-readable mute reason (e.g. `"@noisy"` or `"spoilers"`)
 * when a feed post matches the Space's `mutedAuthors` or `mutedKeywords`, or `null` if not muted.
 */
export function feedMuteReason(
  feed: { author?: string; source?: string } | null | undefined,
  textHaystack: string,
  settings: SpaceFeedSettings | null | undefined,
): string | null {
  if (!feed || !settings) return null;
  if (settings.mutedAuthors?.length) {
    const norm = (s: string) => s.trim().replace(/^@+/, '').toLowerCase();
    const author = feed.author && !isGenericAnonymousAuthor(feed.author) ? norm(feed.author) : '';
    const authorBase = author ? normalizeFeedAuthorMatchKey(feed.author) : '';
    const source = feed.source ? norm(feed.source) : '';
    for (const muted of settings.mutedAuthors) {
      const m = norm(muted);
      const mBase = normalizeFeedAuthorMatchKey(muted);
      if (!m) continue;
      if (author && (author === m || (authorBase && mBase && authorBase === mBase))) {
        const display = muted.trim().replace(/\s*\(.*\)\s*$/, '').trim() || muted.trim();
        return display.startsWith('@') ? display : `@${display}`;
      }
      if (source && source === m) {
        return muted.replace(/^@+/, '');
      }
    }
  }
  if (settings.mutedKeywords?.length && textHaystack) {
    const lower = textHaystack.toLowerCase();
    for (const kw of settings.mutedKeywords) {
      if (lower.includes(kw.toLowerCase())) return kw;
    }
  }
  return null;
}
