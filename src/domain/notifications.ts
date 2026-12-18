import { formatDuration } from './chatSettings';
import { isTimeKey } from './dates';

/** Which chat events in a vault can trigger a notification. */
export type NotifyMode = 'all' | 'replies' | 'off';

/** Recurring quiet hours in local time (HH:MM, 24-hour). `start > end` wraps across midnight (e.g. 22:00–08:00). */
export interface QuietSchedule {
  start: string;
  end: string;
  /** Days of week (0 = Sunday .. 6 = Saturday). Omitted or empty means every day. */
  days?: number[];
}

/** One member's notification settings for a single vault. */
export interface VaultNotify {
  /** Missing: as the account's default (`effectiveNotify`), every message unless set otherwise there. */
  mode?: NotifyMode;
  /** Minimum seconds between notifications for this vault (0 = every message). */
  throttleSeconds?: number;
  /** Temporary silence until this UTC epoch millisecond timestamp. */
  mutedUntil?: number | null;
  /** Recurring quiet hours schedule. */
  quiet?: QuietSchedule | null;
  /** Preferred IANA time zone for evaluating `quiet` (falls back to subscription or device time zone). */
  timeZone?: string | null;
}

export const THROTTLE_OPTIONS = [
  { seconds: 0, label: 'Every message' },
  { seconds: 30, label: 'At most every 30s' },
  { seconds: 60, label: 'At most every 1 min' },
  { seconds: 300, label: 'At most every 5 min' },
  { seconds: 900, label: 'At most every 15 min' },
  { seconds: 3600, label: 'At most every 1 hour' },
] as const;

export const MUTE_DURATIONS = [
  { label: '15 min', ms: 15 * 60_000 },
  { label: '1 hour', ms: 60 * 60_000 },
  { label: '8 hours', ms: 8 * 60 * 60_000 },
  { label: '24 hours', ms: 24 * 60 * 60_000 },
  { label: '1 week', ms: 7 * 24 * 60 * 60_000 },
] as const;

const MAX_THROTTLE_SECONDS = 86_400;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Validates and normalizes a `VaultNotify` object from API input or storage; returns undefined if invalid. */
export function parseVaultNotify(raw: unknown): VaultNotify | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: VaultNotify = {};

  if (obj.mode !== undefined) {
    if (obj.mode !== 'all' && obj.mode !== 'replies' && obj.mode !== 'off') return undefined;
    // Kept when it's every message too: missing means the account's default, which may be another (since 2026-12-05).
    out.mode = obj.mode;
  }

  if (obj.throttleSeconds !== undefined && obj.throttleSeconds !== null) {
    if (typeof obj.throttleSeconds !== 'number' || !Number.isFinite(obj.throttleSeconds) || obj.throttleSeconds < 0 || obj.throttleSeconds > MAX_THROTTLE_SECONDS) {
      return undefined;
    }
    const sec = Math.floor(obj.throttleSeconds);
    if (sec > 0) out.throttleSeconds = sec;
  }

  if (obj.mutedUntil !== undefined && obj.mutedUntil !== null) {
    if (typeof obj.mutedUntil !== 'number' || !Number.isSafeInteger(obj.mutedUntil) || obj.mutedUntil < 0) return undefined;
    if (obj.mutedUntil > 0) out.mutedUntil = obj.mutedUntil;
  }

  if (obj.quiet !== undefined && obj.quiet !== null) {
    if (typeof obj.quiet !== 'object' || Array.isArray(obj.quiet)) return undefined;
    const q = obj.quiet as Record<string, unknown>;
    if (!isTimeKey(q.start) || !isTimeKey(q.end)) return undefined;
    const schedule: QuietSchedule = { start: q.start, end: q.end };
    if (q.days !== undefined && q.days !== null) {
      if (!Array.isArray(q.days)) return undefined;
      const days = [...new Set(q.days.map((d) => (typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6 ? d : -1)))];
      if (days.includes(-1)) return undefined;
      days.sort((a, b) => a - b);
      if (days.length > 0 && days.length < 7) schedule.days = days;
    }
    out.quiet = schedule;
  }

  if (obj.timeZone !== undefined && obj.timeZone !== null) {
    if (!validTimeZone(obj.timeZone)) return undefined;
    out.timeZone = obj.timeZone;
  }

  return Object.keys(out).length ? out : null;
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function localClock(now: number, timeZone: string): { weekday: number; minutes: number } {
  const zone = validTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const weekday = WEEKDAYS[parts.find((p) => p.type === 'weekday')?.value ?? 'Sun'] ?? 0;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return { weekday, minutes: hour * 60 + minute };
}

