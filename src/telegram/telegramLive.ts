import {
  IdbStorage,
  TelegramClient,
  type ChatPhotoSize,
  type DeleteMessageUpdate,
  type HistoryReadUpdate,
  type Message,
  type User,
  type UserStatusUpdate,
  type UserTypingUpdate,
} from '@mtcute/web';
import { plainText } from '../domain/content';
import { canBringIn, telegramCardId, telegramMessages, type TelegramChat, type TelegramMessage } from '../domain/telegramImport';
import type { Card, CardAuthor, JSONNode, Vault } from '../domain/types';
import type { PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import { deleteTelegramSyncedLink, fetchTelegramSyncedLinks, upsertTelegramSyncedLink } from '../sync/http';
import { reconcileSyncedLinks, startTelegramCoordinator } from './coordinator';
import { LINKED_KEY } from './deleting';
import { exportChat, exportChatId, exportMessage, exportPeerId, type LiveFile } from './fromLive';
import { telegramKeys } from './keys';
import { registerTelegramClientReset, registerTelegramFlusher } from './status';
import {
  clearTelegramPresence,
  registerTelegramPresenceActions,
  setTelegramChatPresence,
  setTelegramSenderAvatar,
  setTelegramTyping,
  type TelegramTypingAction,
} from './presence';
import { chatSpace, fillFile, saveMessage, savePin, type Saving, type TelegramFiles } from './saveMessages';
import { linksChanged, onLinkAsked, onLinksChanged, type LinkAnswer } from './spaceLink';
import { DOWNLOADS_AT_ONCE, fileKey, nextFiles } from './fileOrder';
import { onEarlierAsked, onFilesWanted, publishScroll, SCROLL_PAGE, type LinkMode, type ScrollState } from './scroll';
import { STAND_IN } from './toTelegram';
import { cardFor, startWriteBack, type WriteBack, type WriteLink } from './writeBack';

/**
 * Telegram live (since 2026-12-10): this device signed in to the person's own Telegram account, as Telegram's own
 * apps are, talking to Telegram's servers itself, never through the app's server. Chats they link each come into a
 * space of their own, as an imported one does (the same one, if it was imported before), with their whole history,
 * then each new message, edit, reaction and deletion as it happens while the app is open, and on opening what came
 * meanwhile; and what the person writes, edits, reacts and deletes for everyone there goes back to Telegram
 * (`writeBack.ts`, including photos, videos, voice messages, files, stickers, locations, and albums). Calls come next.
 *
 * The session (Telegram's key for this device) is kept in this browser's IndexedDB, one for each of the app's
 * accounts, so signing in to Telegram under one account never shows its chats under another.
 */

/** Everything a linked chat's messages are saved with. */
export interface LiveDeps {
  repo: CardRepository;
  photos: PhotoService;
  accountId: string;
  account: CardAuthor;
  vaults: () => readonly Vault[];
  /** Sends what was saved up, after a batch. */
  sync: () => void;
  /** Every card, by ID, as the app has them now, deleted ones too: what's written in a linked chat to send. */
  cards: () => ReadonlyMap<string, Card>;
  /** Hears each change to the cards. */
  onCards: (listener: () => void) => () => void;
  /** Says something to the person, in a toast. */
  tell: (text: string) => void;
  /** Called right after a fresh incoming (non-outgoing) message is saved from Telegram live updates. */
  onIncomingCard?: (card: Card, vault: Vault) => void;
}

/** What linking a chat needs: none of what writing back does. */
export type LinkDeps = Omit<LiveDeps, 'cards' | 'onCards' | 'tell' | 'onIncomingCard'>;

/** A chat linked on this device: its space, and the newest message brought in, to go on from. */
export interface LinkedChat {
  /** Telegram's live ID for it, which history and updates are asked by. */
  peer: number;
  name: string;
  vault: string;
  last: number;
  /** When it was linked: entries written in its space before then weren't for Telegram, and aren't sent. */
  since?: number;
  /** All of it, or as it's scrolled to (`scroll.ts`); all, for one linked before there was a choice. */
  mode?: LinkMode;
  /** As it's scrolled to: the earliest message brought in, to go on back from, and whether that's its first. */
  oldest?: number;
  complete?: boolean;
}

/** The chats linked on this device, by their ID as the export writes it (`exportChatId`). */
export type Linked = Record<string, LinkedChat>;


export async function linkedChats(repo: CardRepository): Promise<Linked> {
  const kept = await repo.getMeta(LINKED_KEY);
  return kept && typeof kept === 'object' ? (kept as Linked) : {};
}

async function setLinked(repo: CardRepository, change: (linked: Linked) => void): Promise<Linked> {
  const linked = { ...(await linkedChats(repo)) };
  change(linked);
  await repo.setMeta(LINKED_KEY, linked);
  linksChanged();
  return linked;
}

/**
 * Photos and files still to come, for each chat whose words came in first (`later`): the IDs of their messages,
 * newest first, with where to ask for them and save them. Kept until each one comes, across closing the app.
 */
export type ComingFiles = Record<string, { peer: number; name: string; vault: string; ids: number[] }>;

const COMING_KEY = 'telegram:coming';

export async function comingFiles(repo: CardRepository): Promise<ComingFiles> {
  const kept = await repo.getMeta(COMING_KEY);
  return kept && typeof kept === 'object' ? (kept as ComingFiles) : {};
}

/** Changes to what's to come, one after another, as several downloads finish at once. */
let comingChanges: Promise<void> = Promise.resolve();

function setComing(repo: CardRepository, change: (coming: ComingFiles) => void): Promise<void> {
  const next = comingChanges.then(async () => {
    const coming = { ...(await comingFiles(repo)) };
    change(coming);
    for (const [id, c] of Object.entries(coming)) if (!c.ids.length) delete coming[id];
    await repo.setMeta(COMING_KEY, coming);
  });
  comingChanges = next.catch(() => undefined);
  return next;
}

/** Wakes what brings in photos and files (`follow`), when a link leaves some to come. */
const wakers = new Set<() => void>();
const wakeFiles = () => wakers.forEach((wake) => wake());

/** What sends to Telegram what the person does in the linked chats, while `follow` runs. */
let writing: WriteBack | null = null;

const clients = new Map<string, TelegramClient>();
const clientStorages = new WeakMap<TelegramClient, IdbStorage>();

/**
 * Forces `@mtcute/web`'s buffered `IdbKvRepository` writes (`dc_main`, `self`, salts) to commit to IndexedDB.
 * Without this, non-DC2 accounts that reload or take a PWA update before an incoming update triggers a save
 * lose `dc_main`, fall back to DC 2, and appear signed out (`AUTH_KEY_UNREGISTERED`).
 */
export async function flushTelegramStorage(client: TelegramClient): Promise<void> {
  const storage = clientStorages.get(client);
  if (storage) {
    await Promise.resolve(storage.driver.save()).catch(() => undefined);
    return;
  }
  const fallback = (client as unknown as { tg?: { mt?: { storage?: { save?: () => Promise<void> } } }; mt?: { storage?: { save?: () => Promise<void> } } });
  await Promise.resolve(fallback.tg?.mt?.storage?.save?.() ?? fallback.mt?.storage?.save?.()).catch(() => undefined);
}

export async function flushAllTelegramStorage(): Promise<void> {
  await Promise.all([...clients.values()].map(flushTelegramStorage));
}

export function resetTelegramClient(accountId: string): void {
  const existing = clients.get(accountId);
  if (!existing) return;
  clients.delete(accountId);
  void existing.destroy().catch(() => undefined);
}

let flushHooksBound = false;
function bindFlushHooks(): void {
  if (flushHooksBound) return;
  flushHooksBound = true;
  registerTelegramFlusher(flushAllTelegramStorage);
  registerTelegramClientReset(resetTelegramClient);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void flushAllTelegramStorage();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      void flushAllTelegramStorage();
    });
    // Evict cached clients when another tab signs out of Telegram so a later re-sign-in doesn't reuse a revoked auth key.
    window.addEventListener('storage', (e) => {
      if (e.key?.startsWith('telegram:') && e.newValue !== '1') {
        resetTelegramClient(e.key.slice('telegram:'.length));
      }
    });
  }
}

