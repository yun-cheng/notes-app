import { strippedPhotoToJpg } from '@mtcute/core/utils.js';
import type { Dialog, FileDownloadLocation, Message, MessageAction, MessageEntity, Peer, Photo, Video } from '@mtcute/web';
import type { TelegramChat } from '../domain/telegramImport';
import { MAX_FILE_BYTES } from '../photos/service';

/**
 * A message from Telegram live (`telegramLive.ts`) in the shape Telegram Desktop's export writes it (`export_output_json.cpp`),
 * so a chat linked live is read by the same `telegramMessages` as one imported, and shows the same (since 2026-12-10).
 * What the export can't say, it adds: words both bold and italic (`types`), and where each file is to be fetched from.
 */

type Raw = Record<string, unknown>;

/** A file a message holds, under the path its export shape names, fetched from Telegram only when it's saved. */
export interface LiveFile {
  path: string;
  location: FileDownloadLocation;
}

/**
 * The biggest video brought in with a message (100 MB); non-video files follow `MAX_FILE_BYTES` (25 MB) so files
 * larger than the server upload limit or 0-byte files are kept as placeholders instead of failing card save.
 */
export const MOST_LIVE_FILE_BYTES = 100 * 1024 * 1024;

const TOO_BIG_VIDEO = '(File over 100 MB, in Telegram.)';
const TOO_BIG_FILE = '(File over 25 MB, in Telegram.)';
const EMPTY_FILE = '(Empty file, in Telegram.)';
const VIEW_ONCE_MEDIA = '(View-once media, in Telegram.)';

const bigNumber = (v: unknown): number => (typeof v === 'number' ? v : typeof (v as { toNumber?: () => number })?.toNumber === 'function' ? (v as { toNumber: () => number }).toNumber() : 0);

/**
 * Telegram's ID for a chat as the export writes it, and a space it went into keeps (`chat.telegram.chat`): a person's
 * own ID, a group's or channel's without the minus and the 100 the live ID marks it with, so a chat imported before
 * is the same one linked live.
 */
export function exportChatId(markedId: number): string {
  if (markedId > 0) return String(markedId);
  return String(markedId <= -1_000_000_000_000 ? -markedId - 1_000_000_000_000 : -markedId);
}

/** Who sent something, as the export names them: `user123`, else `channel123` for a group or channel. */
export function exportPeerId(peer: Peer): string {
  return peer.type === 'user' ? `user${peer.id}` : `channel${exportChatId(peer.id)}`;
}

/** What kind of chat it is, by the export's names, which say what the import brings in (`canBringIn`). */
export function exportChatType(peer: Peer, self: number): string {
  if (peer.type === 'user') return peer.id === self ? 'saved_messages' : peer.isBot ? 'bot_chat' : 'personal_chat';
  switch (peer.chatType) {
    case 'group':
      return 'private_group';
    case 'supergroup':
    case 'gigagroup':
      return peer.username ? 'public_supergroup' : 'private_supergroup';
    case 'channel':
      return peer.username ? 'public_channel' : 'private_channel';
    default:
      return 'other';
  }
}

/** A chat as the import reads one, with no messages yet: they're fetched when it's linked. */
export function exportChat(dialog: Pick<Dialog, 'peer'>, self: number): TelegramChat {
  const type = exportChatType(dialog.peer, self);
  // One's chat with oneself is Saved Messages, as Telegram names it, not one's own name.
  return { id: exportChatId(dialog.peer.id), name: type === 'saved_messages' ? 'Saved Messages' : dialog.peer.displayName, type, messages: [], folder: '' };
}

/** A run of words' kind in the export, or none for one it doesn't keep. */
function entityType(e: MessageEntity, text: string): Raw | null {
  const whole = text.slice(e.offset, e.offset + e.length);
  const p = e.params;
  switch (p.kind) {
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strikethrough':
    case 'code':
    case 'spoiler':
    case 'mention':
    case 'hashtag':
    case 'cashtag':
    case 'bot_command':
    case 'email':
    case 'bank_card':
      return p.kind === 'email' ? { type: 'text_link', href: `mailto:${whole}` } : { type: p.kind };
    case 'phone_number':
      return { type: 'phone' };
    case 'url':
      return { type: 'text_link', href: /^[a-z][a-z0-9+.-]*:/i.test(whole) ? whole : `https://${whole}` };
    case 'text_link':
      return { type: 'text_link', href: p.url };
    case 'text_mention':
      return { type: 'mention_name', user_id: p.userId };
    case 'emoji':
      return { type: 'custom_emoji' };
    default:
      return null;
  }
}