/** This device's time zone, which quiet hours are kept in: UTC when it can't be told. */
export function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** When a temporary mute ends: a time today, else the date and time. */
export function mutedUntilLabel(mutedUntil: number, now: number): string {
  const d = new Date(mutedUntil);
  return new Date(now).toDateString() === d.toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Whether `now` falls inside the recurring quiet hours schedule in `timeZone`. */
export function isQuietNow(quiet: QuietSchedule, now: number, timeZone: string): boolean {
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  const { weekday, minutes } = localClock(now, timeZone);
  const days = quiet.days && quiet.days.length > 0 ? quiet.days : null;
  if (start < end) {
    if (days && !days.includes(weekday)) return false;
    return minutes >= start && minutes < end;
  }
  // Overnight window (e.g. 22:00–08:00): evening half belongs to today, post-midnight half belongs to yesterday's day.
  if (minutes >= start) return !days || days.includes(weekday);
  if (minutes < end) {
    const yesterday = (weekday + 6) % 7;
    return !days || days.includes(yesterday);
  }
  return false;
}

/** Whether notifications for this vault are currently silenced (off, temporarily muted, or inside quiet hours). */
export function isMutedNow(notify: VaultNotify | null | undefined, now: number, timeZone: string): boolean {
  if (!notify) return false;
  if (notify.mode === 'off') return true;
  if (notify.mutedUntil && notify.mutedUntil > now) return true;
  if (notify.quiet && isQuietNow(notify.quiet, now, validTimeZone(notify.timeZone) ? notify.timeZone : timeZone)) return true;
  return false;
}

export interface NotifyCheck {
  isReplyToMe: boolean;
  lastNotifiedAt: number | null;
  now: number;
  timeZone: string;
}

/** Evaluates all per-vault notification rules (mode, temporary mute, quiet schedule, and throttle). */
export function shouldNotifyVault(notify: VaultNotify | null | undefined, check: NotifyCheck): boolean {
  if (notify?.mode === 'replies' && !check.isReplyToMe) return false;
  if (isMutedNow(notify, check.now, check.timeZone)) return false;
  const throttle = notify?.throttleSeconds ?? 0;
  if (throttle > 0 && check.lastNotifiedAt !== null && check.lastNotifiedAt !== undefined && check.now - check.lastNotifiedAt < throttle * 1000) return false;
  return true;
}

/** Concise human-readable summary of a vault's notification state. */
export function describeNotify(notify: VaultNotify | null | undefined, now: number, timeZone: string): string {
  if (!notify) return 'All messages';
  if (notify.mode === 'off') return 'Off';
  if (notify.mutedUntil && notify.mutedUntil > now) return `Muted until ${mutedUntilLabel(notify.mutedUntil, now)}`;
  const parts: string[] = [notify.mode === 'replies' ? 'Replies only' : 'All messages'];
  if (notify.throttleSeconds && notify.throttleSeconds > 0) parts.push(`every ${formatDuration(notify.throttleSeconds)}`);
  if (notify.quiet) {
    parts.push(isQuietNow(notify.quiet, now, validTimeZone(notify.timeZone) ? notify.timeZone : timeZone) ? `Quiet until ${notify.quiet.end}` : `Quiet ${notify.quiet.start}–${notify.quiet.end}`);
  }
  return parts.join(' · ');
}

/** The account's default for its shared spaces, as stored: null is every message. */
export const parseNotifyMode = (raw: unknown): NotifyMode | null | undefined =>
  raw === null ? null : raw === 'all' || raw === 'replies' || raw === 'off' ? raw : undefined;

export const NOTIFY_MODES: Record<NotifyMode, string> = { all: 'All messages', replies: 'Replies to me', off: 'Off' };

/** A space's settings with its mode as it stands: its own, or else the account's default, or every message. */
export function effectiveNotify(notify: VaultNotify | null | undefined, fallback: NotifyMode | null | undefined): VaultNotify {
  return { ...(notify ?? {}), mode: notify?.mode ?? fallback ?? 'all' };
}