/** This account's Telegram connection on this device, made the first time it's asked for. Null with no app keys. */
export function telegramClient(accountId: string): TelegramClient | null {
  const keys = telegramKeys();
  if (!keys) return null;
  bindFlushHooks();
  let client = clients.get(accountId);
  if (!client) {
    const storage = new IdbStorage(`telegram-${accountId}`);
    client = new TelegramClient({ apiId: keys.id, apiHash: keys.hash, storage, logLevel: 1 });
    clientStorages.set(client, storage);
    clients.set(accountId, client);
  }
  return client;
}

const rpcText = (err: unknown): string => (err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '');

/** Who this device is signed in to Telegram as, or null when it isn't (or its sign-in was ended elsewhere). */
export async function signedInAs(client: TelegramClient): Promise<User | null> {
  try {
    const me = await client.getMe();
    await client.notifyLoggedIn(me.raw);
    await flushTelegramStorage(client);
    return me;
  } catch (err) {
    if (['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN'].includes(rpcText(err))) return null;
    throw err;
  }
}

/** Ends this device's sign-in to Telegram: its session is let go on Telegram's side and forgotten here. */
export async function signOut(client: TelegramClient, accountId: string, repo: CardRepository): Promise<void> {
  await client.logOut().catch(() => undefined);
  await client.destroy().catch(() => undefined);
  clients.delete(accountId);
  // The spaces stay, with all that came in; they're no longer kept up to date.
  await repo.setMeta(LINKED_KEY, {});
  // Those still to come can't be had without a sign-in: their entries keep saying they're in Telegram.
  await repo.setMeta(COMING_KEY, {});
  await repo.setMeta(AVATARS_KEY, {});
  clearTelegramPresence(accountId, false);
  void import('./stickers').then((m) => m.clearTelegramStickerCache(accountId)).catch(() => undefined);
}

const AVATARS_KEY = 'telegram:avatars';
type AvatarCache = Record<string, { fileId: string; url: string }>;

