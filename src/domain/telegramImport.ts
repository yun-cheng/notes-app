import { STICKER_ANIMATION_MIME, type MediaLook } from './content';
import type { CallInfo } from './calls';
import type { CardAuthor, CardLocation, JSONNode } from './types';

/**
 * Telegram's chat export, as Telegram Desktop writes it (Export chat history, or Settings, Advanced, Export Telegram
 * data, in JSON): its chats, who wrote in each, and each message as an entry of this app's (since 2026-12-10). The
 * format is Telegram Desktop's `export_output_json.cpp`.
 */

type Raw = Record<string, unknown>;

export interface TelegramChat {
  /** Telegram's own ID for the chat, as a string: what a space it was imported into is matched by. */
  id: string;
  name: string;
  /** `personal_chat`, `private_group`, `private_supergroup`, `public_channel`, `saved_messages`, … */
  type: string;
  messages: Raw[];
  /** The folder its `result.json` was in, which its photos and files are under. */
  folder: string;
}

export interface TelegramExport {
  chats: TelegramChat[];
  /** Who exported it (`user123`), when the export says: a whole account's does. */
  me?: string;
}

export interface TelegramSender {
  id: string;
  name: string;
  messages: number;
}

export type TelegramMediaKind = 'photo' | 'video' | 'voice' | 'audio' | 'file';

export interface TelegramMedia {
  kind: TelegramMediaKind;
  /** Where it is, from the export's folder. */
  path: string;
  name: string;
  mime?: string;
  /** In seconds, for a sound or a video. */
  duration?: number;
  /** A round video message, a GIF or a sticker, which show as Telegram shows them. */
  look?: MediaLook;
  /**
   * An animated sticker's animation (`.tgs`, a Lottie animation), from the export's folder: its still is drawn from it
   * as it comes in, or else is `path` (Telegram's own small one), when there is one.
   */
  animation?: string;
  /** What a sticker is in words, its emoji: what it comes in as if it can't be shown. */
  emoji?: string;
  /** A photo's or video's size in pixels, when known. */
  width?: number;
  height?: number;
  /** Telegram's own tiny blurred picture of it, as a `data:` JPEG: from a linked chat only, to stand in until it comes. */
  thumb?: string;
}

/** One message, ready to be saved as an entry. */
export interface TelegramMessage {
  id: number;
  at: number;
  author: CardAuthor;
  /** Its words, as blocks, and for a message without words but a poll, contact or place, what it was. */
  content: JSONNode[];
  media?: TelegramMedia;
  /** A photo or file the export left out (too big, or not asked for): its name, said in its place. */
  missing?: string;
  /** Optional specific reason why a missing file wasn't brought in (e.g. 'over 25 MB, in Telegram'). */
  missingReason?: string;
  replyTo?: number;
  forwardedFrom?: string;
  editedAt?: number;
  location?: CardLocation;
  reactions?: Record<string, string[]>;
  /** A line about the chat rather than a message in it ("Ann added Sam"), shown as Telegram shows those. */
  service?: true;
  /** Structured call metadata for voice/video/group calls so they render as real call cards. */
  call?: CallInfo;
  /** The message a "pinned a message" line pinned. */
  pins?: number;
  /** Photos and videos sent together as an album, by the first one's ID. */
  album?: number;
  /** View-once / self-destructing media (never downloaded or indexed into cloud Vision). */
  viewOnce?: boolean;
  /** Disappearing message expiration epoch ms derived from Telegram `ttlPeriod`. */
  expiresAt?: number;
}

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** What a chat holds in a `result.json`, or null for one that isn't a Telegram export. */
export function readTelegramExport(json: unknown, folder = ''): TelegramExport | null {
  if (!isRaw(json)) return null;
  const chat = (raw: unknown): TelegramChat | null => {
    if (!isRaw(raw) || !Array.isArray(raw.messages) || raw.id === undefined) return null;
    const type = str(raw.type) ?? 'personal_chat';
    const name = str(raw.name) ?? (type === 'saved_messages' ? 'Saved Messages' : 'Telegram chat');
    return { id: String(raw.id), name, type, messages: raw.messages.filter(isRaw), folder };
  };
  const one = chat(json);
  if (one) return { chats: [one] };
  const lists = [json.chats, json.left_chats].flatMap((group) => (isRaw(group) && Array.isArray(group.list) ? group.list : []));
  if (!isRaw(json.chats) && !lists.length) return null;
  const me = isRaw(json.personal_information) ? num(json.personal_information.user_id) : undefined;
  return { chats: lists.map(chat).filter((c): c is TelegramChat => !!c && c.messages.length > 0), ...(me !== undefined ? { me: `user${me}` } : {}) };
}

