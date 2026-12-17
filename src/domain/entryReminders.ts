import { displayTitle } from './content';
import { addDays, addMonths } from './dates';
import { parsePayload } from './payload';
import { whenRange, type When } from './stream';
import type { Card, CardAuthor, CardPayload, NoteCard, TodoCard } from './types';

export interface ReminderPreset {
  id: string;
  label: string;
  /** Short hint shown on the right of the preset row (e.g. "5:20 PM", "Tomorrow 9:00 AM"). */
  hint: string;
  at: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function formatClock(at: number, locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(at));
  } catch {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Telegram-style quick reminder / schedule presets relative to `now`:
 * In 20 min, In 1 hour, In 3 hours, Tonight 8:00 PM (when before 7:30 PM), Tomorrow 9:00 AM, Next Monday 9:00 AM.
 */
export function buildReminderPresets(now = Date.now(), locale?: string): ReminderPreset[] {
  const base = new Date(now);
  const presets: ReminderPreset[] = [];

  const in20 = Math.ceil((now + 20 * MINUTE) / MINUTE) * MINUTE;
  presets.push({ id: '20m', label: 'In 20 minutes', hint: formatClock(in20, locale), at: in20 });

  const in1h = Math.ceil((now + HOUR) / MINUTE) * MINUTE;
  presets.push({ id: '1h', label: 'In 1 hour', hint: formatClock(in1h, locale), at: in1h });

  const in3h = Math.ceil((now + 3 * HOUR) / MINUTE) * MINUTE;
  presets.push({ id: '3h', label: 'In 3 hours', hint: formatClock(in3h, locale), at: in3h });

  const tonight = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 20, 0, 0, 0);
  if (tonight.getTime() - now >= 30 * MINUTE) {
    presets.push({ id: 'tonight', label: 'Tonight', hint: formatClock(tonight.getTime(), locale), at: tonight.getTime() });
  }

  const tomorrow = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 9, 0, 0, 0);
  presets.push({ id: 'tomorrow', label: 'Tomorrow morning', hint: formatClock(tomorrow.getTime(), locale), at: tomorrow.getTime() });

  // Next Monday 9:00 AM (if today is Monday before 8:30 AM, next week's Monday so it's always distinct from Tomorrow).
  const daysToMon = ((8 - base.getDay()) % 7) || 7;
  if (daysToMon > 1) {
    const nextMon = new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysToMon, 9, 0, 0, 0);
    let dayLabel: string;
    try {
      dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }).format(nextMon);
    } catch {
      dayLabel = `${nextMon.getMonth() + 1}/${nextMon.getDate()}`;
    }
    presets.push({ id: 'next-mon', label: 'Next Monday', hint: `${dayLabel}, ${formatClock(nextMon.getTime(), locale)}`, at: nextMon.getTime() });
  }

  return presets;
}

/** Compact human-readable label for a scheduled reminder timestamp (e.g. "in 18m", "5:30 PM", "Tomorrow 9:00 AM", "Dec 21 9:00 AM"). */
export function formatReminderTime(at: number, now = Date.now(), locale?: string): string {
  const diff = at - now;
  if (diff <= 0) return 'Due now';
  if (diff < HOUR) {
    const mins = Math.max(1, Math.round(diff / MINUTE));
    return `in ${mins}m`;
  }
  const d = new Date(at);
  const today = new Date(now);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const clock = formatClock(at, locale);
  if (sameLocalDay(d, today)) return `Today ${clock}`;
  if (sameLocalDay(d, tomorrow)) return `Tomorrow ${clock}`;
  try {
    const day = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
    }).format(d);
    return `${day}, ${clock}`;
  } catch {
    return `${d.toISOString().slice(0, 10)} ${clock}`;
  }
}

/** Shorter label for inline bubble meta chip (e.g. "5:30 PM", "Tomorrow", "Dec 21"). */
export function formatReminderBadge(at: number, now = Date.now(), locale?: string): string {
  const diff = at - now;
  if (diff <= 0) return 'Now';
  if (diff < HOUR) return `${Math.max(1, Math.round(diff / MINUTE))}m`;
  const d = new Date(at);
  const today = new Date(now);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (sameLocalDay(d, today)) return formatClock(at, locale);
  if (sameLocalDay(d, tomorrow)) return `Tomorrow ${formatClock(at, locale)}`;
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(d);
  } catch {
    return d.toISOString().slice(5, 10);
  }
}

