import { textToDoc } from './content';
import type { CardAuthor, CardLocation, JSONNode } from './types';

/**
 * WhatsApp chat export parser: reads both iOS (`[DD/MM/YY, HH:MM:SS] Name: msg`) and Android
 * (`DD/MM/YY, HH:MM - Name: msg`) `_chat.txt` / `.txt` exports plus attached media inside an exported ZIP or folder.
 */

export type WhatsAppMediaKind = 'photo' | 'sticker' | 'video' | 'audio' | 'file';

export interface WhatsAppMessage {
  /** Index within the parsed export (used to disambiguate identical messages within the same second). */
  seq: number;
  at: number;
  sender: string | null;
  text: string;
  attachment?: { filename: string; kind: WhatsAppMediaKind };
  location?: CardLocation;
  edited?: boolean;
  service?: boolean;
}

export interface WhatsAppSender {
  name: string;
  count: number;
}

export interface ParsedWhatsAppChat {
  name: string;
  chatKey: string;
  messages: WhatsAppMessage[];
  senders: WhatsAppSender[];
  personal: boolean;
  mediaCount: number;
  firstAt?: number;
  lastAt?: number;
}

const DIRECTIONAL = /[\ufeff\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const NBSP = /[\u00a0\u202f]/g;

// Matches iOS: "[12/31/25, 10:30:15 PM] rest" or "[31.12.2025, 22:30:15] rest" or "[31/12/25, 10:30 p. m.] rest"
const IOS_LINE = /^\[(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\]\s*(.*)$/;
// Matches Android: "12/31/25, 10:30 PM - rest" or "31/12/2025, 22:30 - rest" or "2025-12-31, 22:30 - rest"
const ANDROID_LINE = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\s+[-–]\s+(.*)$/;

const IOS_ATTACH = /<attached:\s*([^>]+?)>/i;
const ANDROID_ATTACH = /^([^\n]+\.[a-z0-9]{2,6})\s*\(file attached\)\s*/i;
const EDITED_SUFFIX = /\s*<This message was edited>\s*$/i;
const DELETED_BODY = /^(You deleted this message|This message was deleted)\.?$/i;
const ENCRYPTION_NOTICE = /messages and calls are end-to-end encrypted/i;
const MAPS_COORD = /https?:\/\/(?:maps\.google\.com|www\.google\.com\/maps)[^\s]*?(?:[?&]q=|@)(-?\d+\.\d+),(-?\d+\.\d+)/i;

interface RawHeader {
  a: number;
  b: number;
  c: number;
  hour: number;
  minute: number;
  second: number;
  ampm?: string;
  rest: string;
}

function matchHeader(line: string): RawHeader | null {
  const m = IOS_LINE.exec(line) ?? ANDROID_LINE.exec(line);
  if (!m) return null;
  return {
    a: Number(m[1]),
    b: Number(m[2]),
    c: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: m[6] ? Number(m[6]) : 0,
    ampm: m[7]?.replace(/[\s.]/g, '').toUpperCase(),
    rest: m[8] ?? '',
  };
}

/** Infers whether ambiguous `a/b/c` dates are `ymd`, `mdy`, or `dmy` from the whole export using majority signals. */
function detectDateOrder(headers: readonly RawHeader[]): 'ymd' | 'mdy' | 'dmy' {
  let ymdVotes = 0;
  let dmyVotes = 0;
  let mdyVotes = 0;
  let ampmCount = 0;
  for (const h of headers) {
    if (h.a > 1000) ymdVotes++;
    else {
      if (h.a > 12) dmyVotes++;
      if (h.b > 12) mdyVotes++;
    }
    if (h.ampm) ampmCount++;
  }
  if (ymdVotes > headers.length / 2) return 'ymd';
  if (dmyVotes > mdyVotes) return 'dmy';
  if (mdyVotes > dmyVotes) return 'mdy';
  return ampmCount > 0 ? 'mdy' : 'dmy';
}

function headerToTimestamp(h: RawHeader, order: 'ymd' | 'mdy' | 'dmy'): number {
  let year: number;
  let month: number;
  let day: number;
  if (order === 'ymd') {
    year = h.a;
    month = h.b;
    day = h.c;
  } else if (order === 'mdy') {
    month = h.a;
    day = h.b;
    year = h.c;
  } else {
    day = h.a;
    month = h.b;
    year = h.c;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || h.hour > 23 || h.minute > 59 || h.second > 59) {
    return NaN;
  }
  if (year < 100) year += year >= 70 ? 1900 : 2000;
  let hour = h.hour;
  if (h.ampm === 'PM' && hour < 12) hour += 12;
  else if (h.ampm === 'AM' && hour === 12) hour = 0;
  return new Date(year, month - 1, day, hour, h.minute, h.second).getTime();
}

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mkv: 'video/x-matroska',
  opus: 'audio/ogg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
};

/** Infers a MIME type from a filename when ZIP extraction leaves `File.type` empty. */
export function inferMimeType(filename: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.includes('/')) return explicitMime;
  const lower = filename.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  return EXT_MIME[ext] ?? '';
}

