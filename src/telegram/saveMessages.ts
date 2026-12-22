import { VaultSealed } from '../crypto/keyring';
import { withTelegramFolder, type ChatFolder } from '../domain/chatFolders';
import { STICKER_ANIMATION_MIME } from '../domain/content';
import { readSticker } from '../domain/stickerFile';
import { telegramAttachmentId, telegramCardId, type TelegramMedia, type TelegramMessage } from '../domain/telegramImport';
import type { Card, CardReply, JSONNode, MediaKind, TelegramComing, Vault } from '../domain/types';
import { voiceName } from '../domain/voice';
import { COMING_NOTE } from '../domain/mediaEntry';
import { probeAudio } from '../photos/audio';
import { fileProblem, UNREADABLE, VaultClosed, type PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import { CHAT_FOLDERS_KEY } from '../storage/vaultOps';

/**
 * Saving Telegram's messages as entries (since 2026-12-10), the same for a chat brought in from Telegram Desktop's
 * export (`TelegramImport.tsx`) and one linked to Telegram live (`telegramLive.ts`): each message an entry whose ID comes from
 * the space, the chat and the message (`telegramCardId`), so one saved before is never saved twice.
 */

/** A message's files by the path it names, opened only when it's saved: from the export's folder, or from Telegram. */
export type TelegramFiles = ReadonlyMap<string, () => Promise<Blob>>;

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
const fileAt = (files: TelegramFiles, path: string) => files.get(norm(path));

/** What a reply shows of the message it answers: its first words, else what it holds. */
export function previewOf(m: TelegramMessage): string {
  const words = m.content
    .flatMap((b) => (b.type === 'paragraph' || b.type === 'codeBlock' ? [b] : (b.content ?? [])))
    .map((b) => (b.content ?? []).map((t) => t.text ?? '').join(''))
    .join(' ')
    .trim();
  if (words) return words.slice(0, 120);
  if (m.media?.look) return { sticker: 'Sticker', round: 'Video message', gif: 'GIF' }[m.media.look];
  return { photo: 'Photo', video: 'Video', voice: 'Voice message', audio: m.media?.name ?? 'Audio', file: m.media?.name ?? 'File' }[m.media?.kind ?? 'file'] ?? 'Message';
}

export interface Saving {
  repo: CardRepository;
  photos: PhotoService;
  vaultId: string;
  /** Telegram's ID for the chat, as the space keeps it (`chat.telegram.chat`). */
  chatId: string;
  files: TelegramFiles;
  /** Every message of the chat known here, by its ID, for a reply's quote. */
  known: ReadonlyMap<number, TelegramMessage>;
  /** The Undo step the entries join, carried from one to the next. */
  action: { current: string };
  /** Saved by the app on its own (a message come in live), not by someone's hand: each its own step, marked so. */
  auto?: boolean;
  /** What a file too big or left out is said to be, after its name. */
  missingNote?: string;
  /**
   * Leaves photos and files to come after the words (`fillFile`), as a chat linked live brings in its history: the
   * entry says what's coming in their place (`standIn`) until then.
   */
  later?: boolean;
  /** The entry a message is when it was written here and sent to Telegram, rather than brought in from it. */
  sentCard?: (messageId: number) => string | undefined;
  /** Matches an outgoing echo to a recently written local card whose `telegram.id` hasn't synced yet. */
  claimLocal?: (m: TelegramMessage) => Promise<string | undefined>;
  /** When true (e.g. disappearing/auto-delete space), skip cloud Vision OCR on saved photos/videos. */
  skipVision?: boolean;
  /** Called right after a fresh card is created so write-back can seed `known` immediately. */
  onSaved?: (card: Card) => Promise<void> | void;
}


/**
 * What an entry shows in place of its photo or file until it's brought in: a sticker its emoji, as Telegram shows one
 * it can't draw, else what it is, "📎 Photo (in Telegram)". Taken out again when it comes.
 */
export function standIn(m: TelegramMessage): string | undefined {
  if (!m.media) return undefined;
  if (m.media.emoji) return m.media.emoji;
  return `📎 ${previewOf({ ...m, content: [] })} (${COMING_NOTE})`;
}

/**
 * What a photo or video still to come stands in as (`TelegramSource.coming`): its shape and Telegram's tiny picture
 * of it, so it takes its place at its size until it comes. Not a sticker, which stands in as its emoji.
 */
export function comingOf(media: TelegramMedia | undefined): TelegramComing | undefined {
  if (!media || (media.kind !== 'photo' && media.kind !== 'video') || media.look === 'sticker') return undefined;
  return {
    kind: media.kind,
    ...(media.look ? { look: media.look } : {}),
    ...(media.width && media.height ? { width: media.width, height: media.height } : {}),
    ...(media.thumb ? { thumb: media.thumb } : {}),
  };
}

const textOf = (node: JSONNode): string => (node.content ?? []).map((t) => t.text ?? '').join('');

type Saved = { node: JSONNode; media: MediaKind };

const PERMANENT_MEDIA_RPC_CODES = new Set([
  'FILE_ID_INVALID',
  'LOCATION_INVALID',
  'MESSAGE_ID_INVALID',
  'MEDIA_EMPTY',
  'FILE_REFERENCE_EMPTY',
  'FILE_REFERENCE_INVALID',
]);

function isPermanentMediaError(err: unknown): boolean {
  const code = err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '';
  if (code) return PERMANENT_MEDIA_RPC_CODES.has(code);
  if (err instanceof Error) {
    return (
      err.message === UNREADABLE ||
      err.message.includes('Files can be up to') ||
      err.message.includes('is empty.') ||
      err.message.includes('where it was taken')
    );
  }
  return false;
}

/**
 * An animated sticker: its still drawn from its animation (or Telegram's own small one), the animation kept beside
 * it as a Live Photo's clip is, so it goes where the still goes. Null if neither can be read, to come in as its emoji.
 */
async function saveAnimatedSticker(s: Saving, media: TelegramMedia, attId: string, skipVision: boolean): Promise<Saved | null> {
  const raw = await fileAt(s.files, media.animation!)?.();
  const json = raw ? await readSticker(raw) : null;
  const drawn = json ? await import('../ui/stickerAnimation').then(({ stickerStill }) => stickerStill(json)).catch(() => null) : null;
  const still = drawn ?? (media.path ? await fileAt(s.files, media.path)?.() : null);
  if (!still) return null;
  const animation = json && raw ? new File([raw], media.name, { type: STICKER_ANIMATION_MIME }) : undefined;
  const { node } = await s.photos.addBlock('photo', new File([still], 'Sticker.webp', { type: still.type || 'image/webp' }), s.vaultId, { motionVideo: animation, id: attId, skipVision });
  return { node: { ...node, attrs: { ...node.attrs, look: 'sticker' } }, media: 'photo' };
}

/** Saves one message's photo or file, returning its block and the kind of entry it makes. */
async function saveMedia(s: Saving, m: TelegramMessage): Promise<Saved | null> {
  if (!m.media) return null;
  const skipVision = !!(s.skipVision || m.viewOnce || m.expiresAt);
  const attId = await telegramAttachmentId(s.vaultId, s.chatId, m.id);
  if (m.media.animation) return saveAnimatedSticker(s, m.media, attId, skipVision);
  const open = fileAt(s.files, m.media.path);
  if (!open) return null;
  const raw = await open();
  // A voice message is named as one recorded here is, by when it was sent, rather than Telegram's file name.
  const name = m.media.kind === 'voice' ? voiceName(new Date(m.at), m.media.name.split('.').pop() || 'ogg') : m.media.name;
  const file = new File([raw], name, { type: m.media.mime ?? raw.type });
  if (m.media.kind === 'photo' || m.media.kind === 'video') {
    if (!file.size) return null;
    const { node } = await s.photos.addBlock(m.media.kind, file, s.vaultId, { id: attId, skipVision });
    return { node: m.media.look ? { ...node, attrs: { ...node.attrs, look: m.media.look } } : node, media: m.media.kind };
  }
  if (fileProblem(file)) return null;
  if (m.media.kind === 'voice' || m.media.kind === 'audio') {
    const facts = await probeAudio(file).catch(() => ({ duration: null, peaks: [] as number[] }));
    const attrs = await s.photos.addFile(file, s.vaultId, facts.duration ?? m.media.duration ?? null, attId);
    return { node: { type: 'file', attrs: { ...attrs, ...(facts.peaks.length ? { peaks: facts.peaks } : {}) } }, media: 'audio' };
  }
  return { node: { type: 'file', attrs: await s.photos.addFile(file, s.vaultId, null, attId) }, media: 'file' };
}

/**
 * Saves one message as an entry, unless it's here already (one deleted, as by an import undone, comes in again on
 * manual import; live sync respects deleted tombstones so "Keep in Telegram" trashed cards never resurrect):
 * 'had' for one that was, else whether it held a file, which the caller sends up now and then.
 */
export async function saveMessage(s: Saving, m: TelegramMessage, batchOf: (m: TelegramMessage) => string | undefined): Promise<'had' | 'saved' | 'saved-file' | 'saved-later'> {
  // Written here and sent: it's here already, as the entry it was written as.
  if (s.sentCard?.(m.id)) return 'had';
  if (s.claimLocal && (await s.claimLocal(m))) return 'had';
  const id = await telegramCardId(s.vaultId, s.chatId, m.id);
  if (await s.repo.isKept(id)) return 'had';
  if (s.auto && typeof s.repo.getCard === 'function' && (await s.repo.getCard(id))) return 'had';
  const later = !!s.later && !!m.media;
  let saved: Saved | null = null;
  if (!later) {
    try {
      saved = await saveMedia(s, m);
    } catch (err) {
      if (err instanceof VaultClosed || err instanceof VaultSealed) throw err;
      if (!isPermanentMediaError(err)) throw err;
      saved = null;
    }
  }
  // A sticker that can't be shown is its emoji, as Telegram shows it where it can't draw one.
  const fallback = !saved && m.media?.emoji ? m.media.emoji : undefined;
  const missing = later ? undefined : (m.missing ?? (m.media && !saved && !fallback ? m.media.name : undefined));
  const coming = later && !fallback ? standIn(m) : undefined;
  const shape = coming ? comingOf(m.media) : undefined;
  const missingLine = missing
    ? m.viewOnce
      ? `🔒 ${missing} (view-once, in Telegram)`
      : `📎 ${missing} (${m.missingReason ?? s.missingNote ?? 'not in the export'})`
    : undefined;
  const content: JSONNode[] = [
    ...(saved ? [saved.node] : []),
    ...(fallback ? [{ type: 'paragraph', content: [{ type: 'text', text: fallback }] }] : []),
    ...m.content,
    ...(missingLine ? [{ type: 'paragraph', content: [{ type: 'text', text: missingLine }] }] : []),
    ...(coming ? [{ type: 'paragraph', content: [{ type: 'text', text: coming }] }] : []),
  ];
  let replyTo: CardReply | undefined;
  if (m.replyTo !== undefined) {
    const to = s.known.get(m.replyTo);
    replyTo = { id: s.sentCard?.(m.replyTo) ?? (await telegramCardId(s.vaultId, s.chatId, m.replyTo)), ...(to ? { authorName: to.author.name, preview: previewOf(to) } : {}) };
  }
  s.action.current = s.repo.action(s.auto ? { auto: true } : { more: s.action.current || undefined });
  const batch = saved && (saved.media === 'photo' || saved.media === 'video') ? batchOf(m) : undefined;
  const created = await s.repo.createNote({
    id,
    title: '',
    content: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] },
    tags: [],
    vaultId: s.vaultId,
    createdAt: m.at,
    author: m.author,
    telegram: { chat: s.chatId, id: m.id, ...(shape ? { coming: shape } : {}) },
    ...(saved ? { media: saved.media } : {}),
    ...(batch ? { batch } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(m.forwardedFrom ? { forwardedFrom: m.forwardedFrom } : {}),
    ...(m.editedAt ? { editedAt: m.editedAt } : {}),
    ...(m.location ? { location: m.location } : {}),
    ...(m.reactions ? { reactions: m.reactions } : {}),
    ...(m.service ? { service: true } : {}),
    ...(m.call ? { call: m.call } : {}),
    ...(m.viewOnce ? { viewOnce: true } : {}),
    ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
  });
  await s.onSaved?.(created);
  return later ? 'saved-later' : saved ? 'saved-file' : 'saved';
}