/**
 * A message's words as the export's `text_entities`: a code block and a quote each a part of its own, the words between
 * them cut wherever a kind starts or ends, each piece with every kind it has (`types`), as bold italic words have two.
 */
export function exportEntities(text: string, entities: readonly MessageEntity[]): Raw[] {
  const sorted = [...entities].sort((a, b) => a.offset - b.offset);
  const blocks: MessageEntity[] = [];
  for (const e of sorted) if ((e.kind === 'pre' || e.kind === 'blockquote') && (!blocks.length || e.offset >= blocks.at(-1)!.offset + blocks.at(-1)!.length)) blocks.push(e);
  const inline = sorted.map((e) => ({ e, type: entityType(e, text) })).filter((x): x is { e: MessageEntity; type: Raw } => !!x.type);
  const parts: Raw[] = [];
  const words = (from: number, to: number) => {
    if (to <= from) return;
    const cuts = new Set([from, to]);
    for (const { e } of inline)
      for (const at of [e.offset, e.offset + e.length]) if (at > from && at < to) cuts.add(at);
    const points = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i], points[i + 1]];
      const kinds = inline.filter(({ e }) => e.offset <= a && e.offset + e.length >= b).map((x) => x.type);
      const piece = text.slice(a, b);
      const extra = Object.assign({}, ...kinds.map(({ type: _type, ...rest }) => rest)) as Raw;
      parts.push(kinds.length ? { ...extra, type: kinds[0].type, ...(kinds.length > 1 ? { types: kinds.map((k) => k.type) } : {}), text: piece } : { type: 'plain', text: piece });
    }
  };
  let at = 0;
  for (const b of blocks) {
    words(at, b.offset);
    const p = b.params;
    const inside = text.slice(b.offset, b.offset + b.length);
    parts.push(p.kind === 'pre' ? { type: 'pre', text: inside, ...(p.language ? { language: p.language } : {}) } : { type: 'blockquote', text: inside, ...(p.kind === 'blockquote' && p.collapsible ? { collapsed: true } : {}) });
    at = b.offset + b.length;
  }
  words(at, text.length);
  return parts;
}

const nameOf = (m: Message, userId: number): string => {
  try {
    const u = m._peers.user(userId);
    if (u._ === 'user') return [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Deleted Account';
  } catch {
    // Not among the message's own: said as Telegram says one it doesn't know.
  }
  return 'Deleted Account';
};

const DISCARD: Record<string, string> = {
  phoneCallDiscardReasonMissed: 'missed',
  phoneCallDiscardReasonBusy: 'busy',
  phoneCallDiscardReasonHangup: 'hangup',
  phoneCallDiscardReasonDisconnect: 'disconnect',
};

/** What happened in the chat as the export writes it (`action` and what it needs), or null for one it has no line for. */
function exportAction(m: Message, a: MessageAction, actor: string): Raw | null {
  switch (a?.type) {
    case 'chat_created':
      return { action: 'create_group', title: a.title };
    case 'channel_created':
      return { action: 'create_channel', title: a.title };
    case 'title_changed':
      return { action: 'edit_group_title', title: a.title };
    case 'photo_changed':
      return { action: 'edit_group_photo' };
    case 'photo_deleted':
      return { action: 'delete_group_photo' };
    case 'users_added':
      return { action: 'invite_members', members: a.users.map((id) => nameOf(m, id)) };
    case 'user_left':
      return { action: 'remove_members', members: [actor] };
    case 'user_removed':
      return { action: 'remove_members', members: [nameOf(m, a.user)] };
    case 'user_joined_link':
      return { action: 'join_group_by_link' };
    case 'user_joined_approved':
      return { action: 'join_group_by_request' };
    case 'message_pinned':
      return m.replyToMessage?.id ? { action: 'pin_message', message_id: m.replyToMessage.id } : null;
    case 'contact_joined':
      return { action: 'joined_telegram' };
    case 'screenshot_taken':
      return { action: 'take_screenshot' };
    case 'group_call_started':
    case 'group_call_ended':
      return { action: 'group_call', ...(a.type === 'group_call_ended' ? { duration: a.duration } : {}) };
    case 'group_call_invite':
      return { action: 'invite_to_group_call', members: a.userIds.map((id) => nameOf(m, id)) };
    case 'group_call_scheduled':
      return { action: 'group_call_scheduled' };
    case 'call':
      return {
        action: 'phone_call',
        duration_seconds: a.duration,
        ...(a.isVideo ? { video: true } : {}),
        ...(a.reason ? { discard_reason: DISCARD[a.reason._] ?? 'hangup' } : {}),
      };
    case 'topic_created':
      return { action: 'topic_created', title: a.title };
    case 'topic_edited':
      return { action: 'topic_edit', ...(a.title ? { title: a.title } : {}) };
    case 'chat_migrate_to':
      return { action: 'migrate_to_supergroup' };
    case 'channel_migrate_from':
      return { action: 'migrate_from_group' };
    case 'history_cleared':
      return { action: 'clear_history' };
    case 'ttl_changed':
      return { action: 'set_messages_ttl', period: a.period };
    case 'theme_changed':
      return { action: 'edit_chat_theme', ...(a.emoji ? { emoticon: a.emoji } : {}) };
    case 'wallpaper_changed':
      return { action: 'set_chat_wallpaper' };
    case 'photo_suggested':
      return { action: 'suggest_profile_photo' };
    case 'premium_gifted':
    case 'gift_code':
    case 'star_gift_sent':
    case 'stars_gifted':
      return { action: 'send_premium_gift' };
    case 'boost_apply':
      return { action: 'boost_apply' };
    case 'custom':
      return { action: 'custom_action', information_text: a.action };
    default:
      return null;
  }
}

const extOf = (mime: string, fallback: string) =>
  ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'application/x-tgsticker': 'tgs' })[mime] ?? fallback;