/** Several exports read together, as one: a chat in more than one (exported twice) has the messages of both, once. */
export function joinExports(exports: readonly TelegramExport[]): TelegramExport {
  const chats = new Map<string, TelegramChat>();
  for (const ex of exports)
    for (const c of ex.chats) {
      const had = chats.get(c.id);
      if (!had) {
        chats.set(c.id, c);
        continue;
      }
      // Each message from the newest export it's in, which has its latest edit and reactions; files from where it was.
      const byId = new Map<unknown, { m: Raw; folder: string }>();
      for (const m of had.messages) byId.set(m.id, { m, folder: str(m.__folder) ?? had.folder });
      for (const m of c.messages) byId.set(m.id, { m, folder: c.folder });
      const messages = [...byId.values()].map(({ m, folder }) => (folder === had.folder ? m : { ...m, __folder: folder }));
      messages.sort((a, b) => (num(a.id) ?? 0) - (num(b.id) ?? 0));
      chats.set(c.id, { ...had, name: c.name, messages });
    }
  const me = exports.find((e) => e.me)?.me;
  return { chats: [...chats.values()], ...(me ? { me } : {}) };
}

/** Who wrote in a chat, most messages first. */
/**
 * Whether a chat is one that's brought in yet (imported or linked): a chat with one person, a group (2026-12-10, the
 * owner's call to start with those), or Saved Messages, one's notes to oneself (the owner's ask, the same day).
 * Channels and bots wait.
 */
export const canBringIn = (chat: Pick<TelegramChat, 'type'>): boolean =>
  ['personal_chat', 'saved_messages', 'private_group', 'private_supergroup', 'public_supergroup'].includes(chat.type);

export function sendersOf(chat: TelegramChat): TelegramSender[] {
  const by = new Map<string, TelegramSender>();
  for (const m of chat.messages) {
    const id = str(m.from_id) ?? str(m.actor_id);
    if (!id) continue;
    const s = by.get(id) ?? by.set(id, { id, name: str(m.from) ?? str(m.actor) ?? 'Deleted Account', messages: 0 }).get(id)!;
    if (m.type === 'message') s.messages++;
  }
  return [...by.values()].filter((s) => s.messages > 0).sort((a, b) => b.messages - a.messages);
}

/**
 * Which sender is the one importing: the export's own (a whole account's says), else the one chosen before, else in a
 * chat of two the one the chat isn't named after (it's named after the other person).
 */
export function guessMe(chat: TelegramChat, known?: string): string | undefined {
  const senders = sendersOf(chat);
  if (known && senders.some((s) => s.id === known)) return known;
  if (chat.type === 'saved_messages' && senders.length === 1) return senders[0].id;
  if (chat.type === 'personal_chat' && senders.length === 2) return senders.find((s) => s.name !== chat.name)?.id;
  return undefined;
}

/** A file the export left out says why, in brackets, where its path would be. */
const left = (path: string | undefined): boolean => !!path && path.startsWith('(') && path.endsWith(')');

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac',
  pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain',
};
const extOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
const baseName = (path: string) => path.split('/').pop() ?? path;
export const mimeOf = (path: string, given?: string): string => given || MIME[extOf(path)] || 'application/octet-stream';

/**
 * A sticker: an animated one (`.tgs`) as its animation, with Telegram's small still of it if the export has one; one
 * the export left out as that still alone; else none, so it's its emoji.
 */
function stickerOf(m: Raw, file: string, name: string): TelegramMedia | null {
  const thumb = str(m.thumbnail);
  const still = thumb && !left(thumb) ? thumb : undefined;
  const emoji = str(m.sticker_emoji);
  const base = { kind: 'photo' as const, name, look: 'sticker' as const, ...(emoji ? { emoji } : {}) };
  if (!left(file) && (str(m.mime_type) === STICKER_ANIMATION_MIME || extOf(file) === 'tgs')) return { ...base, path: still ?? '', mime: still ? mimeOf(still) : 'image/webp', animation: file };
  if (left(file) && still) return { ...base, path: still, mime: mimeOf(still) };
  return null;
}