/**
 * Brings in the photo or file of a message saved before without it (`later`): put first in its entry, as it would
 * have been, in place of what stood in for it, whatever else changed in it since. False if there's no entry for it
 * any more (deleted), or its file can't permanently be had. Rethrows transient/network/flood/auth errors for retry.
 */
export async function fillFile(s: Saving, m: TelegramMessage, batchOf: (m: TelegramMessage) => string | undefined): Promise<boolean> {
  const id = await telegramCardId(s.vaultId, s.chatId, m.id);
  if (!m.media || !(await s.repo.isKept(id))) return false;
  const saved = await saveMedia(s, m).catch((err) => {
    if (err instanceof VaultClosed || err instanceof VaultSealed) throw err;
    if (!isPermanentMediaError(err)) throw err;
    return null;
  });
  const source = { chat: s.chatId, id: m.id };
  if (!saved) {
    // Not to be had: it says it's in Telegram, rather than standing in as if it were coming.
    await s.repo.rewrite(id, (card) => (card.telegram?.coming ? { telegram: source } : null));
    return false;
  }
  const stand = standIn(m);
  const batch = saved.media === 'photo' || saved.media === 'video' ? batchOf(m) : undefined;
  s.repo.action({ auto: true });
  const done = await s.repo.rewrite(id, (card) => {
    if (card.type !== 'note' || card.media) return null;
    const rest = (card.content.content ?? []).filter((n) => !(n.type === 'paragraph' && textOf(n) === stand));
    return { content: { type: 'doc', content: [saved.node, ...rest] }, media: saved.media, telegram: source, ...(batch ? { batch } : {}) };
  });
  return !!done;
}