/**
 * Telegram's own tiny blurred picture of a photo or video, sent with the message (a "stripped" thumbnail, a few
 * hundred bytes), as a `data:` JPEG to stand in at its shape until it comes. None if it has none.
 */
function thumbOf(media: Photo | Video): string | undefined {
  try {
    const raw = media.getThumbnail('i')?.raw;
    if (!raw || raw._ !== 'photoStrippedSize') return undefined;
    let bin = '';
    for (const b of strippedPhotoToJpg(raw.bytes)) bin += String.fromCharCode(b);
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return undefined;
  }
}

/** Its photo, file, place, poll or the like, as the export's fields, and the file to fetch for it. */
function exportMedia(m: Message): { fields: Raw; file?: LiveFile } {
  const media = m.media;
  if (!media) return { fields: {} };
  // Never download or permanently archive view-once / self-destructing Telegram media (including Document/Audio where ttlSeconds lives on raw.media).
  const rawMedia = m.raw && 'media' in m.raw ? (m.raw.media as { ttlSeconds?: number | null } | undefined) : undefined;
  const ttlSeconds = (media as { ttlSeconds?: number | null }).ttlSeconds ?? rawMedia?.ttlSeconds;
  if (typeof ttlSeconds === 'number' && ttlSeconds > 0) {
    if (media.type === 'photo') return { fields: { view_once_media: true, photo: VIEW_ONCE_MEDIA } };
    const name = media.type === 'voice' ? 'Voice message' : media.type === 'video' ? 'Video' : 'Media';
    return { fields: { view_once_media: true, file: VIEW_ONCE_MEDIA, file_name: name } };
  }
  const at = `tg/${m.id}`;
  const sized = (
    size: number,
    maxBytes: number,
    tooBigLabel: string,
    path: string,
    fields: Raw,
    location: FileDownloadLocation,
  ): { fields: Raw; file?: LiveFile } => {
    if (size <= 0) return { fields: { ...fields, file: EMPTY_FILE } };
    if (size > maxBytes) return { fields: { ...fields, file: tooBigLabel } };
    return { fields: { ...fields, file: path }, file: { path, location } };
  };
  switch (media.type) {
    case 'photo': {
      const path = `${at}/photo.jpg`;
      return { fields: { photo: path, width: media.width, height: media.height, thumb_data: thumbOf(media) }, file: { path, location: media } };
    }
    case 'video':
    case 'voice':
    case 'audio':
    case 'document':
    case 'sticker': {
      const mime = media.mimeType;
      const name = media.fileName ?? `${media.type === 'voice' ? 'Voice message' : media.type}.${extOf(mime, 'bin')}`;
      const fields: Raw = { file_name: name, mime_type: mime };
      if (media.type === 'video') {
        fields.media_type = media.isRound ? 'video_message' : media.isAnimation || media.isLegacyGif ? 'animation' : 'video_file';
        fields.duration_seconds = Math.round(media.duration);
        Object.assign(fields, { width: media.width, height: media.height, thumb_data: thumbOf(media) });
      } else if (media.type === 'voice') {
        fields.media_type = 'voice_message';
        fields.duration_seconds = Math.round(media.duration);
      } else if (media.type === 'audio') {
        fields.media_type = 'audio_file';
        fields.duration_seconds = Math.round(media.duration);
        if (media.performer) fields.performer = media.performer;
        if (media.title) fields.title = media.title;
      } else if (media.type === 'sticker') {
        fields.media_type = 'sticker';
        if (media.emoji) fields.sticker_emoji = media.emoji;
      }
      const isVideo = media.type === 'video';
      return sized(
        bigNumber(media.raw.size),
        isVideo ? MOST_LIVE_FILE_BYTES : MAX_FILE_BYTES,
        isVideo ? TOO_BIG_VIDEO : TOO_BIG_FILE,
        `${at}/${name.replace(/[/\\]/g, '_')}`,
        fields,
        media,
      );
    }
    case 'location':
    case 'live_location':
      return { fields: { location_information: { latitude: media.latitude, longitude: media.longitude }, ...(media.type === 'live_location' ? { live_location_period_seconds: media.period } : {}) } };
    case 'venue':
      return { fields: { location_information: { latitude: media.location.latitude, longitude: media.location.longitude }, place_name: media.title, address: media.address } };
    case 'contact':
      return { fields: { contact_information: { first_name: media.firstName, last_name: media.lastName, phone_number: media.phoneNumber } } };
    case 'poll':
      return { fields: { poll: { question: media.question, closed: media.isClosed, total_voters: media.voters, answers: media.answers.map((a) => ({ text: a.text, voters: a.voters, chosen: a.chosen })) } } };
    case 'todo':
      return { fields: { todo_list: { title: media.title.text, answers: media.items.map((i) => ({ id: i.id, text: i.text.text })) } } };
    case 'game':
      return { fields: { game_title: media.title } };
    case 'invoice':
      return { fields: { invoice_information: { title: media.title } } };
    default:
      return { fields: {} };
  }
}

