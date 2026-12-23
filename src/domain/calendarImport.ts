import { textToDoc } from './content';
import { localInstant } from './reminders';
import type { JSONNode } from './types';

/** Normalized calendar event shared across Google Calendar API pulls and RFC 5545 `.ics` parsing. */
export interface CalendarEvent {
  id: string;
  uid: string;
  summary: string;
  description: string;
  location: string | null;
  htmlLink: string | null;
  /** Local YYYY-MM-DD start date. */
  startDate: string;
  /** Optional HH:MM start time (null for all-day events). */
  startTime: string | null;
  /** Inclusive YYYY-MM-DD end date. */
  endDate: string;
  /** Optional HH:MM end time (null for all-day events). */
  endTime: string | null;
  allDay: boolean;
  cancelled: boolean;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface ParsedIcsCalendar {
  name: string;
  events: CalendarEvent[];
}

export interface LinkedCalendarSource {
  /** URL-safe deterministic source ID (`gcal:<20 hex>` or `ics:<20 hex>`). */
  id: string;
  provider: 'google_calendar' | 'ics';
  /** Google Calendar ID or normalized HTTPS `.ics` URL. */
  sourceKey: string;
  title: string;
  vaultId: string;
  lastSyncedAt: number;
  updatedAt: number;
}

export interface RemoteCalendarLink {
  provider: string;
  sourceId: string;
  sourceType: string;
  title: string;
  vaultId: string;
  lastSyncedAt: number;
  meta: Record<string, unknown> | null;
  deleted: boolean;
  updatedAt: number;
}

async function shaHex(input: string, bytes: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));
  let hex = '';
  for (let i = 0; i < bytes; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

/** Deterministic URL-safe source ID (`gcal:<20 hex>` or `ics:<20 hex>`) matching Android & Apple byte-for-byte. */
export async function calendarSourceId(kind: 'gcal' | 'ics', key: string): Promise<string> {
  return `${kind}:${await shaHex(`${kind}:${key.trim()}`, 10)}`;
}

/** Deterministic card ID (`cal-<24 hex>`) matching Android & Apple byte-for-byte. */
export async function calendarEventCardId(vaultId: string, sourceId: string, eventUid: string): Promise<string> {
  return `cal-${await shaHex(`cal:${vaultId}\0${sourceId}\0${eventUid}`, 12)}`;
}

function unescapeIcsText(raw: string): string {
  return raw.replace(/\\([nN,;\\])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch)).trim();
}

function indexOfColonOutsideQuotes(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

const MAX_ICS_CHARS = 10 * 1024 * 1024;
const MAX_ICS_EVENTS = 10_000;
const MAX_ICS_PROP_LEN = 64 * 1024;
const MAX_DTF_CACHE = 128;
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (fmt) return fmt;
  fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  if (dtfCache.size >= MAX_DTF_CACHE) {
    const firstKey = dtfCache.keys().next().value;
    if (firstKey !== undefined) dtfCache.delete(firstKey);
  }
  dtfCache.set(timeZone, fmt);
  return fmt;
}

function extractParam(params: string, paramName: string): string | null {
  if (!params) return null;
  const target = paramName.toUpperCase();
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i <= params.length; i++) {
    const ch = params[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if ((ch === ';' || i === params.length) && !inQuotes) {
      const part = params.slice(start, i).trim();
      start = i + 1;
      const eq = part.indexOf('=');
      if (eq > 0 && part.slice(0, eq).trim().toUpperCase() === target) {
        const raw = part.slice(eq + 1).trim();
        const unquoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
        return unquoted.trim() || null;
      }
    }
  }
  return null;
}