/** Classifies an attachment filename (and optional MIME type) into our media kinds. */
export function classifyWhatsAppMedia(filename: string, mime?: string): WhatsAppMediaKind {
  const lowerMime = (mime ?? '').toLowerCase();
  if (lowerMime.startsWith('audio/')) return 'audio';
  if (lowerMime === 'image/webp') return 'sticker';
  if (lowerMime.startsWith('image/')) return 'photo';
  if (lowerMime.startsWith('video/')) return 'video';
  const lower = filename.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  if (ext === 'webp' || /sticker|stk-/i.test(filename)) return 'sticker';
  if (['jpg', 'jpeg', 'png', 'gif', 'heic', 'heif', 'avif', 'bmp'].includes(ext)) return 'photo';
  if (['mp4', 'mov', 'm4v', 'webm', '3gp', 'mkv'].includes(ext)) return 'video';
  if (['opus', 'ogg', 'oga', 'm4a', 'mp3', 'aac', 'wav', 'flac'].includes(ext)) return 'audio';
  return 'file';
}

/** Infers a friendly chat name from an exported WhatsApp `.zip` or `.txt` filename. */
export function inferWhatsAppChatName(filename: string): string {
  const base = filename
    .replace(/^.*[/\\]/, '')
    .replace(/\.(zip|txt)$/i, '')
    .trim();
  const stripped = base
    .replace(/^WhatsApp Chat(?:\s+with|\s*[-–])\s*/i, '')
    .replace(/^_?chat$/i, '')
    .trim();
  return stripped || 'WhatsApp Chat';
}