function bytesToJpegDataUrl(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

function typingActionOf(status: string): TelegramTypingAction {
  if (status === 'record_voice' || status === 'record_round' || status === 'record_video') return 'recording';
  if (status.startsWith('upload_')) return 'uploading';
  return 'typing';
}

/** A chat in the person's list, with what it shows there. */
export interface LiveChat {
  chat: TelegramChat;
  peer: number;
  at?: number;
  preview: string;
  unread: number;
}

/**
 * Their chats, as Telegram lists them, the latest first: every kind, so the list shows what they have; channels and
 * bots can't be linked yet (`canBringIn`).
 */
export async function listChats(client: TelegramClient, me: User): Promise<LiveChat[]> {
  const out: LiveChat[] = [];
  for await (const d of client.iterDialogs({ archived: 'keep' })) {
    const chat = exportChat(d, me.id);
    const last = d.lastMessage;
    out.push({ chat, peer: d.peer.id, ...(last ? { at: last.date.getTime() } : {}), preview: last?.text.slice(0, 80) || (last?.media ? 'Media' : ''), unread: d.unreadCount });
  }
  return out;
}

/** What the messages of a chat read as, from live messages, and where to fetch each one's file. */
function readLive(client: TelegramClient, chat: TelegramChat, messages: readonly Message[], me: User, account: CardAuthor) {
  const raws: Record<string, unknown>[] = [];
  const files = new Map<string, () => Promise<Blob>>();
  const albums = new Map<number, string>();
  for (const m of messages) {
    const { raw, file } = exportMessage(m);
    raws.push(raw);
    if (file) files.set(file.path, fetcher(client, file));
    if (m.groupedIdUnique) albums.set(m.id, `telegram-${chat.id}-${m.groupedIdUnique}`);
  }
  const read = telegramMessages({ ...chat, messages: raws }, `user${me.id}`, account);
  return { read, files: files as TelegramFiles, batchOf: (m: TelegramMessage) => albums.get(m.id) ?? (m.album !== undefined ? `telegram-${chat.id}-${m.album}` : undefined) };
}

const fetcher = (client: TelegramClient, file: LiveFile) => async () => new Blob([new Uint8Array(await client.downloadAsBuffer(file.location))]);

export interface LinkProgress {
  stage: 'fetching' | 'saving';
  done: number;
  total: number;
}

/**
 * Links a chat: makes (or finds) its space, brings in every message newer than the last one brought in (all of them,
 * the first time), and keeps it linked, so new ones come in as they're sent. Returns how many came in.
 */
export async function linkChat(
  client: TelegramClient,
  me: User,
  live: LiveChat | (LinkedChat & { chat: TelegramChat }),
  deps: LinkDeps,
  {
    onProgress,
    signal,
    action,
    mode: asked,
  }: { onProgress?: (p: LinkProgress) => void; signal?: AbortSignal; action?: { current: string }; mode?: LinkMode } = {},
): Promise<{ vault: Vault; saved: number }> {
  const { chat, peer } = live;
  if (!canBringIn(chat)) throw new Error('CHAT_KIND_LATER');
  const had = deps.vaults().find((v) => v.chat?.telegram?.chat === chat.id && !v.withheld);
  const vault = await chatSpace(deps.repo, deps.accountId, had, chat, `user${me.id}`);
  // A new space, or one newly in the Telegram folder, to the other devices.
  deps.sync();
  const linked = await linkedChats(deps.repo);
  const prev = linked[chat.id];
  const after = prev?.last ?? 0;
  const since = prev?.since ?? Date.now();
  const mode = asked ?? prev?.mode ?? 'all';
  // As it's scrolled to, the first time: its latest page. All of it, after only some was: all of it, what's in
  // already let be. Otherwise: what's newer than the newest brought in (all of it, the first time).
  const firstPage = mode === 'scroll' && !prev;
  const rest = mode === 'all' && prev?.mode === 'scroll' && !prev.complete;
  await setLinked(deps.repo, (l) => (l[chat.id] = { ...prev, peer, name: chat.name, vault: vault.id, last: after, since, mode }));
  void upsertTelegramSyncedLink(chat.id, { peerId: peer, vaultId: vault.id, name: chat.name, mode, since });

  const messages: Message[] = [];
  if (firstPage) messages.push(...(await client.getHistory(peer, { limit: SCROLL_PAGE })));
  else
    for await (const m of client.iterHistory(peer, rest ? {} : { minId: after })) {
      if (signal?.aborted) break;
      messages.push(m);
      if (messages.length % 100 === 0) onProgress?.({ stage: 'fetching', done: messages.length, total: 0 });
    }
  if (firstPage) {
    const oldest = messages.reduce((min, m) => Math.min(min, m.id), Infinity);
    await setLinked(deps.repo, (l) => l[chat.id] && Object.assign(l[chat.id], { oldest: Number.isFinite(oldest) ? oldest : undefined, complete: messages.length < SCROLL_PAGE }));
  } else if (mode === 'all' && !signal?.aborted) await setLinked(deps.repo, (l) => l[chat.id] && (l[chat.id].complete = true));
  // The words first, so the whole chat is there in moments; its photos and files come after, newest first.
  const saved = await saveLive(client, me, chat, vault, messages, deps, { onProgress, signal, action: action ?? { current: '' }, later: { peer } });
  return { vault, saved };
}

/** Saves live messages of a linked chat, oldest first, moving on its newest brought in. */
async function saveLive(
  client: TelegramClient,
  me: User,
  chat: TelegramChat,
  vault: Vault,
  messages: readonly Message[],
  deps: LinkDeps,
  {
    onProgress,
    signal,
    action,
    auto,
    later,
  }: { onProgress?: (p: LinkProgress) => void; signal?: AbortSignal; action: { current: string }; auto?: boolean; later?: { peer: number } },
): Promise<number> {
  const { read, files, batchOf } = readLive(client, chat, messages, me, deps.account);
  const saving: Saving = {
    repo: deps.repo,
    photos: deps.photos,
    vaultId: vault.id,
    chatId: chat.id,
    files,
    known: new Map(read.map((m) => [m.id, m])),
    action,
    auto,
    later: !!later,
    missingNote: 'over 100 MB, in Telegram',
    sentCard: (id) => writing?.sentCard(vault.id, chat.id, id),
    claimLocal: (m) =>
      writing
        ? writing.claimUnsentCard(vault.id, chat.id, {
            id: m.id,
            at: m.at,
            authorId: m.author.id,
            text: plainText({ type: 'doc', content: m.content }),
          })
        : Promise.resolve(undefined),
  };
  let saved = 0;
  let done = 0;
  let newest = 0;
  const coming: number[] = [];
  for (const m of read) {
    if (signal?.aborted) break;
    if (++done % 10 === 0) onProgress?.({ stage: 'saving', done, total: read.length });
    try {
      const outcome = await saveMessage(saving, m, batchOf);
      if (outcome !== 'had') saved++;
      if (outcome === 'saved-later') coming.push(m.id);
      if (m.pins !== undefined && outcome !== 'had') await savePin(saving, m.pins, m.at);
      if (outcome === 'saved-file' && saved % 10 === 0) await deps.photos.upload();
    } catch {
      // One that can't be saved (its file gone from Telegram) is let go; the rest still come in.
    }
    newest = Math.max(newest, m.id);
  }
  // Only as far as it got: stopped partway, the next link goes on from there.
  if (newest) await setLinked(deps.repo, (l) => l[chat.id] && (l[chat.id].last = Math.max(l[chat.id].last, newest)));
  if (later && coming.length) {
    await setComing(deps.repo, (c) => {
      const ids = new Set([...(c[chat.id]?.ids ?? []), ...coming]);
      c[chat.id] = { peer: later.peer, name: chat.name, vault: vault.id, ids: [...ids].sort((a, b) => b - a) };
    });
    wakeFiles();
  }
  if (saved) {
    void deps.photos.upload();
    deps.sync();
  }
  return saved;
}

/**
 * Changes how a linked chat comes in. To all of it, what's not in yet is brought in (as `linkChat`); to as it's
 * scrolled to, what's in stays, and earlier messages come as they're scrolled to (none, if it was all in).
 */
export async function setLinkMode(client: TelegramClient, me: User, chatId: string, mode: LinkMode, deps: LinkDeps, opts: Parameters<typeof linkChat>[4] = {}): Promise<number> {
  const link = (await linkedChats(deps.repo))[chatId];
  if (!link || (link.mode ?? 'all') === mode) return 0;
  if (mode === 'scroll') {
    await setLinked(deps.repo, (l) => l[chatId] && Object.assign(l[chatId], { mode, complete: l[chatId].complete ?? true }));
    void upsertTelegramSyncedLink(chatId, { peerId: link.peer, vaultId: link.vault, name: link.name, mode, since: link.since ?? Date.now() });
    return 0;
  }
  const chat: TelegramChat = { id: chatId, name: link.name, type: 'personal_chat', messages: [], folder: '' };
  const { saved } = await linkChat(client, me, { ...link, chat }, deps, { ...opts, mode });
  return saved;
}

/** Stops keeping a chat up to date. Its space stays, with everything that came in. */
export async function unlinkChat(repo: CardRepository, chatId: string): Promise<void> {
  await setLinked(repo, (l) => delete l[chatId]);
  void deleteTelegramSyncedLink(chatId);
}

/** The messages on screen and near it, nearest the middle first, whose files come before the rest (`wantFiles`). */
let wanted: { chat: string; ids: number[]; at: number } | null = null;

/**
 * Brings in the photos and files left to come after the words, a few at once (`DOWNLOADS_AT_ONCE`), each download
 * taking the next as it's done: those of the messages on screen first, nearest the middle first, so a change of
 * screen is followed at once; otherwise the newest first. Waits for more when none are left. Stops with `signal`;
 * what's left goes on next time.
 */
async function fillFiles(
  client: TelegramClient,
  me: User,
  deps: LiveDeps,
  signal: AbortSignal,
  canUploadMedia: () => boolean,
  onError?: (err: unknown) => void,
): Promise<void> {
  const busy = new Set<string>();
  // Messages asked of Telegram along with one wanted then, for when theirs come next; null for one it no longer has.
  const asked = new Map<string, Message | null>();
  const wait = (ms: number) =>
    new Promise<void>((wake) => {
      if (signal.aborted) return wake();
      const done = () => {
        wakers.delete(done);
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        wake();
      };
      const timer = setTimeout(done, ms);
      wakers.add(done);
      signal.addEventListener('abort', done);
    });
  const download = async () => {
    while (!signal.aborted) {
      // While a higher-priority desktop holds the upload lease, defer Telegram media downloads on this device.
      if (!canUploadMedia()) {
        await wait(15_000);
        continue;
      }
      const coming = await comingFiles(deps.repo);
      const next = nextFiles(coming, wanted, Date.now(), busy);
      if (!next) {
        await wait(60_000);
        continue;
      }
      const { chat: chatId, ids } = next;
      const key = fileKey(chatId, ids[0]);
      busy.add(key);
      try {
        const { peer, name, vault: vaultId } = coming[chatId];
        const vault = deps.vaults().find((v) => v.id === vaultId && !v.withheld);
        if (vault) {
          // Skip downloading if another device (e.g. desktop) already uploaded and synced this card's media.
          const cardId = await telegramCardId(vault.id, chatId, ids[0]);
          const existingCard = deps.cards().get(cardId);
          const alreadyFilled = existingCard && !existingCard.deleted && existingCard.type === 'note' && !existingCard.telegram?.coming && !!existingCard.media;
          if (!alreadyFilled) {
            if (!asked.has(key)) {
              if (asked.size > 200) asked.clear();
              const ask = ids.filter((id) => id === ids[0] || !asked.has(fileKey(chatId, id)));
              const got = await client.getMessages(peer, ask);
              ask.forEach((id, i) => asked.set(fileKey(chatId, id), got[i] ?? null));
            }
            const message = asked.get(key);
            asked.delete(key);
            // One Telegram no longer has is done with; one that can't be had keeps saying it's in Telegram.
            if (message) {
              const chat: TelegramChat = { id: chatId, name, type: 'personal_chat', messages: [], folder: '' };
              const { read, files, batchOf } = readLive(client, chat, [message], me, deps.account);
              const saving: Saving = { repo: deps.repo, photos: deps.photos, vaultId: vault.id, chatId, files, known: new Map(), action: { current: '' }, auto: true };
              // Sent up to Drive as each comes (one upload runs at a time, taking whatever's waiting).
              for (const m of read) if (await fillFile(saving, m, batchOf).catch(() => false)) void deps.photos.upload();
            }
          }
        }
        if (signal.aborted) return;
        await setComing(deps.repo, (c) => c[chatId] && (c[chatId].ids = c[chatId].ids.filter((id) => id !== ids[0])));
        deps.sync();
      } catch (err) {
        onError?.(err);
        // Offline, or Telegram asks to wait: try again in a while rather than drop it.
        await new Promise<void>((wake) => {
          if (signal.aborted) return wake();
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            wake();
          };
          const timer = setTimeout(done, 30_000);
          signal.addEventListener('abort', done);
        });
      } finally {
        busy.delete(key);
      }
    }
  };
  await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, download));
}