/** Reactions as the export lists them: each emoji counted, with the few Telegram names who put it on. */
function exportReactions(m: Message): Raw[] | undefined {
  const r = m.reactions;
  if (!r?.reactions.length) return undefined;
  const out: Raw[] = [];
  for (const count of r.reactions) {
    const emoji = count.isPaid ? undefined : typeof count.emoji === 'string' ? count.emoji : undefined;
    if (!emoji && !count.isPaid) continue;
    const recent: Raw[] = [];
    for (const p of r.recentReactions) {
      if (p.emoji !== count.emoji) continue;
      try {
        const peer = p.peer;
        recent.push({ from: peer.displayName, from_id: exportPeerId(peer) });
      } catch {
        // Missing peer entry in `_peers` map: keep count without crashing message export.
      }
    }
    out.push({ type: count.isPaid ? 'paid' : 'emoji', count: count.count, ...(emoji ? { emoji } : {}), recent });
  }
  return out.length ? out : undefined;
}

function safeSender(m: Message): { name: string; id: string } {
  try {
    const sender = m.sender;
    return { name: sender.displayName, id: exportPeerId(sender) };
  } catch {
    return { name: 'Deleted Account', id: 'unknown' };
  }
}

function safeForwardName(m: Message): string | undefined {
  try {
    const forward = m.forward;
    if (!forward) return undefined;
    return forward.sender.displayName;
  } catch {
    return undefined;
  }
}

/** A live message as the export writes one, and the file to fetch for it, if any. */
export function exportMessage(m: Message): { raw: Raw; file?: LiveFile } {
  const sender = safeSender(m);
  const base: Raw = { id: m.id, date_unixtime: String(Math.floor(m.date.getTime() / 1000)) };
  if (m.isService) {
    const action = m.action ? exportAction(m, m.action, sender.name) : null;
    return { raw: { ...base, type: 'service', actor: sender.name, actor_id: sender.id, ...(action ?? {}) } };
  }
  const { fields, file } = exportMedia(m);
  const reply = m.replyToMessage;
  const forwardedFrom = safeForwardName(m);
  const reactions = exportReactions(m);
  const ttlPeriod = typeof m.ttlPeriod === 'number' && m.ttlPeriod > 0 ? m.ttlPeriod : undefined;
  return {
    raw: {
      ...base,
      type: 'message',
      from: sender.name,
      from_id: sender.id,
      text: m.text,
      text_entities: exportEntities(m.text, m.entities),
      ...fields,
      ...(reply?.id && reply.origin === 'same_chat' ? { reply_to_message_id: reply.id } : {}),
      ...(forwardedFrom ? { forwarded_from: forwardedFrom } : {}),
      ...(m.editDate && !m.hideEditMark ? { edited_unixtime: String(Math.floor(m.editDate.getTime() / 1000)) } : {}),
      ...(reactions ? { reactions } : {}),
      ...(ttlPeriod ? { ttl_period: ttlPeriod } : {}),
    },
    ...(file ? { file } : {}),
  };
}
