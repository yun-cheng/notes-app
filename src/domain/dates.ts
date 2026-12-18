/** Dates are local calendar days stored as YYYY-MM-DD keys, never UTC instants. */

export const MINUTE = 60_000;
export const DAY = 86_400_000;

const pad = (n: number) => String(n).padStart(2, '0');

export function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function isDateKey(s: string | undefined | null): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return toDateKey(parseDateKey(s)) === s;
}

/** Anchored at noon so a daylight-saving change can't move it to another day. */
export function parseDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

export function addDays(key: string, days: number): string {
  const d = parseDateKey(key);
  d.setDate(d.getDate() + days);
  return toDateKey(d);
}

/** How many days from one date key to another: 1 from today to tomorrow. */
export function daysBetween(from: string, to: string): number {
  return Math.round((parseDateKey(to).getTime() - parseDateKey(from).getTime()) / DAY);
}

export function monthKey(key: string): string {
  return key.slice(0, 7);
}

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1, 12);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** Six rows of seven date keys covering the month. weekStart: 0 = Sunday, 1 = Monday. */
export function monthGrid(month: string, weekStart: number): string[] {
  const first = parseDateKey(`${month}-01`);
  const offset = (first.getDay() - weekStart + 7) % 7;
  const start = addDays(toDateKey(first), -offset);
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

const formats = new Map<string, Intl.DateTimeFormat>();
function getFormat(opts: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(opts)}`;
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat(locale, opts)));
  return format;
}

/**
 * A date (or a time) written as the locale writes it, as `toLocaleDateString` does, with a formatter made once for
 * each locale and set of options: making one is slow, and a long page writes thousands of dates.
 */
export function formatDate(date: Date, opts: Intl.DateTimeFormatOptions, locale?: string): string {
  return getFormat(opts, locale).format(date);
}

export function formatDay(key: string, locale?: string): string {
  return formatDate(parseDateKey(key), { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }, locale);
}

export function formatMonth(month: string, locale?: string): string {
  return formatDate(parseDateKey(`${month}-01`), { month: 'long', year: 'numeric' }, locale);
}

/** "Today", "Tomorrow", "Yesterday", or a short date. */
export function relativeDay(key: string, today: string, locale?: string): string {
  if (key === today) return 'Today';
  if (key === addDays(today, 1)) return 'Tomorrow';
  if (key === addDays(today, -1)) return 'Yesterday';
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };
  if (key.slice(0, 4) !== today.slice(0, 4)) opts.year = 'numeric';
  return formatDate(parseDateKey(key), opts, locale);
}

/** A time of day as stored: `HH:MM`, 24-hour, local. */
export function isTimeKey(s: unknown): s is string {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/** `15:00`, `9:30`, `3pm`, `3:30pm`, `9am` or `9a` as a time key. A bare number isn't a time. */
export function parseTime(word: string): string | null {
  const m = /^(\d{1,2})(?::(\d{2}))?([ap]m?)?$/i.exec(word);
  if (!m || (!m[2] && !m[3])) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  if (minute > 59) return null;
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[3][0].toLowerCase() === 'p' ? 12 : 0);
  } else if (hour > 23) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/** The time key of a moment, for comparing with a stored time. */
export function toTimeKey(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "3:00 PM" or "15:00", as the locale writes times. */
/** A moment (milliseconds since 1970) as the clock time it was: "3:05 PM". */
export function formatClock(ms: number, locale?: string): string {
  return formatDate(new Date(ms), { hour: 'numeric', minute: '2-digit' }, locale);
}

/** A moment as its day and clock time: "Nov 3, 2026, 3:05 PM". */
export function formatMoment(ms: number, locale?: string): string {
  return formatDate(new Date(ms), { dateStyle: 'medium', timeStyle: 'short' }, locale);
}

/**
 * Two days as one short range, with the year when either isn't this one: "Nov 3 – 9", "Dec 28, 2026 – Jan 3, 2027".
 * `compact`, for a phone's width, leaves the years off a range across New Year ("Dec 28 – Jan 3"), whose months
 * already place it; a range wholly in another year keeps its one year ("Feb 1 – 14, 2027").
 */
export function formatRange(
  from: string,
  to: string,
  today: string,
  options?: { locale?: string; compact?: boolean },
): string {
  const { locale, compact = false } = options ?? {};
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  const fromYear = from.slice(0, 4);
  const toYear = to.slice(0, 4);
  if (compact && fromYear !== toYear) {
    // `formatRange` puts the years back across a year boundary whatever the options say, so each end is formatted on
    // its own. Its separator is a plain " – ", not the locale's own (thin spaces in recent ICU), a difference too small to see.
    const fmt = getFormat(opts, locale);
    return `${fmt.format(parseDateKey(from))} – ${fmt.format(parseDateKey(to))}`;
  }
  const year = today.slice(0, 4);
  if (fromYear !== year || toYear !== year) opts.year = 'numeric';
  return getFormat(opts, locale).formatRange(parseDateKey(from), parseDateKey(to));
}

export function formatTime(key: string, locale?: string): string {
  const [h, m] = key.split(':').map(Number);
  return formatDate(new Date(2000, 0, 1, h, m), { hour: 'numeric', minute: '2-digit' }, locale);
}

/** `relativeDay` for the middle of a sentence: "due today", but "due Tue, Nov 10". */
export function relativeDayInSentence(key: string, today: string, locale?: string): string {
  const day = relativeDay(key, today, locale);
  return /^(Today|Tomorrow|Yesterday)$/.test(day) ? day.toLowerCase() : day;
}