/**
 * Keeps the linked chats up to date while the app is open: first what came while it was closed, then each new
 * message, edit, reaction and deletion as Telegram sends it. Returns what stops it.
 */
export function follow(client: TelegramClient, me: User, deps: LiveDeps, onError?: (err: unknown) => void): () => void {
  let stopped = false;
  const coordinator = startTelegramCoordinator((isLeader) => {
    if (isLeader) wakeFiles();
  });
  // One at a time, in the order Telegram sent them, so a reply never comes in before what it answers.
  let queue = Promise.resolve();
  const later = (work: () => Promise<void>) => {
    queue = queue.then(() => (stopped ? undefined : work())).catch((err) => onError?.(err));
  };
  const syncRemoteLinks = async () => {
    const remote = await fetchTelegramSyncedLinks();
    if (!remote || stopped) return;
    const local = await linkedChats(deps.repo);
    const { next, changed, adopted, pushToServer } = reconcileSyncedLinks(local, remote, deps.vaults(), deps.cards());
    if (changed) {
      await deps.repo.setMeta(LINKED_KEY, next);
      linksChanged();
    }
    if (adopted.length) {
      // Warm mtcute's local peer/accessHash cache on a newly signed-in device before calling `iterHistory`.
      try {
        for await (const _ of client.iterDialogs({ archived: 'keep' })) {
          void _;
          if (stopped) return;
        }
      } catch {
        // Ignore transient RPC errors; next open will retry.
      }
    }
    for (const { chatId, link } of pushToServer) {
      void upsertTelegramSyncedLink(chatId, {
        peerId: link.peer,
        vaultId: link.vault,
        name: link.name,
        mode: link.mode ?? 'all',
        since: link.since ?? Date.now(),
      });
    }
  };
  const linkedFor = async (markedId: number) => {
    const id = exportChatId(markedId);
    const link = (await linkedChats(deps.repo))[id];
    const vault = link && deps.vaults().find((v) => v.id === link.vault && !v.withheld);
    return link && vault ? { id, link, vault } : null;
  };
  const chatOf = (id: string, link: LinkedChat): TelegramChat => ({ id, name: link.name, type: 'personal_chat', messages: [], folder: '' });

  const onNew = (m: Message) =>
    later(async () => {
      // Wait for any in-flight write-back send (including channel posts where `isOutgoing` can be false).
      await writing?.settled();
      const found = await linkedFor(m.chat.id);
      if (found) {
        // When desktop holds the upload lease, save words + thumbnail immediately and let desktop upload full media.
        const saved = await saveLive(client, me, chatOf(found.id, found.link), found.vault, [m], deps, {
          action: { current: '' },
          auto: true,
          later: coordinator.canUploadMedia() ? undefined : { peer: found.link.peer },
        });
        if (saved > 0 && !m.isOutgoing && deps.onIncomingCard) {
          const cardId = await cardFor(writing, found.vault.id, found.id, m.id);
          const card = deps.cards().get(cardId) ?? (await deps.repo.getCard(cardId));
          if (card && !card.deleted) deps.onIncomingCard(card, found.vault);
        }
        if (m.sender?.type === 'user' && !m.sender.isSelf && m.sender.photo?.small) {
          void ensureAvatar(`sender:${exportPeerId(m.sender)}`, m.sender.photo.small, (url) => {
            setTelegramSenderAvatar(deps.accountId, exportPeerId(m.sender), url);
          });
        }
      }
    });

  /** Takes a message as Telegram has it now into its entry: its words, reactions and when it was edited. */
  const applyEdit = async (m: Message) => {
    const found = await linkedFor(m.chat.id);
    if (!found) return;
    const { read } = readLive(client, chatOf(found.id, found.link), [m], me, deps.account);
    const edited = read[0];
    if (!edited) return;
    const id = await cardFor(writing, found.vault.id, found.id, m.id);
    // Its words, reactions and when it was edited change; its photo or file stays the one brought in. Telegram's
    // reactions name this account as `user<id>`; here it's the account, as its own reactions are written.
    const card = await deps.repo.rewrite(id, (card) => {
      if (card.type !== 'note') return null;
      const existing = card.content.content ?? [];
      const mediaNodes = existing.filter((n) => n.type === 'photo' || n.type === 'file');
      let nextContent: JSONNode[];
      if (mediaNodes.length) {
        nextContent = [...mediaNodes, ...edited.content];
      } else {
        const standIns = existing.filter((n) => n.type === 'paragraph' && STAND_IN.test((n.content ?? []).map((t) => t.text ?? '').join('')));
        if (standIns.length) nextContent = [...edited.content, ...standIns];
        else if (edited.content.length) nextContent = edited.content;
        else nextContent = existing.length ? existing : [{ type: 'paragraph' }];
      }
      return { content: { type: 'doc', content: nextContent }, editedAt: edited.editedAt ?? null, reactions: edited.reactions ?? {} };
    });
    // What Telegram has now, so it isn't taken for a change to send back.
    await writing?.heard(card);
  };
  const onEdit = (m: Message) => later(() => applyEdit(m));

  const onDelete = (u: DeleteMessageUpdate) =>
    later(async () => {
      const linked = await linkedChats(deps.repo);
      // A group's or channel's deletion says which it is; a chat's or a small group's doesn't, but its IDs are this
      // account's own, so whichever linked chat has it.
      const chats = Object.entries(linked).filter(([, l]) => (u.channelId ? l.peer === -1_000_000_000_000 - u.channelId : l.peer > -1_000_000_000_000));
      for (const [id, link] of chats)
        for (const messageId of u.messageIds) {
          const card = await cardFor(writing, link.vault, id, messageId);
          if (!(await deps.repo.isKept(card))) continue;
          deps.repo.action({ auto: true });
          await deps.repo.setDeleted(card, true);
        }
    });

  // Telegram sends a changed reaction as its own update, which the library leaves raw: the message is fetched again.
  const onRaw = ({ update }: { update: { _: string; peer?: unknown; msgId?: number } }) => {
    if (update._ !== 'updateMessageReactions' || !update.msgId || !update.peer) return;
    const peer = update.peer as Parameters<typeof client.getMessages>[0];
    void client.getMessages(peer, update.msgId).then(([m]) => m && onEdit(m), onError);
  };

  // Live Telegram read receipts (`readOutboxMaxId`), online/last-seen status, typing indicators, and cached chat/user photos.
  let avatarCache: AvatarCache = {};
  const avatarInFlight = new Set<string>();
  const userNames = new Map<number, string>();
  const lastMarkedRead = new Map<string, number>();

  const persistAvatars = () => {
    const entries = Object.entries(avatarCache);
    if (entries.length > 200) avatarCache = Object.fromEntries(entries.slice(-200));
    void deps.repo.setMeta(AVATARS_KEY, avatarCache).catch(() => undefined);
  };

  const ensureAvatar = async (cacheKey: string, size: ChatPhotoSize, apply: (url: string) => void) => {
    const fileId = size.uniqueFileId;
    const hit = avatarCache[cacheKey];
    if (hit && hit.fileId === fileId) {
      apply(hit.url);
      return;
    }
    if (avatarInFlight.has(cacheKey) || stopped) return;
    avatarInFlight.add(cacheKey);
    try {
      const buf = await client.downloadAsBuffer(size);
      if (stopped || !buf.length) return;
      const url = bytesToJpegDataUrl(buf);
      avatarCache[cacheKey] = { fileId, url };
      apply(url);
      persistAvatars();
    } catch {
      // Profile photo unavailable or offline; keep fallback initial/icon.
    } finally {
      avatarInFlight.delete(cacheKey);
    }
  };

  const syncDialogsPresence = async (onlyVaultId?: string) => {
    if (stopped) return;
    const linked = await linkedChats(deps.repo);
    const targets = Object.entries(linked).filter(([, l]) => (!onlyVaultId || l.vault === onlyVaultId) && l.peer !== me.id);
    if (!targets.length) return;
    for (let i = 0; i < targets.length; i += 50) {
      if (stopped) return;
      const chunk = targets.slice(i, i + 50);
      try {
        const dialogs = await client.getPeerDialogs(chunk.map(([, l]) => l.peer));
        for (let j = 0; j < chunk.length; j++) {
          const dialog = dialogs[j];
          const [, link] = chunk[j];
          if (!dialog) continue;
          const peer = dialog.peer;
          const userPatch =
            peer.type === 'user' && !peer.isSelf
              ? {
                  status: peer.status,
                  lastOnlineAt: peer.lastOnline?.getTime() ?? null,
                  nextOfflineAt: peer.nextOffline?.getTime() ?? null,
                }
              : {};
          setTelegramChatPresence(deps.accountId, link.vault, {
            peer: link.peer,
            readOutboxMaxId: dialog.lastReadOutgoing,
            ...userPatch,
          });
          if (peer.type === 'user' && peer.displayName) userNames.set(peer.id, peer.displayName);
          if (peer.photo?.small) {
            void ensureAvatar(`vault:${link.vault}`, peer.photo.small, (url) => {
              setTelegramChatPresence(deps.accountId, link.vault, { avatarUrl: url });
            });
          }
        }
      } catch {
        // Ignore transient Telegram RPC errors; next open/event will refresh.
      }
    }
  };

  // Hydrate cached Telegram avatars immediately before Telegram finishes syncing dialogs.
  void deps.repo
    .getMeta(AVATARS_KEY)
    .then((raw) => {
      if (stopped || !raw || typeof raw !== 'object') return;
      avatarCache = { ...(raw as AvatarCache) };
      for (const [key, item] of Object.entries(avatarCache)) {
        if (!item?.url) continue;
        if (key.startsWith('vault:')) setTelegramChatPresence(deps.accountId, key.slice(6), { avatarUrl: item.url });
        else if (key.startsWith('sender:')) setTelegramSenderAvatar(deps.accountId, key.slice(7), item.url);
      }
    })
    .catch(() => undefined);

  const onHistoryRead = (upd: HistoryReadUpdate) => {
    if (!upd.isOutbox || stopped) return;
    void linkedFor(upd.chatId).then((found) => {
      if (!found || stopped) return;
      setTelegramChatPresence(deps.accountId, found.vault.id, {
        peer: found.link.peer,
        readOutboxMaxId: upd.maxReadId,
      });
    });
  };

  const onUserStatus = (upd: UserStatusUpdate) => {
    if (stopped) return;
    void linkedChats(deps.repo).then((linked) => {
      if (stopped) return;
      for (const link of Object.values(linked)) {
        if (link.peer === upd.userId) {
          setTelegramChatPresence(deps.accountId, link.vault, {
            peer: link.peer,
            status: upd.status,
            lastOnlineAt: upd.lastOnline?.getTime() ?? null,
            nextOfflineAt: upd.nextOffline?.getTime() ?? null,
          });
        }
      }
    });
  };

  const onUserTyping = (upd: UserTypingUpdate) => {
    if (stopped || upd.userId === me.id) return;
    void linkedFor(upd.chatId).then(async (found) => {
      if (!found || stopped) return;
      if (upd.status === 'cancel') {
        setTelegramTyping(deps.accountId, found.vault.id, { id: String(upd.userId), cancel: true });
        return;
      }
      let name = upd.chatId === upd.userId ? found.link.name : userNames.get(upd.userId);
      if (!name) {
        const [u] = await client.getUsers(upd.userId).catch(() => [null]);
        name = u?.displayName || 'Someone';
        userNames.set(upd.userId, name);
      }
      setTelegramTyping(deps.accountId, found.vault.id, {
        id: String(upd.userId),
        name,
        action: typingActionOf(upd.status),
        until: Date.now() + 6_000,
      });
    });
  };

  const unregisterPresenceActions = registerTelegramPresenceActions(deps.accountId, {
    markRead: (vaultId, maxId) => {
      if (stopped) return;
      void linkedChats(deps.repo).then((linked) => {
        const link = Object.values(linked).find((l) => l.vault === vaultId);
        if (!link || link.peer === me.id) return;
        const targetId = maxId || link.last || 0;
        if (targetId <= 0 || (lastMarkedRead.get(vaultId) ?? 0) >= targetId) return;
        lastMarkedRead.set(vaultId, targetId);
        void client.readHistory(link.peer, { maxId: targetId }).catch(() => undefined);
      });
    },
    setTyping: (vaultId, typing) => {
      if (stopped) return;
      void linkedChats(deps.repo).then((linked) => {
        const link = Object.values(linked).find((l) => l.vault === vaultId);
        if (!link || link.peer === me.id) return;
        void client.sendTyping(link.peer, typing ? 'typing' : 'cancel').catch(() => undefined);
      });
    },
    refresh: (vaultId) => {
      void syncDialogsPresence(vaultId);
    },
  });

  client.onNewMessage.add(onNew);
  client.onEditMessage.add(onEdit);
  client.onDeleteMessage.add(onDelete);
  client.onHistoryRead.add(onHistoryRead);
  client.onUserStatusUpdate.add(onUserStatus);
  client.onUserTyping.add(onUserTyping);
  client.onRawUpdate.add(onRaw as never);
  void syncDialogsPresence();

  // Reconcile cross-device linked chats first, then catch up what came while closed, then live.
  later(async () => {
    await syncRemoteLinks();
    await writing?.settled();
    const linked = await linkedChats(deps.repo);
    for (const [id, link] of Object.entries(linked)) {
      if (stopped) return;
      const vault = deps.vaults().find((v) => v.id === link.vault && !v.withheld);
      if (!vault) continue;
      const messages: Message[] = [];
      for await (const m of client.iterHistory(link.peer, { minId: link.last })) {
        if (stopped) return;
        messages.push(m);
      }
      await saveLive(client, me, chatOf(id, link), vault, messages, deps, { action: { current: '' }, auto: true, later: { peer: link.peer } });
    }
  });
  void client.startUpdatesLoop().catch(onError);

  // What the person does in the linked chats, to Telegram. A chat linked before this could write back is taken as
  // linked now: what was written in it before wasn't meant for Telegram.
  const links = async (): Promise<Record<string, WriteLink>> => {
    let linked = await linkedChats(deps.repo);
    if (Object.values(linked).some((l) => l.since === undefined)) {
      const now = Date.now();
      linked = await setLinked(deps.repo, (l) => Object.values(l).forEach((c) => (c.since ??= now)));
    }
    return Object.fromEntries(Object.entries(linked).map(([id, l]) => [id, { peer: l.peer, vault: l.vault, since: l.since! }]));
  };
  writing = startWriteBack(client, deps, links, (_chat, m) => applyEdit(m));

  // Chats linked as they're scrolled to: each space says whether there's more, and asks for a page as it's reached.
  const loading = new Set<string>();
  const publish = async () => {
    const linked = await linkedChats(deps.repo);
    const state: ScrollState = {};
    for (const l of Object.values(linked)) if (l.mode === 'scroll') state[l.vault] = { complete: !!l.complete, loading: loading.has(l.vault) };
    publishScroll(deps.accountId, state);
  };
  const earlier = async (vaultId: string) => {
    const linked = await linkedChats(deps.repo);
    const found = Object.entries(linked).find(([, l]) => l.vault === vaultId && l.mode === 'scroll' && !l.complete);
    const vault = deps.vaults().find((v) => v.id === vaultId && !v.withheld);
    if (!found || !vault || loading.has(vaultId)) return;
    const [id, link] = found;
    loading.add(vaultId);
    void publish();
    later(async () => {
      try {
        const page = [...(await client.getHistory(link.peer, { limit: SCROLL_PAGE, ...(link.oldest ? { offset: { id: link.oldest, date: 0 } } : {}) }))];
        await saveLive(client, me, chatOf(id, link), vault, page, deps, { action: { current: '' }, auto: true, later: { peer: link.peer } });
        const oldest = page.reduce((min, m) => Math.min(min, m.id), link.oldest ?? Infinity);
        await setLinked(deps.repo, (l) => l[id] && Object.assign(l[id], { oldest: Number.isFinite(oldest) ? oldest : undefined, complete: page.length < SCROLL_PAGE }));
      } catch (err) {
        onError?.(err);
      } finally {
        loading.delete(vaultId);
        await publish();
      }
    });
  };
  const unhearEarlier = onEarlierAsked(deps.accountId, (vaultId) => void earlier(vaultId));
  const unhearWanted = onFilesWanted(deps.accountId, (chat, ids) => {
    wanted = { chat, ids, at: Date.now() };
    wakeFiles();
  });

  // A space's settings asking for its chat to be linked again, or brought in another way (`spaceLink.ts`).
  const unhearLinks = onLinkAsked(deps.accountId, async (ask): Promise<LinkAnswer> => {
    try {
      if (ask.type === 'mode') {
        const saved = await setLinkMode(client, me, ask.chat, ask.mode, deps);
        return { type: 'linked', chat: ask.chat, saved };
      }
      const found = (await listChats(client, me)).find((c) => c.chat.id === ask.chat);
      if (!found) return { type: 'failed', chat: ask.chat, message: 'This chat isn’t in your Telegram any more.' };
      const { saved } = await linkChat(client, me, found, deps, { mode: ask.mode });
      return { type: 'linked', chat: ask.chat, saved };
    } catch (err) {
      return { type: 'failed', chat: ask.chat, message: err instanceof Error && err.message === 'CHAT_KIND_LATER' ? 'This kind of chat can’t be linked yet.' : 'Telegram didn’t answer. Try again in a moment.' };
    }
  });
  const unhearChanges = onLinksChanged(() => {
    void publish();
    void syncDialogsPresence();
  });
  let lastLinkSyncAt = Date.now();
  const onVisibleLinks = () => {
    if (stopped || typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    if (Date.now() - lastLinkSyncAt < 60_000) return;
    lastLinkSyncAt = Date.now();
    later(() => syncRemoteLinks());
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibleLinks);

  void publish();
  const filling = new AbortController();
  void fillFiles(client, me, deps, filling.signal, coordinator.canUploadMedia, onError);

  return () => {
    stopped = true;
    coordinator.stop();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibleLinks);
    filling.abort();
    writing?.stop();
    writing = null;
    unregisterPresenceActions();
    clearTelegramPresence(deps.accountId, true);
    unhearEarlier();
    unhearWanted();
    unhearLinks();
    unhearChanges();
    publishScroll(deps.accountId, {});
    client.onNewMessage.remove(onNew);
    client.onEditMessage.remove(onEdit);
    client.onDeleteMessage.remove(onDelete);
    client.onHistoryRead.remove(onHistoryRead);
    client.onUserStatusUpdate.remove(onUserStatus);
    client.onUserTyping.remove(onUserTyping);
    client.onRawUpdate.remove(onRaw as never);
    void client.stopUpdatesLoop().catch(() => undefined);
  };
}