/** A photo's or video's size, as the export gives it, and the tiny picture a linked chat gives (`thumb_data`). */
function shapeOf(m: Raw): Pick<TelegramMedia, 'width' | 'height' | 'thumb'> {
  const width = num(m.width);
  const height = num(m.height);
  const thumb = str(m.thumb_data);
  return { ...(width && height ? { width, height } : {}), ...(thumb?.startsWith('data:image/jpeg;base64,') ? { thumb } : {}) };
}

function missingReasonOf(marker: string): string | undefined {
  if (marker === '(File over 25 MB, in Telegram.)') return 'over 25 MB, in Telegram';
  if (marker === '(File over 100 MB, in Telegram.)') return 'over 100 MB, in Telegram';
  if (marker === '(Empty file, in Telegram.)') return 'empty file, in Telegram';
  return undefined;
}

/** Its photo or file, and what kind of entry it makes. A sticker that can't be drawn is left to its emoji. */
function mediaOf(m: Raw): { media?: TelegramMedia; missing?: string; missingReason?: string } {
  const photo = str(m.photo);
  if (photo) return left(photo) ? { missing: 'Photo', ...(missingReasonOf(photo) ? { missingReason: missingReasonOf(photo) } : {}) } : { media: { kind: 'photo', path: photo, name: baseName(photo), mime: mimeOf(photo), ...shapeOf(m) } };
  const file = str(m.file);
  if (!file) return {};
  const name = str(m.file_name) ?? baseName(file);
  if (m.media_type === 'sticker') {
    const sticker = stickerOf(m, file, name);
    if (sticker) return { media: sticker };
  }
  if (left(file)) {
    const reason = missingReasonOf(file);
    return m.media_type === 'sticker' ? {} : { missing: name || 'File', ...(reason ? { missingReason: reason } : {}) };
  }
  const mime = mimeOf(file, str(m.mime_type));
  const duration = num(m.duration_seconds);
  const kind: TelegramMediaKind | null = (() => {
    switch (m.media_type) {
      case 'voice_message':
        return 'voice';
      case 'audio_file':
        return 'audio';
      case 'video_message':
      case 'video_file':
      case 'animation':
        return 'video';
      case 'sticker':
        return mime.startsWith('image/') ? 'photo' : mime.startsWith('video/') ? 'video' : null;
      default:
        return 'file';
    }
  })();
  if (!kind) return {};
  const look: MediaLook | undefined = m.media_type === 'video_message' ? 'round' : m.media_type === 'animation' ? 'gif' : m.media_type === 'sticker' ? 'sticker' : undefined;
  return { media: { kind, path: file, name, mime, ...(duration ? { duration } : {}), ...(look ? { look } : {}), ...(kind === 'video' ? shapeOf(m) : {}) } };
}

type Mark = NonNullable<JSONNode['marks']>[number];

const SAFE_TG_HREF = /^(?:https?:|mailto:|tg:)/i;
const MAX_TG_TIME_MS = 8.64e15;
const MAX_TG_REACTION_COUNT = 500;
const isForbiddenKey = (k: string) => k === '__proto__' || k === 'constructor' || k === 'prototype';

/**
 * A run of text's look in this app, from its kind in Telegram. Mentions, hashtags and the like stay plain. The export
 * gives each run one kind; a message from Telegram live can give it several (`types`), as words both bold and italic.
 */
function marksOf(e: Raw): Mark[] {
  if (Array.isArray(e.types)) return e.types.flatMap((type) => marksOf({ ...e, type, types: undefined }));
  const text = str(e.text) ?? '';
  switch (e.type) {
    case 'bold':
      return [{ type: 'bold' }];
    case 'italic':
      return [{ type: 'italic' }];
    case 'underline':
      return [{ type: 'underline' }];
    case 'strikethrough':
      return [{ type: 'strike' }];
    case 'code':
      return [{ type: 'code' }];
    case 'spoiler':
      return [{ type: 'hidden' }];
    case 'text_link': {
      const href = str(e.href)?.trim();
      return href && SAFE_TG_HREF.test(href) ? [{ type: 'link', attrs: { href } }] : [];
    }
    case 'link': {
      const trimmed = text.trim();
      if (!trimmed) return [];
      const href = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
      return SAFE_TG_HREF.test(href) ? [{ type: 'link', attrs: { href } }] : [];
    }
    case 'email':
      return [{ type: 'link', attrs: { href: `mailto:${text}` } }];
    default:
      return [];
  }
}