/** Pins what a "pinned a message" line pinned, from when it was, if that message is here. */
export async function savePin(s: Saving, target: number, at: number): Promise<void> {
  const id = s.sentCard?.(target) ?? (await telegramCardId(s.vaultId, s.chatId, target));
  if (!(await s.repo.isKept(id))) return;
  s.repo.action(s.auto ? { auto: true } : { more: s.action.current || undefined });
  await s.repo.update(id, { pinnedAt: at });
}

/**
 * The space a Telegram chat goes into: the one it went into before (`had`), else a new one named after it, which
 * shows as a chat (`chat.telegram`), with `me` the chat's sender that's this account.
 */
export async function chatSpace(repo: CardRepository, accountId: string, had: Vault | undefined, chat: { id: string; name: string; type?: string }, me?: string): Promise<Vault> {
  const saved = chat.type === 'saved_messages';
  const personal = saved || !chat.type ? undefined : chat.type === 'personal_chat' || chat.type === 'bot_chat';
  const telegram = { chat: chat.id, ...(me ? { me } : {}), ...(saved ? { saved: true as const } : {}), ...(personal !== undefined ? { personal } : {}) };
  let vault = had;
  if (!vault) {
    const created = await repo.createVaultLocal(accountId, { name: chat.name, pin: null, encryption: null });
    vault = await repo.updateVaultLocal(created.id, { chat: { telegram } });
  } else if (
    vault.chat?.telegram?.me !== telegram.me ||
    !!vault.chat?.telegram?.saved !== !!telegram.saved ||
    (telegram.personal !== undefined && vault.chat?.telegram?.personal !== telegram.personal)
  )
    vault = await repo.updateVaultLocal(vault.id, { chat: { ...vault.chat, telegram } });
  // Into the Telegram folder, made if there's none, so the chats from Telegram are together in a tab of their own.
  const folders = withTelegramFolder(((await repo.getMeta(CHAT_FOLDERS_KEY)) as ChatFolder[] | undefined) ?? [], vault.id);
  if (folders) await repo.setChatFoldersLocal(folders);
  return vault;
}
