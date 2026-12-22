import { plainText } from './content';
import { isDateKey, isTimeKey } from './dates';
import { isRepeat } from './repeat';
import type { Card, Repeat, TodoCard } from './types';

function repeatToRrule(repeat: Repeat): string {
  if (repeat.unit === 'weekday') return 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
  const freq = repeat.unit === 'day' ? 'DAILY' : repeat.unit === 'week' ? 'WEEKLY' : repeat.unit === 'month' ? 'MONTHLY' : 'YEARLY';
  return repeat.every > 1 ? `FREQ=${freq};INTERVAL=${repeat.every}` : `FREQ=${freq}`;
}

function escapeIcs(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function utf8BytesOfChar(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/** RFC 5545 §3.1: fold lines longer than 75 UTF-8 octets with CRLF + single space. */
function foldIcsLine(line: string): string {
  let total = 0;
  for (const ch of line) total += utf8BytesOfChar(ch);
  if (total <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of line) {
    const b = utf8BytesOfChar(ch);
    if (curBytes + b > 75 && cur.length > 0) {
      out.push(cur);
      cur = ' ' + ch;
      curBytes = 1 + b;
    } else {
      cur += ch;
      curBytes += b;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out.join('\r\n');
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function addOneHour(dateKey: string, timeKey: string): { date: string; time: string } {
  const m = /^(\d{2}):(\d{2})$/.exec(timeKey);
  if (!m) return { date: dateKey, time: timeKey };
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 23) return { date: dateKey, time: `${String(hh + 1).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
  return { date: shiftDateKey(dateKey, 1), time: `00:${String(mm).padStart(2, '0')}` };
}

function icsUtcStamp(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * Generates an RFC 5545 `.ics` iCalendar document from dated Todo cards so they can be imported into or subscribed
 * from Apple Calendar, Google Calendar, or Outlook.
 */
export function todosToIcs(
  cards: Card[],
  opts?: { calendarName?: string; includeDone?: boolean; now?: number; titleOf?: (id: string, fallback: string) => string },
): string {
  const calName = (opts?.calendarName ?? 'Notes Todos').trim() || 'Notes Todos';
  const includeDone = opts?.includeDone ?? false;
  const nowMs = opts?.now ?? Date.now();
  const fallbackStamp = icsUtcStamp(nowMs) ?? '20260101T000000Z';

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Notes App//Todos//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcs(calName)}`,
  ];

  const datedTodos = cards
    .filter(
      (c): c is TodoCard & { due: string } =>
        c.type === 'todo' &&
        !c.deleted &&
        !c.archived &&
        !c.template &&
        !c.viewOnce &&
        !!c.due &&
        isDateKey(c.due) &&
        (includeDone || c.status !== 'done'),
    )
    .sort((a, b) => a.due.localeCompare(b.due));

  for (const card of datedTodos) {
    const validStart = card.start && isDateKey(card.start) && card.start <= card.due ? card.start : card.due;
    const endDate = card.due;
    const text = plainText(card.content, opts?.titleOf);
    const summary = (card.title.trim() || text.split('\n')[0]?.trim() || 'Untitled todo').slice(0, 200);
    const body = text.trim();
    const safeUid = card.id.replace(/[\r\n\s]+/g, '-');
    const stamp = icsUtcStamp(card.updatedAt) ?? fallbackStamp;

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${safeUid}@notes-app`);
    lines.push(`DTSTAMP:${stamp}`);
    if (card.dueTime && isTimeKey(card.dueTime) && validStart === endDate) {
      // Emit floating local time (no Z/TZID) so wall-clock dueTime stays local in subscriber calendars.
      const hhmm = card.dueTime.replace(':', '');
      const end = addOneHour(endDate, card.dueTime);
      lines.push(`DTSTART:${validStart.replace(/-/g, '')}T${hhmm}00`);
      lines.push(`DTEND:${end.date.replace(/-/g, '')}T${end.time.replace(':', '')}00`);
    } else {
      // RFC 5545 all-day DTEND is exclusive (+1 day).
      const exclusiveEnd = shiftDateKey(endDate, 1);
      lines.push(`DTSTART;VALUE=DATE:${validStart.replace(/-/g, '')}`);
      lines.push(`DTEND;VALUE=DATE:${exclusiveEnd.replace(/-/g, '')}`);
    }
    if (isRepeat(card.repeat)) lines.push(`RRULE:${repeatToRrule(card.repeat)}`);
    lines.push(`SUMMARY:${escapeIcs(card.status === 'done' ? `✓ ${summary}` : summary)}`);
    if (body) lines.push(`DESCRIPTION:${escapeIcs(body.slice(0, 4000))}`);
    // RFC 5545 §3.8.1.11: VEVENT allows TENTATIVE | CONFIRMED | CANCELLED (not COMPLETED).
    lines.push('STATUS:CONFIRMED');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}