const paragraph = (content: JSONNode[]): JSONNode => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });
const lines = (text: string): JSONNode[] => text.split('\n').map((line) => paragraph(line ? [{ type: 'text', text: line }] : []));

/**
 * A message's words as this app's blocks: a paragraph for each line, Telegram's bold, italic, underline, strikethrough,
 * code, spoilers (hidden words) and links kept, a code block and a quote as blocks of their own.
 */
export function textBlocks(text: unknown, entities?: unknown): JSONNode[] {
  const parts: Raw[] = Array.isArray(entities) && entities.length
    ? entities.filter(isRaw)
    : typeof text === 'string'
      ? [{ type: 'plain', text }]
      : Array.isArray(text)
        ? text.map((p) => (typeof p === 'string' ? { type: 'plain', text: p } : p)).filter(isRaw)
        : [];
  const blocks: JSONNode[] = [];
  let line: JSONNode[] = [];
  let open = false;
  let afterBlock = false;
  const endLine = () => {
    blocks.push(paragraph(line));
    line = [];
    open = false;
  };
  for (const e of parts) {
    let t = str(e.text) ?? '';
    if (e.type === 'pre' || e.type === 'blockquote') {
      // The line break before a block is the block's own start.
      if (open && line.length) endLine();
      line = [];
      open = false;
      blocks.push(e.type === 'pre' ? { type: 'codeBlock', attrs: { language: str(e.language) ?? null }, ...(t ? { content: [{ type: 'text', text: t }] } : {}) } : { type: 'blockquote', content: lines(t) });
      afterBlock = true;
      continue;
    }
    // The line break after a block is the block's own end.
    if (afterBlock && t.startsWith('\n')) t = t.slice(1);
    afterBlock = false;
    const marks = marksOf(e);
    t.split('\n').forEach((piece, i) => {
      if (i > 0) endLine();
      open = true;
      if (piece) line.push({ type: 'text', text: piece, ...(marks.length ? { marks } : {}) });
    });
  }
  if (open && (line.length || blocks.length)) endLine();
  while (blocks.length && blocks.at(-1)!.type === 'paragraph' && !blocks.at(-1)!.content) blocks.pop();
  return blocks;
}

/** What a poll, contact, place or the like was, for a message that's nothing else. */
function extrasOf(m: Raw): { content: JSONNode[]; location?: CardLocation } {
  const out: JSONNode[] = [];
  let location: CardLocation | undefined;
  if (isRaw(m.poll)) {
    const answers = Array.isArray(m.poll.answers) ? m.poll.answers.filter(isRaw) : [];
    const question = textBlocks(m.poll.question).flatMap((b) => b.content ?? []);
    out.push(paragraph([{ type: 'text', text: '📊 ' }, ...question]));
    for (const a of answers) {
      const words = textBlocks(a.text).flatMap((b) => b.content ?? []);
      const votes = num(a.voters) ?? 0;
      out.push(paragraph([{ type: 'text', text: '• ' }, ...words, { type: 'text', text: ` — ${votes} ${votes === 1 ? 'vote' : 'votes'}` }]));
    }
    if (m.poll.closed === true) out.push(paragraph([{ type: 'text', text: 'Poll closed' }]));
  }
  if (isRaw(m.contact_information)) {
    const c = m.contact_information;
    const who = [str(c.first_name), str(c.last_name)].filter(Boolean).join(' ');
    out.push(paragraph([{ type: 'text', text: `👤 ${[who, str(c.phone_number)].filter(Boolean).join(', ') || 'Contact'}` }]));
  }
  if (isRaw(m.location_information)) {
    const lat = num(m.location_information.latitude);
    const lng = num(m.location_information.longitude);
    const label = [str(m.place_name), str(m.address)].filter(Boolean).join(', ');
    if (lat !== undefined && lng !== undefined) location = { lat, lng, ...(label ? { label } : {}) };
    out.push(paragraph([{ type: 'text', text: `📍 ${label || (num(m.live_location_period_seconds) ? 'Live location' : 'Location')}` }]));
  }
  if (str(m.game_title)) out.push(paragraph([{ type: 'text', text: `🎮 ${str(m.game_title)}` }]));
  if (isRaw(m.invoice_information) && str(m.invoice_information.title)) out.push(paragraph([{ type: 'text', text: `🧾 ${str(m.invoice_information.title)}` }]));
  if (isRaw(m.todo_list)) {
    const title = textBlocks(m.todo_list.title).flatMap((b) => b.content ?? []);
    out.push(paragraph([{ type: 'text', text: '☑️ ' }, ...title]));
    for (const a of Array.isArray(m.todo_list.answers) ? m.todo_list.answers.filter(isRaw) : []) out.push(paragraph([{ type: 'text', text: '• ' }, ...textBlocks(a.text).flatMap((b) => b.content ?? [])]));
  }
  return { content: out, ...(location ? { location } : {}) };
}