/** Formats an epoch ms timestamp into `<input type="date">` local `YYYY-MM-DD`. */
export function toLocalDateInput(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Formats an epoch ms timestamp into `<input type="time">` local `HH:MM`. */
export function toLocalTimeInput(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Parses local `<input type="date">` + `<input type="time">` into an epoch ms timestamp, or null if invalid. */
export function parseLocalDateTime(dateStr: string, timeStr: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const tm = /^(\d{2}):(\d{2})$/.exec(timeStr.trim());
  if (!dm || !tm) return null;
  const [, ys, ms, ds] = dm;
  const [, hs, mins] = tm;
  const y = Number(ys);
  const m = Number(ms);
  const day = Number(ds);
  const h = Number(hs);
  const min = Number(mins);
  if (m < 1 || m > 12 || day < 1 || day > 31 || h > 23 || min > 59) return null;
  const d = new Date(y, m - 1, day, h, min, 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== m - 1 || d.getDate() !== day) return null;
  return d.getTime();
}

/** Extracts a clean 1-line display title from a decoded CardPayload (without requiring a full CardEnvelope). */
export function cardPayloadTitle(parsed: CardPayload): string {
  if (parsed.viewOnce) return 'View-once message';
  if (parsed.type === 'tag') return parsed.title || '';
  return displayTitle({ id: '', vaultId: '', updatedAt: 0, deleted: false, seq: 0, ...parsed } as Card);
}

/** Extracts a readable 1-line preview for a scheduled card payload (or a private label if E2EE ciphertext). */
export function scheduledPayloadPreview(payload: string): string {
  if (payload.startsWith('e1:')) return 'Encrypted scheduled message';
  try {
    const parsed = parsePayload(payload);
    return cardPayloadTitle(parsed) || 'Scheduled entry';
  } catch {
    return 'Scheduled entry';
  }
}

/** Whether this user can schedule/set a reminder for everyone in `vault`. */
export function canRemindEveryone(vault: { members?: number; role?: string } | null | undefined): boolean {
  return !!vault && (vault.members ?? 1) > 1 && vault.role !== 'viewer';
}

/**
 * Date range for filtering future scheduled entries: extends `this-month` and `this-year` past `today`
 * through the end of the current month/year so upcoming scheduled items in that period still match.
 */
export function whenRangeForScheduled(when: When, today: string): [string, string] {
  if (when === 'this-month') {
    const month = today.slice(0, 7);
    const nextMonth = addMonths(month, 1);
    return [`${month}-01`, addDays(`${nextMonth}-01`, -1)];
  }
  if (when === 'this-year') {
    const year = today.slice(0, 4);
    return [`${year}-01-01`, `${year}-12-31`];
  }
  return whenRange(when, today);
}

/** Converts a decoded `CardPayload` + scheduled metadata into a real `NoteCard | TodoCard` for `<EntryBubble>` & filters. */
export function scheduledToCard(
  item: { id: string; vaultId: string; sendAt: number; updatedAt: number },
  decoded: CardPayload | null,
): NoteCard | TodoCard | null {
  if (!decoded || decoded.type === 'tag') return null;
  return {
    ...decoded,
    id: item.id,
    vaultId: item.vaultId,
    updatedAt: item.updatedAt,
    deleted: false,
    seq: 0,
    createdAt: item.sendAt,
  };
}

/** Strips envelope fields from a `NoteCard | TodoCard` so it can be sealed via `keyring.encode` and stored in `scheduled_cards`. */
export function cardToPayload(card: NoteCard | TodoCard): CardPayload {
  const { id: _id, vaultId: _vaultId, updatedAt: _updatedAt, deleted: _deleted, seq: _seq, ...rest } = card;
  return rest;
}

/**
 * Turns an already-sent entry into a clean `CardPayload` ready to be scheduled for a future `sendAt`:
 * keeps content, title, pages, tags, color, location, replyTo, preview, media, and todo metadata,
 * while stripping sent-only state (`archived`, `template`, `pinnedAt`, `telegram`, `reactions`, `viewOnly`, `feed`,
 * `sentTranslation`, `editedAt`, `position`, `service`, `stack`, `call`, `batch`).
 */
export function cardToScheduledPayload(card: NoteCard | TodoCard, sendAt: number, author?: CardAuthor): CardPayload {
  const base = cardToPayload(card);
  const {
    archived: _archived,
    template: _template,
    pinnedAt: _pinnedAt,
    telegram: _telegram,
    reactions: _reactions,
    viewOnly: _viewOnly,
    feed: _feed,
    sentTranslation: _sentTranslation,
    editedAt: _editedAt,
    expiresAt: _expiresAt,
    viewOnce: _viewOnce,
    liveLocation: _liveLocation,
    ...shared
  } = base;
  if (shared.type === 'note') {
    const { service: _service, stack: _stack, call: _call, batch: _batch, ...noteRest } = shared;
    return {
      ...noteRest,
      createdAt: sendAt,
      ...(author ? { author } : {}),
    };
  }
  const { position: _position, ...todoRest } = shared;
  return {
    ...todoRest,
    createdAt: sendAt,
    ...(author ? { author } : {}),
  };
}