function hasDateValueParam(params: string): boolean {
  return extractParam(params, 'VALUE')?.toUpperCase() === 'DATE';
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  if (!Number.isFinite(d.getTime()) || d.getUTCFullYear() < 0 || d.getUTCFullYear() > 9999) return dateKey;
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function extractTzidParam(params: string): string | null {
  return extractParam(params, 'TZID');
}

/** Parses a positive RFC 5545 DURATION (e.g. P2W, P1DT2H30M, PT45M) into total milliseconds. */
function parsePositiveDurationMs(raw: string): number | null {
  const v = raw.trim().toUpperCase();
  const m = /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(v);
  if (!m || v === 'P' || v === '+P' || v === 'PT' || v === '+PT') return null;
  const weeks = Number(m[1] ?? 0);
  const days = Number(m[2] ?? 0);
  const hours = Number(m[3] ?? 0);
  const mins = Number(m[4] ?? 0);
  const secs = Number(m[5] ?? 0);
  const totalSec = (((weeks * 7 + days) * 24 + hours) * 60 + mins) * 60 + secs;
  // Cap at 10 years to avoid runaway dates.
  if (!Number.isFinite(totalSec) || totalSec <= 0 || totalSec > 10 * 366 * 86_400) return null;
  return totalSec * 1000;
}

function parseFixedOffsetMs(tzid: string): number | null {
  const m = /^(?:UTC|GMT)([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(tzid.trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = Number(m[2]);
  const mins = Number(m[3] ?? 0);
  if (hours > 14 || mins > 59) return null;
  return sign * (hours * 60 + mins) * 60_000;
}

function formatInstantInZone(ms: number, timeZone?: string): { date: string; time: string } | null {
  if (!Number.isFinite(ms)) return null;
  if (timeZone) {
    try {
      const parts = getDateTimeFormatter(timeZone).formatToParts(new Date(ms));
      let year = '', month = '', day = '', hour = '', minute = '';
      for (const p of parts) {
        if (p.type === 'year') year = p.value;
        else if (p.type === 'month') month = p.value;
        else if (p.type === 'day') day = p.value;
        else if (p.type === 'hour') hour = p.value;
        else if (p.type === 'minute') minute = p.value;
      }
      if (year && month && day && hour && minute) {
        return { date: `${year.padStart(4, '0')}-${month}-${day}`, time: `${hour}:${minute}` };
      }
    } catch {
      // Fall through to host local timezone.
    }
  }
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  return {
    date: `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  };
}

function parseIcsDateValue(
  rawValue: string,
  params: string,
  targetTimeZone?: string,
): { date: string; time: string | null; allDay: boolean; instantMs?: number } | null {
  const v = rawValue.trim();
  const isDateOnly = hasDateValueParam(params) || /^\d{8}$/.test(v);
  if (isDateOnly) {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
    if (!isValidYmd(y, mo, da)) return null;
    return { date: `${m[1]}-${m[2]}-${m[3]}`, time: null, allDay: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(v);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
  const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6] ?? 0);
  if (!isValidYmd(y, mo, da) || hh > 23 || mm > 59 || ss > 60) return null;
  const sec = Math.min(ss, 59);
  if (m[7]?.toUpperCase() === 'Z') {
    const instantMs = Date.UTC(y, mo - 1, da, hh, mm, sec);
    const formatted = formatInstantInZone(instantMs, targetTimeZone);
    return formatted ? { ...formatted, allDay: false, instantMs } : null;
  }
  const tzid = extractTzidParam(params);
  if (tzid) {
    const fixedOffset = parseFixedOffsetMs(tzid);
    if (fixedOffset !== null) {
      const instantMs = Date.UTC(y, mo - 1, da, hh, mm, sec) - fixedOffset;
      const formatted = formatInstantInZone(instantMs, targetTimeZone);
      if (formatted) return { ...formatted, allDay: false, instantMs };
    } else {
      try {
        const instantMs = localInstant(`${m[1]}-${m[2]}-${m[3]}`, `${m[4]}:${m[5]}`, tzid) + sec * 1000;
        const formatted = formatInstantInZone(instantMs, targetTimeZone);
        if (formatted) return { ...formatted, allDay: false, instantMs };
      } catch {
        // Unknown/non-IANA TZID: fall back to floating local wall-clock time.
      }
    }
  }
  return {
    date: `${m[1]}-${m[2]}-${m[3]}`,
    time: `${m[4]}:${m[5]}`,
    allDay: false,
  };
}

/** Parses an RFC 5545 iCalendar (`.ics`) document into normalized `CalendarEvent` entries. */
export function parseIcsCalendar(rawText: string, fallbackName = 'Calendar', opts?: { timeZone?: string }): ParsedIcsCalendar {
  if (rawText.length > MAX_ICS_CHARS) {
    throw new Error('That calendar feed is too large to parse (over 10 MB).');
  }
  // RFC 5545 section 3.1: unfold CRLF/LF followed by a single space or tab.
  const unfolded = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
  const lines = unfolded.split('\n');

  let calName = fallbackName.replace(/\.ics$/i, '').trim() || 'Calendar';
  const events: CalendarEvent[] = [];
  let inEvent = false;
  let subDepth = 0;
  let props: Record<string, { params: string; value: string }> = {};

  const flushEvent = () => {
    if (events.length >= MAX_ICS_EVENTS) return;
    const startProp = props.DTSTART;
    const endProp = props.DTEND;
    const durationProp = props.DURATION;
    const status = (props.STATUS?.value ?? '').trim().toUpperCase();
    const cancelled = status === 'CANCELLED';
    const uidBase = (props.UID?.value ?? '').trim();
    const recId = (props['RECURRENCE-ID']?.value ?? '').trim();
    const summary = unescapeIcsText(props.SUMMARY?.value ?? '') || '(No title)';
    const description = unescapeIcsText(props.DESCRIPTION?.value ?? '');
    const location = unescapeIcsText(props.LOCATION?.value ?? '') || null;
    const rawUrl = (props.URL?.value ?? '').trim();
    const htmlLink = /^https?:\/\//i.test(rawUrl) ? rawUrl : null;

    const startParsed = startProp ? parseIcsDateValue(startProp.value, startProp.params, opts?.timeZone) : null;
    if (!startParsed && (!cancelled || !uidBase)) return;

    const startDate = startParsed?.date ?? '';
    const startTime = startParsed?.time ?? null;
    const allDay = startParsed?.allDay ?? false;
    let endParsed = endProp ? parseIcsDateValue(endProp.value, endProp.params, opts?.timeZone) : null;
    if (!endParsed && startParsed && durationProp) {
      const durMs = parsePositiveDurationMs(durationProp.value);
      if (durMs !== null) {
        if (allDay) {
          const days = Math.max(1, Math.ceil(durMs / 86_400_000));
          endParsed = { date: shiftDateKey(startDate, days), time: null, allDay: true };
        } else if (startParsed.instantMs !== undefined) {
          const formatted = formatInstantInZone(startParsed.instantMs + durMs, opts?.timeZone);
          if (formatted) endParsed = { ...formatted, allDay: false };
        } else if (startDate && startTime) {
          const [y, mo, da] = startDate.split('-').map(Number);
          const [hh, mm] = startTime.split(':').map(Number);
          const endDt = new Date(Date.UTC(y, mo - 1, da, hh, mm) + durMs);
          if (Number.isFinite(endDt.getTime()) && endDt.getUTCFullYear() <= 9999) {
            endParsed = {
              date: `${String(endDt.getUTCFullYear()).padStart(4, '0')}-${String(endDt.getUTCMonth() + 1).padStart(2, '0')}-${String(endDt.getUTCDate()).padStart(2, '0')}`,
              time: `${String(endDt.getUTCHours()).padStart(2, '0')}:${String(endDt.getUTCMinutes()).padStart(2, '0')}`,
              allDay: false,
            };
          }
        }
      }
    }

    let endDate = endParsed?.date ?? startDate;
    let endTime = allDay ? null : (endParsed?.time ?? null);
    if (allDay && endDate > startDate) {
      endDate = shiftDateKey(endDate, -1);
    } else if (!allDay && endTime === '00:00' && endDate > startDate) {
      endDate = shiftDateKey(endDate, -1);
    }
    if (startDate && endDate && endDate < startDate) {
      endDate = startDate;
      endTime = null;
    }

    const uid = uidBase ? (recId ? `${uidBase}#${recId}` : uidBase) : `${startDate}-${startTime ?? 'allday'}-${summary}-${events.length}`;
    events.push({
      id: uid,
      uid,
      summary,
      description,
      location,
      htmlLink,
      startDate,
      startTime,
      endDate: endDate || startDate,
      endTime,
      allDay,
      cancelled,
      createdAt: null,
      updatedAt: null,
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const upper = trimmed.toUpperCase();
    if (upper === 'END:VCALENDAR') {
      inEvent = false;
      subDepth = 0;
      props = {};
      continue;
    }
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true;
      subDepth = 0;
      props = {};
      continue;
    }
    if (upper === 'END:VEVENT' && inEvent) {
      flushEvent();
      inEvent = false;
      subDepth = 0;
      props = {};
      continue;
    }
    if (inEvent) {
      if (upper.startsWith('BEGIN:')) {
        subDepth++;
        continue;
      }
      if (upper.startsWith('END:')) {
        if (subDepth > 0) subDepth--;
        continue;
      }
      // Ignore properties inside nested sub-components (e.g., BEGIN:VALARM ... END:VALARM).
      if (subDepth > 0) continue;
    }
    const colon = indexOfColonOutsideQuotes(line);
    if (colon <= 0) continue;
    const lhs = line.slice(0, colon);
    const rawVal = line.slice(colon + 1);
    const value = rawVal.length > MAX_ICS_PROP_LEN ? rawVal.slice(0, MAX_ICS_PROP_LEN) : rawVal;
    const semi = lhs.indexOf(';');
    const name = (semi >= 0 ? lhs.slice(0, semi) : lhs).trim().toUpperCase();
    const params = semi >= 0 ? lhs.slice(semi + 1) : '';

    if (!inEvent) {
      if (name === 'X-WR-CALNAME') {
        const parsedName = unescapeIcsText(value);
        if (parsedName) calName = parsedName;
      }
      continue;
    }
    props[name] = { params, value };
  }

  return { name: calName, events };
}

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

function cleanEventDescription(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Converts a calendar event's location, description, and link into a TipTap document body. */
export function calendarEventToDoc(ev: CalendarEvent): JSONNode {
  const blocks: JSONNode[] = [];
  if (ev.location) {
    blocks.push({ type: 'paragraph', content: [{ type: 'text', text: `📍 ${ev.location}` }] });
  }
  if (ev.description) {
    const cleanDesc = cleanEventDescription(ev.description);
    if (cleanDesc) {
      const doc = textToDoc(cleanDesc);
      if (Array.isArray(doc.content)) blocks.push(...doc.content);
    }
  }
  if (ev.htmlLink && /^https?:\/\//i.test(ev.htmlLink)) {
    blocks.push({
      type: 'paragraph',
      content: [{ type: 'text', text: ev.htmlLink, marks: [{ type: 'link', attrs: { href: ev.htmlLink } }] }],
    });
  }
  return { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] };
}

/** Reconciles local linked calendar sources with server `/api/integrations/:provider/links` rows. */
export function reconcileCalendarLinks(
  local: LinkedCalendarSource[],
  remote: RemoteCalendarLink[],
): { next: LinkedCalendarSource[]; changed: boolean; pushToServer: LinkedCalendarSource[] } {
  const byId = new Map<string, LinkedCalendarSource>();
  for (const l of local) byId.set(l.id, l);
  const liveRemoteIds = new Set(remote.filter((r) => !r.deleted).map((r) => r.sourceId));
  let changed = false;

  for (const r of remote) {
    const cur = byId.get(r.sourceId);
    if (r.deleted) {
      if (cur && r.updatedAt > Math.max(cur.updatedAt, cur.lastSyncedAt)) {
        byId.delete(r.sourceId);
        changed = true;
      }
      continue;
    }
    const provider: 'google_calendar' | 'ics' = r.provider === 'ics' ? 'ics' : 'google_calendar';
    const metaKey = typeof r.meta?.sourceKey === 'string' ? r.meta.sourceKey : '';
    if (!cur) {
      if (!metaKey) continue;
      byId.set(r.sourceId, {
        id: r.sourceId,
        provider,
        sourceKey: metaKey,
        title: r.title,
        vaultId: r.vaultId,
        lastSyncedAt: r.lastSyncedAt,
        updatedAt: r.updatedAt,
      });
      changed = true;
    } else {
      const mergedLast = Math.max(cur.lastSyncedAt, r.lastSyncedAt);
      const mergedUpdated = Math.max(cur.updatedAt, r.updatedAt);
      const nextTitle = r.updatedAt >= cur.updatedAt && r.title ? r.title : cur.title;
      const nextVault = r.updatedAt >= cur.updatedAt && r.vaultId ? r.vaultId : cur.vaultId;
      const nextKey = r.updatedAt >= cur.updatedAt && metaKey ? metaKey : cur.sourceKey;
      if (
        mergedLast !== cur.lastSyncedAt ||
        mergedUpdated !== cur.updatedAt ||
        nextTitle !== cur.title ||
        nextVault !== cur.vaultId ||
        nextKey !== cur.sourceKey
      ) {
        byId.set(r.sourceId, {
          ...cur,
          sourceKey: nextKey,
          title: nextTitle,
          vaultId: nextVault,
          lastSyncedAt: mergedLast,
          updatedAt: mergedUpdated,
        });
        changed = true;
      }
    }
  }

  const next = [...byId.values()].sort((a, b) => Math.max(b.updatedAt, b.lastSyncedAt) - Math.max(a.updatedAt, a.lastSyncedAt));
  const pushToServer = next.filter((l) => !liveRemoteIds.has(l.id));
  return { next, changed, pushToServer };
}