const names = (v: unknown): string => {
  const list = Array.isArray(v) ? v.map((n) => (typeof n === 'string' && n ? n : 'Deleted Account')) : [];
  return list.length <= 1 ? (list[0] ?? 'someone') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
};

/** How long a message lasts before deleting itself: "1 day", "1 week", "1 month", or in hours. */
function ttlText(seconds: number): string {
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const days = Math.round(seconds / 86_400);
  if (days >= 365) return count(Math.round(days / 365), 'year');
  if (days >= 28) return count(Math.round(days / 30), 'month');
  if (days >= 7 && days % 7 === 0) return count(days / 7, 'week');
  if (days >= 1) return count(days, 'day');
  return count(Math.max(1, Math.round(seconds / 3600)), 'hour');
}

/** The line Telegram shows for something that happened in the chat, or null for one it's not worth a line. */
function serviceLine(m: Raw, actor: string): string | null {
  const title = str(m.title);
  switch (m.action) {
    case 'create_group':
      return `${actor} created the group${title ? ` “${title}”` : ''}`;
    case 'create_channel':
      return `Channel created${title ? `: “${title}”` : ''}`;
    case 'edit_group_title':
      return `${actor} changed the group name to “${title ?? ''}”`;
    case 'edit_group_photo':
      return `${actor} changed the group photo`;
    case 'delete_group_photo':
      return `${actor} removed the group photo`;
    case 'invite_members':
      return `${actor} added ${names(m.members)}`;
    case 'remove_members': {
      const who = names(m.members);
      return who === actor ? `${actor} left the group` : `${actor} removed ${who}`;
    }
    case 'join_group_by_link':
      return `${actor} joined the group via invite link`;
    case 'join_group_by_request':
      return `${actor} was accepted into the group`;
    case 'pin_message':
      return `${actor} pinned a message`;
    case 'joined_telegram':
      return `${actor} joined Telegram`;
    case 'take_screenshot':
      return `${actor} took a screenshot`;
    case 'group_call':
      return `${actor} started a video chat`;
    case 'topic_created':
      return `${actor} created the topic “${title ?? ''}”`;
    case 'topic_edit':
      return title ? `${actor} changed the topic name to “${title}”` : `${actor} changed the topic`;
    case 'migrate_to_supergroup':
    case 'migrate_from_group':
      return 'The group was upgraded to a supergroup';
    case 'clear_history':
      return 'History was cleared';
    case 'set_messages_ttl': {
      const period = num(m.period) ?? num(m.period_seconds) ?? 0;
      return period ? `${actor} set messages to delete automatically after ${ttlText(period)}` : `${actor} turned off deleting messages automatically`;
    }
    case 'invite_to_group_call':
      return `${actor} invited ${names(m.members)} to the video chat`;
    case 'group_call_scheduled':
      return `${actor} scheduled a video chat`;
    case 'set_chat_wallpaper':
    case 'set_same_chat_wallpaper':
      return `${actor} changed the chat wallpaper`;
    case 'suggest_profile_photo':
      return `${actor} suggested a new profile photo`;
    case 'send_premium_gift':
    case 'send_star_gift':
    case 'gift_code_prize':
      return `🎁 ${actor} sent a gift`;
    case 'boost_apply':
      return `${actor} boosted the group`;
    case 'custom_action':
      return str(m.information_text) ?? null;
    case 'edit_chat_theme':
      return str(m.emoticon) ? `${actor} changed the chat theme to ${str(m.emoticon)}` : `${actor} changed the chat theme`;
    case 'phone_call': {
      const seconds = num(m.duration_seconds);
      if (m.discard_reason === 'missed') return `📞 Missed call from ${actor}`;
      if (m.discard_reason === 'busy') return `📞 Declined call`;
      if (!seconds) return `📞 Cancelled call from ${actor}`;
      return `📞 Call from ${actor}, ${seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}`;
    }
    case undefined:
      return str(m.information_text) ?? null;
    default:
      return null;
  }
}