/** Parses a WhatsApp export text file into chronological messages, senders, and metadata. */
export function parseWhatsAppChat(rawText: string, fallbackName = 'WhatsApp Chat'): ParsedWhatsAppChat {
  const clean = rawText.replace(DIRECTIONAL, '').replace(NBSP, ' ').replace(/\r\n?/g, '\n');
  const lines = clean.split('\n');

  const rawEntries: { header: RawHeader; lines: string[] }[] = [];
  for (const line of lines) {
    const header = matchHeader(line);
    if (header) {
      rawEntries.push({ header, lines: [header.rest] });
    } else if (rawEntries.length > 0) {
      rawEntries[rawEntries.length - 1].lines.push(line);
    }
  }

  const order = detectDateOrder(rawEntries.map((e) => e.header));
  const messages: WhatsAppMessage[] = [];
  const senderCounts = new Map<string, number>();
  let mediaCount = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const at = headerToTimestamp(entry.header, order);
    if (!Number.isFinite(at)) continue;

    const full = entry.lines.join('\n').trim();
    if (!full) continue;

    const firstLine = entry.lines[0];
    const colon = firstLine.indexOf(': ');
    // System/service lines have no "Sender: body" separator on line 1 (e.g. "Alice added Bob").
    if (colon <= 0) {
      if (ENCRYPTION_NOTICE.test(full)) continue;
      messages.push({ seq: i, at, sender: null, text: full, service: true });
      continue;
    }

    const sender = firstLine.slice(0, colon).trim();
    let body = [firstLine.slice(colon + 2), ...entry.lines.slice(1)].join('\n').trim();
    if (!sender || !body) continue;
    if (DELETED_BODY.test(body)) continue;

    let edited = false;
    if (EDITED_SUFFIX.test(body)) {
      edited = true;
      body = body.replace(EDITED_SUFFIX, '').trim();
    }

    let attachment: WhatsAppMessage['attachment'];
    const iosMatch = IOS_ATTACH.exec(body);
    if (iosMatch) {
      const filename = iosMatch[1].trim();
      attachment = { filename, kind: classifyWhatsAppMedia(filename) };
      body = body.replace(iosMatch[0], '').trim();
    } else {
      const andMatch = ANDROID_ATTACH.exec(body);
      if (andMatch) {
        const filename = andMatch[1].trim();
        attachment = { filename, kind: classifyWhatsAppMedia(filename) };
        body = body.slice(andMatch[0].length).trim();
      }
    }
    if (attachment) mediaCount++;

    let location: CardLocation | undefined;
    const mapMatch = MAPS_COORD.exec(body);
    if (mapMatch) {
      const lat = Number(mapMatch[1]);
      const lng = Number(mapMatch[2]);
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        location = { lat, lng };
        if (/^location:\s*https?:\/\//i.test(body)) body = '';
      }
    }

    senderCounts.set(sender, (senderCounts.get(sender) ?? 0) + 1);
    messages.push({
      seq: i,
      at,
      sender,
      text: body,
      ...(attachment ? { attachment } : {}),
      ...(location ? { location } : {}),
      ...(edited ? { edited } : {}),
    });
  }

  const senders: WhatsAppSender[] = [...senderCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const name = fallbackName !== 'WhatsApp Chat' ? fallbackName : senders.length === 2 ? senders[0].name : fallbackName;
  const personal = senders.length <= 2;
  const firstAt = messages[0]?.at;
  const lastAt = messages.at(-1)?.at;
  const chatKey = `wa:${name.toLowerCase().replace(/\s+/g, '-')}`.slice(0, 120);

  return { name, chatKey, messages, senders, personal, mediaCount, firstAt, lastAt };
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Stable deterministic card ID for a WhatsApp message so re-importing an updated export skips duplicates. */
export async function whatsappCardId(
  vaultId: string,
  chatKey: string,
  msg: Pick<WhatsAppMessage, 'at' | 'sender' | 'text' | 'attachment'>,
  occurrence = 0,
): Promise<string> {
  const raw = `${vaultId}\0${chatKey}\0${msg.at}\0${msg.sender ?? ''}\0${msg.text}\0${msg.attachment?.filename ?? ''}\0${occurrence}`;
  const bytes = new TextEncoder().encode(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `wa-${hex}`;
}

/** Maps a WhatsApp sender name to a stable `CardAuthor` (account for `meName`, else deterministic Unicode-safe ID). */
export function whatsappAuthor(sender: string, meName: string, account: CardAuthor): CardAuthor {
  if (meName && sender === meName) return account;
  const ascii = sender
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  const suffix = fnv1aHex(sender);
  return { id: ascii ? `wa:${ascii}-${suffix}` : `wa:${suffix}`, name: sender };
}

/** Builds TipTap JSON content for a WhatsApp message (optional media node + message text). */
export function whatsappDoc(text: string, mediaNode?: JSONNode): JSONNode {
  const blocks: JSONNode[] = [];
  if (mediaNode) blocks.push(mediaNode);
  if (text) {
    const doc = textToDoc(text);
    if (doc.content?.length) blocks.push(...doc.content);
  }
  return { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] };
}