/** Structured call metadata for Telegram phone calls and group video chats. */
function callOfService(m: Raw): CallInfo | undefined {
  if (m.action === 'phone_call') {
    const seconds = num(m.duration_seconds) ?? 0;
    const video = m.video === true || m.is_video === true;
    const outcome =
      m.discard_reason === 'missed'
        ? 'missed'
        : m.discard_reason === 'busy'
          ? 'declined'
          : seconds > 0
            ? 'answered'
            : 'cancelled';
    return {
      kind: video ? 'video' : 'voice',
      outcome,
      ...(seconds > 0 ? { duration: Math.round(seconds) } : {}),
    };
  }
  if (m.action === 'group_call') {
    const seconds = num(m.duration) ?? num(m.duration_seconds) ?? 0;
    return {
      kind: 'video',
      group: true,
      outcome: seconds > 0 ? 'answered' : 'started',
      ...(seconds > 0 ? { duration: Math.round(seconds) } : {}),
    };
  }
  return undefined;
}

/**
 * The chat's messages as entries, oldest first: each with its time, who wrote it (`me` is the export's sender that's
 * the one importing, written as `account`), its words, and its photo or file; replies, forwards, edits, reactions and
 * places kept, and pins and joins as lines between them. A message with nothing in it this app can show is left out.
 */
export function telegramMessages(chat: TelegramChat, me: string | undefined, account: CardAuthor): TelegramMessage[] {
  const who = (id: string | undefined, name: string | undefined): CardAuthor =>
    id && id === me ? account : { id: `telegram:${id ?? 'unknown'}`, name: name ?? 'Deleted Account' };
  const out: TelegramMessage[] = [];
  const sorted = [...chat.messages].sort((a, b) => (num(a.id) ?? 0) - (num(b.id) ?? 0));
  // Telegram gives the second each was sent in; messages in the same second (a batch forwarded, an album, quick
  // replies) are a millisecond apart in the order they were sent, or the journal would show them in any order.
  let second = NaN;
  let within = 0;
  for (const m of sorted) {
    const id = num(m.id);
    const sent = (num(m.date_unixtime) ?? 0) * 1000 || Date.parse(str(m.date) ?? '');
    if (id === undefined || !Number.isFinite(sent) || Math.abs(sent) > MAX_TG_TIME_MS) continue;
    within = sent === second ? Math.min(within + 1, 999) : 0;
    second = sent;
    const at = sent + within;
    const folder = str(m.__folder) ?? chat.folder;
    if (m.type === 'service') {
      const actorId = str(m.actor_id);
      const author = who(actorId, str(m.actor));
      const line = serviceLine(m, actorId && actorId === me ? 'You' : author.name);
      if (!line) continue;
      const call = callOfService(m);
      const pins = m.action === 'pin_message' ? num(m.message_id) : undefined;
      out.push({ id, at, author, content: lines(line), ...(call ? { call } : { service: true as const }), ...(pins !== undefined ? { pins } : {}) });
      continue;
    }
    if (m.type !== 'message') continue;
    const author = who(str(m.from_id), str(m.from) ?? (m.from === null ? 'Deleted Account' : undefined));
    const { media, missing, missingReason } = mediaOf(m);
    const extras = extrasOf(m);
    let content = [...textBlocks(m.text, m.text_entities), ...extras.content];
    // A sticker left to its emoji, or one that can't be shown, is its emoji.
    if (!media && !content.length && m.media_type === 'sticker') content = lines(str(m.sticker_emoji) ?? 'Sticker');
    if (!media && !missing && !content.length) continue;
    const reactions: Record<string, string[]> = {};
    for (const r of Array.isArray(m.reactions) ? m.reactions.filter(isRaw) : []) {
      const emoji = str(r.emoji) ?? (r.type === 'paid' ? '⭐' : undefined);
      if (!emoji || isForbiddenKey(emoji)) continue;
      const by = (Array.isArray(r.recent) ? r.recent.filter(isRaw) : [])
        .slice(0, MAX_TG_REACTION_COUNT)
        .map((p) => who(str(p.from_id), str(p.from)).id);
      const count = Math.min(MAX_TG_REACTION_COUNT, Math.max(Math.trunc(num(r.count) ?? by.length), by.length));
      // Telegram names only the latest few: the rest are counted, by no one in particular.
      for (let i = by.length; i < count; i++) by.push(`telegram:someone-${i}`);
      if (by.length) {
        const prev = Object.hasOwn(reactions, emoji) ? reactions[emoji] : [];
        reactions[emoji] = [...prev, ...by].slice(0, MAX_TG_REACTION_COUNT);
      }
    }
    const edited = num(m.edited_unixtime);
    const editedAt = edited && Math.abs(edited * 1000) <= MAX_TG_TIME_MS ? edited * 1000 : undefined;
    const forwarded = str(m.forwarded_from) ?? str(m.saved_from);
    const ttlPeriod = num(m.ttl_period);
    const rawExpiresAt = ttlPeriod && ttlPeriod > 0 ? at + ttlPeriod * 1000 : undefined;
    const expiresAt = rawExpiresAt !== undefined && Number.isFinite(rawExpiresAt) && Math.abs(rawExpiresAt) <= MAX_TG_TIME_MS ? rawExpiresAt : undefined;
    const viewOnce = m.view_once_media === true;
    out.push({
      id,
      at,
      author,
      content,
      ...(media ? { media: { ...media, path: media.path && folder ? `${folder}/${media.path}` : media.path, ...(media.animation && folder ? { animation: `${folder}/${media.animation}` } : {}) } } : {}),
      ...(missing ? { missing } : {}),
      ...(missingReason ? { missingReason } : {}),
      ...(num(m.reply_to_message_id) !== undefined && !str(m.reply_to_peer_id) ? { replyTo: num(m.reply_to_message_id) } : {}),
      ...(forwarded ? { forwardedFrom: forwarded } : {}),
      ...(editedAt !== undefined ? { editedAt } : {}),
      ...(extras.location ? { location: extras.location } : {}),
      ...(Object.keys(reactions).length ? { reactions } : {}),
      ...(viewOnce ? { viewOnce: true } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  }
  // Every message ever pinned stays pinned (the owner's call, 2026-12-10), as Telegram never says when one was
  // unpinned: whoever imports it unpins what's no longer pinned. One pinned more than once is pinned from the last.
  const kept = new Set<number>();
  for (let i = out.length - 1; i >= 0; i--) {
    const pins = out[i].pins;
    if (pins === undefined) continue;
    if (kept.has(pins)) delete out[i].pins;
    else kept.add(pins);
  }
  // An album: photos and videos one after another from one sender in the same second, as Telegram sends one.
  for (let i = 0; i < out.length; i++) {
    const first = out[i];
    if (!first.media || (first.media.kind !== 'photo' && first.media.kind !== 'video') || first.media.look) continue;
    let j = i + 1;
    while (j < out.length && out[j].media && (out[j].media!.kind === 'photo' || out[j].media!.kind === 'video') && !out[j].media!.look && out[j].author.id === first.author.id && Math.floor(out[j].at / 1000) === Math.floor(first.at / 1000) && !out[j].forwardedFrom === !first.forwardedFrom) j++;
    if (j - i > 1) for (let k = i; k < j; k++) out[k].album = first.id;
    i = j - 1;
  }
  return out;
}

/** The first and last day a chat has messages on, and how many photos and files it brings. */
export function chatSummary(chat: TelegramChat): { messages: number; media: number; from?: number; to?: number } {
  let messages = 0;
  let media = 0;
  let from: number | undefined;
  let to: number | undefined;
  for (const m of chat.messages) {
    if (m.type !== 'message') continue;
    messages++;
    if (mediaOf(m).media) media++;
    const at = (num(m.date_unixtime) ?? 0) * 1000;
    if (!at) continue;
    from = from === undefined ? at : Math.min(from, at);
    to = to === undefined ? at : Math.max(to, at);
  }
  return { messages, media, from, to };
}

/**
 * The ID a message's entry has: the same for the same message in the same space, wherever and however often it's
 * imported, so importing again adds only what's new, and a reply finds what it replies to.
 */
export async function telegramCardId(vaultId: string, chatId: string, messageId: number): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${vaultId}|telegram|${chatId}|${messageId}`)));
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic attachment ID for a Telegram message's media inside `vaultId`, so even if two devices download
 * the same photo/video/file during a lease handoff, `PUT /api/attachments/:id` deduplicates with zero duplicate Drive uploads.
 */
export async function telegramAttachmentId(vaultId: string, chatId: string, messageId: number): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${vaultId}|telegram-att|${chatId}|${messageId}`)));
  const hex = [...hash.slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `tgatt-${hex}`;
}
