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
import { VaultSealed } from '../crypto/keyring';
import { plainText } from '../domain/content';
import { canBringIn, telegramCardId, telegramMessages, type TelegramChat, type TelegramMessage } from '../domain/telegramImport';
import type { Card, CardAuthor, JSONNode, Vault } from '../domain/types';
import { VaultClosed, type PhotoService } from '../photos/service';
import { isSealed, type CardRepository } from '../storage/repository';
import { stillAllowed } from '../state/features';
import { deleteTelegramSyncedLink, fetchTelegramSyncedLinks, upsertTelegramSyncedLink } from '../sync/http';
import { reconcileSyncedLinks, startTelegramCoordinator } from './coordinator';
import { DELETING_KEY, LINKED_KEY } from './deleting';
import { exportChat, exportChatId, exportMessage, exportPeerId, type LiveFile } from './fromLive';
import { telegramKeys } from './keys';
import { deleteTelegramIdb, registerTelegramClientReset, registerTelegramFlusher } from './status';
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
import {
  cardFor,
  floodWaitMs,
  isAuthRevoked,
  KNOWN_KEY,
  startWriteBack,
  UNSENT_KEY,
  type WriteBack,
  type WriteLink,
} from './writeBack';

export { isAuthRevoked } from './writeBack';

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
  /** Returns true while an encrypted space is sealed (locked) so live sync defers writes instead of advancing `last`. */
  isVaultSealed?: (vaultId: string) => boolean;
  /** Returns true while a PIN-locked or hidden-locked space is locked on this device. */
  isVaultLocked?: (vaultId: string) => boolean;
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
  /** Timestamp of the latest local link/mode mutation (guards cross-device reconciliation against stale tombstones). */
  updatedAt?: number;
}

/** The chats linked on this device, by their ID as the export writes it (`exportChatId`). */
export type Linked = Record<string, LinkedChat>;


export async function linkedChats(repo: CardRepository): Promise<Linked> {
  const kept = await repo.getMeta(LINKED_KEY);
  return kept && typeof kept === 'object' ? (kept as Linked) : {};
}

/** Serializes read-modify-write mutations to `telegram:linked` so concurrent updates never clobber each other. */
let linkedChanges: Promise<unknown> = Promise.resolve();

function setLinked(repo: CardRepository, change: (linked: Linked) => void, opts: { notify?: boolean } = {}): Promise<Linked> {
  const { notify = true } = opts;
  const next = linkedChanges.then(async () => {
    const linked = { ...(await linkedChats(repo)) };
    change(linked);
    await repo.setMeta(LINKED_KEY, linked);
    if (notify) linksChanged();
    return linked;
  });
  linkedChanges = next.catch(() => undefined);
  return next;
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

/** What sends to Telegram what the person does in the linked chats, scoped per account while `follow` runs. */
const writings = new Map<string, WriteBack>();
/** Active `follow()` stoppers per account so `signOut` halts background writes before clearing metadata. */
const activeUnfollows = new Map<string, (destroyClient?: boolean) => void>();

const clients = new Map<string, TelegramClient>();
const clientStorages = new WeakMap<TelegramClient, IdbStorage>();
/** Tracks in-flight async `client.destroy()` promises so sign-out/account-switch never opens or deletes IDB concurrently. */
const destroyingClients = new Map<string, Promise<void>>();

function trackClientDestroy(accountId: string, work: Promise<void>): Promise<void> {
  const prev = destroyingClients.get(accountId);
  const chained = (prev ? prev.catch(() => undefined).then(() => work) : work).finally(() => {
    if (destroyingClients.get(accountId) === chained) destroyingClients.delete(accountId);
  });
  destroyingClients.set(accountId, chained);
  return chained;
}

function chatTypeFromVault(vault: Vault | undefined): string {
  const tg = vault?.chat?.telegram;
  if (tg?.saved) return 'saved_messages';
  if (tg?.personal === false) return 'private_group';
  return 'personal_chat';
}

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

export async function resetTelegramClient(accountId: string): Promise<void> {
  activeUnfollows.get(accountId)?.(false);
  const existing = clients.get(accountId);
  if (existing) {
    clients.delete(accountId);
    await trackClientDestroy(accountId, existing.destroy().catch(() => undefined));
  } else {
    await destroyingClients.get(accountId)?.catch(() => undefined);
  }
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
  const activeWriting = writings.get(accountId);
  // Stop live listeners first without destroying `client` yet so `logOut()` can still notify Telegram when online.
  activeUnfollows.get(accountId)?.(false);
  await client.logOut().catch(() => undefined);
  // Always wipe mtcute's local session state & IndexedDB even when `logOut()` fails offline.
  await client.notifyLoggedOut().catch(() => undefined);
  await client.destroy().catch(() => undefined);
  clients.delete(accountId);
  await deleteTelegramIdb(accountId);
  // Wait for any in-flight write-back pass to finish flushing before clearing local metadata.
  await activeWriting?.settled().catch(() => undefined);
  // The spaces stay, with all that came in; they're no longer kept up to date.
  await setLinked(repo, (l) => {
    for (const k of Object.keys(l)) delete l[k];
  }, { notify: false });
  // Those still to come can't be had without a sign-in: their entries keep saying they're in Telegram.
  await setComing(repo, (c) => {
    for (const k of Object.keys(c)) delete c[k];
  });
  await repo.setMeta(AVATARS_KEY, {});
  await repo.setMeta(KNOWN_KEY, {});
  await repo.setMeta(DELETING_KEY, {});
  await repo.setMeta(UNSENT_KEY, {});
  publishScroll(accountId, {});
  linksChanged();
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
    try {
      const { raw, file } = exportMessage(m);
      raws.push(raw);
      if (file) files.set(file.path, fetcher(client, file));
      if (m.groupedIdUnique) albums.set(m.id, `telegram-${chat.id}-${m.groupedIdUnique}`);
    } catch {
      // Skip a single malformed MTProto message rather than poison-pilling the entire chat sync batch.
    }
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
  const existing = deps.vaults().find((v) => v.chat?.telegram?.chat === chat.id);
  if (existing && (existing.withheld || deps.isVaultSealed?.(existing.id) || (existing.hidden && deps.isVaultLocked?.(existing.id)))) {
    throw new Error('VAULT_LOCKED');
  }
  const had = existing;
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
  const updatedAt = Date.now();
  await setLinked(deps.repo, (l) => (l[chat.id] = { ...prev, peer, name: chat.name, vault: vault.id, last: after, since, mode, updatedAt }));
  void upsertTelegramSyncedLink(chat.id, { peerId: peer, vaultId: vault.id, name: chat.name, mode, since }, deps.accountId);

  const messages: Message[] = [];
  if (firstPage) messages.push(...(await client.getHistory(peer, { limit: SCROLL_PAGE })));
  else
    for await (const m of client.iterHistory(peer, rest ? {} : { minId: after })) {
      if (signal?.aborted) break;
      messages.push(m);
      if (messages.length % 100 === 0) onProgress?.({ stage: 'fetching', done: messages.length, total: 0 });
    }
  // The words first, so the whole chat is there in moments; its photos and files come after, newest first.
  const { saved, halted } = await saveLive(client, me, chat, vault, messages, deps, { onProgress, signal, action: action ?? { current: '' }, later: { peer } });
  // Only advance scroll/completeness cursors once `saveLive` finished cleanly without aborting or sealing.
  if (!halted && !signal?.aborted && !deps.isVaultSealed?.(vault.id)) {
    if (firstPage) {
      const oldest = messages.reduce((min, m) => Math.min(min, m.id), Infinity);
      await setLinked(deps.repo, (l) => l[chat.id] && Object.assign(l[chat.id], { oldest: Number.isFinite(oldest) ? oldest : undefined, complete: messages.length < SCROLL_PAGE }));
    } else if (mode === 'all') {
      await setLinked(deps.repo, (l) => l[chat.id] && (l[chat.id].complete = true));
    }
  }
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
): Promise<{ saved: number; halted: boolean }> {
  if (deps.isVaultSealed?.(vault.id)) return { saved: 0, halted: true };
  const { read, files, batchOf } = readLive(client, chat, messages, me, deps.account);
  const activeWriting = writings.get(deps.accountId) ?? null;
  const savedCards: Card[] = [];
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
    skipVision: !!vault.chat?.autoDeleteSeconds,
    onSaved: (card) => {
      if (activeWriting) savedCards.push(card);
    },
    sentCard: (id) => activeWriting?.sentCard(vault.id, chat.id, id),
    claimLocal: (m) =>
      activeWriting
        ? activeWriting.claimUnsentCard(vault.id, chat.id, {
            id: m.id,
            at: m.at,
            authorId: m.author.id,
            text: plainText({ type: 'doc', content: m.content }),
            hasMedia: !!m.media,
          })
        : Promise.resolve(undefined),
  };
  let saved = 0;
  let done = 0;
  let newest = 0;
  let halted = false;
  const coming: number[] = [];
  for (const m of read) {
    if (signal?.aborted || deps.isVaultSealed?.(vault.id)) {
      halted = true;
      break;
    }
    if (++done % 10 === 0) onProgress?.({ stage: 'saving', done, total: read.length });
    try {
      const outcome = await saveMessage(saving, m, batchOf);
      if (outcome !== 'had') saved++;
      if (outcome === 'saved-later') coming.push(m.id);
      if (m.pins !== undefined && outcome !== 'had') await savePin(saving, m.pins, m.at);
      if (outcome === 'saved-file' && saved % 10 === 0) await deps.photos.upload();
      // Advance `newest` ONLY after saving succeeds so failed/sealed writes are retried next time.
      newest = Math.max(newest, m.id);
    } catch (err) {
      if (err instanceof VaultSealed || err instanceof VaultClosed) {
        halted = true;
        break;
      }
      // One that can't be saved (its file gone from Telegram) is let go; the rest still come in.
    }
  }
  if (savedCards.length && activeWriting) await activeWriting.heardMany(savedCards).catch(() => undefined);
  // Only as far as it got: stopped partway, the next link goes on from there. Do not broadcast `linksChanged` on cursor ticks.
  if (newest) await setLinked(deps.repo, (l) => l[chat.id] && (l[chat.id].last = Math.max(l[chat.id].last, newest)), { notify: false });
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
  return { saved, halted };
}

/**
 * Changes how a linked chat comes in. To all of it, what's not in yet is brought in (as `linkChat`); to as it's
 * scrolled to, what's in stays, and earlier messages come as they're scrolled to (none, if it was all in).
 */
export async function setLinkMode(client: TelegramClient, me: User, chatId: string, mode: LinkMode, deps: LinkDeps, opts: Parameters<typeof linkChat>[4] = {}): Promise<number> {
  const link = (await linkedChats(deps.repo))[chatId];
  if (!link || (link.mode ?? 'all') === mode) return 0;
  if (mode === 'scroll') {
    await setLinked(deps.repo, (l) => l[chatId] && Object.assign(l[chatId], { mode, complete: l[chatId].complete ?? true, updatedAt: Date.now() }));
    void upsertTelegramSyncedLink(chatId, { peerId: link.peer, vaultId: link.vault, name: link.name, mode, since: link.since ?? Date.now() }, deps.accountId);
    return 0;
  }
  const existingVault = deps.vaults().find((v) => v.id === link.vault || v.chat?.telegram?.chat === chatId);
  const chat: TelegramChat = { id: chatId, name: link.name, type: chatTypeFromVault(existingVault), messages: [], folder: '' };
  const { saved } = await linkChat(client, me, { ...link, chat }, deps, { ...opts, mode });
  return saved;
}

/** Stops keeping a chat up to date. Its space stays, with everything that came in. */
export async function unlinkChat(repo: CardRepository, chatId: string, accountId?: string): Promise<void> {
  await setLinked(repo, (l) => delete l[chatId]);
  void deleteTelegramSyncedLink(chatId, accountId);
}

/** Normalizes `@mtcute` `DeleteMessageUpdate.channelId` (which is already negative in mtcute) to a marked peer ID. */
export function matchDeleteTargetPeer(channelId: number | null | undefined): number | null {
  if (!channelId) return null;
  return channelId > 0 ? -1_000_000_000_000 - channelId : channelId;
}

/** Extracts the marked Telegram peer ID from a raw TL `Peer` object (`peerUser` / `peerChat` / `peerChannel`). */
function rawPeerMarkedId(peer: unknown): number | null {
  if (!peer || typeof peer !== 'object' || !('_' in peer)) return null;
  const p = peer as { _: string; userId?: number; chatId?: number; channelId?: number };
  if (p._ === 'peerUser' && typeof p.userId === 'number') return p.userId;
  if (p._ === 'peerChat' && typeof p.chatId === 'number') return -p.chatId;
  if (p._ === 'peerChannel' && typeof p.channelId === 'number') return -1_000_000_000_000 - p.channelId;
  return null;
}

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
  getWanted: () => { chat: string; ids: number[]; at: number } | null,
  onError?: (err: unknown) => void,
): Promise<void> {
  const busy = new Set<string>();
  // Messages asked of Telegram along with one wanted then, for when theirs come next; null for one it no longer has.
  const asked = new Map<string, Message | null>();
  // Shared flood-wait deadline across all concurrent download workers.
  let floodUntil = 0;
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
  const sleep = (ms: number) =>
    new Promise<void>((wake) => {
      if (signal.aborted) return wake();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        wake();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done);
    });
  const download = async () => {
    while (!signal.aborted) {
      if (floodUntil > Date.now()) {
        await sleep(floodUntil - Date.now());
        continue;
      }
      // While a higher-priority desktop holds the upload lease, defer Telegram media downloads on this device.
      if (!canUploadMedia()) {
        await wait(15_000);
        continue;
      }
      const allVaults = deps.vaults();
      // Defer instead of wiping `telegram:coming` while vaults have not loaded yet.
      if (allVaults.length === 0) {
        await sleep(5_000);
        continue;
      }
      const withheldIds = new Set(allVaults.filter((v) => v.withheld).map((v) => v.id));
      const rawComing = await comingFiles(deps.repo);
      // Exclude sealed or withheld vaults before picking so locked/withheld chats never starve unlocked chats.
      const coming: ComingFiles = {};
      for (const [cid, entry] of Object.entries(rawComing)) {
        if (!deps.isVaultSealed?.(entry.vault) && !withheldIds.has(entry.vault)) coming[cid] = entry;
      }
      const next = nextFiles(coming, getWanted(), Date.now(), busy);
      if (!next) {
        await wait(60_000);
        continue;
      }
      const { chat: chatId, ids } = next;
      const key = fileKey(chatId, ids[0]);
      busy.add(key);
      try {
        const { peer, name, vault: vaultId } = coming[chatId];
        if (deps.isVaultSealed?.(vaultId)) {
          await sleep(5_000);
          continue;
        }
        const currentVaults = deps.vaults();
        const rawVault = currentVaults.find((v) => v.id === vaultId);
        if (currentVaults.length === 0 || rawVault?.withheld) {
          await sleep(5_000);
          continue;
        }
        const vault = rawVault;
        if (vault) {
          // Skip downloading if another device (e.g. desktop) already uploaded and synced this card's media.
          const cardId = await telegramCardId(vault.id, chatId, ids[0]);
          const existingCard = deps.cards().get(cardId);
          if (existingCard && isSealed(existingCard)) {
            await sleep(5_000);
            continue;
          }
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
              const chat: TelegramChat = { id: chatId, name, type: chatTypeFromVault(vault), messages: [], folder: '' };
              const { read, files, batchOf } = readLive(client, chat, [message], me, deps.account);
              const saving: Saving = {
                repo: deps.repo,
                photos: deps.photos,
                vaultId: vault.id,
                chatId,
                files,
                known: new Map(),
                action: { current: '' },
                auto: true,
                skipVision: !!vault.chat?.autoDeleteSeconds,
              };
              // Sent up to Drive as each comes (one upload runs at a time, taking whatever's waiting).
              for (const m of read) if (await fillFile(saving, m, batchOf)) void deps.photos.upload();
            }
          }
        }
        if (signal.aborted) return;
        await setComing(deps.repo, (c) => c[chatId] && (c[chatId].ids = c[chatId].ids.filter((id) => id !== ids[0])));
        deps.sync();
      } catch (err) {
        if (err instanceof VaultClosed || err instanceof VaultSealed) {
          await sleep(10_000);
          continue;
        }
        if (isAuthRevoked(err)) {
          onError?.(err);
          return;
        }
        if (rpcText(err) === 'FILE_REFERENCE_EXPIRED') {
          asked.clear();
          await sleep(2_000);
          continue;
        }
        const waitMs = floodWaitMs(err);
        if (waitMs !== null) {
          floodUntil = Math.max(floodUntil, Date.now() + waitMs);
          await sleep(waitMs);
          continue;
        }
        onError?.(err);
        // Offline, or Telegram asks to wait: try again in a while rather than drop it.
        await sleep(30_000);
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
  let wanted: { chat: string; ids: number[]; at: number } | null = null;
  const coordinator = startTelegramCoordinator(
    (isLeader) => {
      if (isLeader) wakeFiles();
    },
    { accountId: deps.accountId },
  );
  // One at a time, in the order Telegram sent them, so a reply never comes in before what it answers.
  let queue = Promise.resolve();
  const later = (work: () => Promise<void>) => {
    queue = queue.then(() => (stopped ? undefined : work())).catch((err) => onError?.(err));
  };
  const syncRemoteLinks = async () => {
    const remote = await fetchTelegramSyncedLinks(deps.accountId);
    if (!remote || stopped) return;
    const local = await linkedChats(deps.repo);
    const { next, changed, adopted, pushToServer } = reconcileSyncedLinks(local, remote, deps.vaults(), deps.cards(), {
      isVaultSealed: deps.isVaultSealed,
    });
    if (changed) {
      await setLinked(deps.repo, (l) => {
        for (const k of Object.keys(l)) delete l[k];
        Object.assign(l, next);
      });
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
      void upsertTelegramSyncedLink(
        chatId,
        {
          peerId: link.peer,
          vaultId: link.vault,
          name: link.name,
          mode: link.mode ?? 'all',
          since: link.since ?? Date.now(),
        },
        deps.accountId,
      );
    }
  };
  const linkedFor = async (markedId: number) => {
    const id = exportChatId(markedId);
    const link = (await linkedChats(deps.repo))[id];
    const vault = link && deps.vaults().find((v) => v.id === link.vault && !v.withheld);
    return link && vault ? { id, link, vault } : null;
  };
  const chatOf = (id: string, link: LinkedChat, vault?: Vault): TelegramChat => ({
    id,
    name: link.name,
    type: chatTypeFromVault(vault),
    messages: [],
    folder: '',
  });

  const onNew = (m: Message) =>
    later(async () => {
      // Wait for any in-flight write-back send (including channel posts where `isOutgoing` can be false).
      await myWriting.settled();
      const found = await linkedFor(m.chat.id);
      if (found) {
        if (deps.isVaultSealed?.(found.vault.id)) return;
        // When desktop holds the upload lease, save words + thumbnail immediately and let desktop upload full media.
        const { saved } = await saveLive(client, me, chatOf(found.id, found.link, found.vault), found.vault, [m], deps, {
          action: { current: '' },
          auto: true,
          later: coordinator.canUploadMedia() ? undefined : { peer: found.link.peer },
        });
        if (saved > 0 && !m.isOutgoing && deps.onIncomingCard) {
          const cardId = await cardFor(myWriting, found.vault.id, found.id, m.id);
          const card = deps.cards().get(cardId) ?? (await deps.repo.getCard(cardId));
          if (card && !card.deleted && !isSealed(card)) deps.onIncomingCard(card, found.vault);
        }
        if (m.sender?.type === 'user' && !m.sender.isSelf && m.sender.photo?.small) {
          const persist = !found.vault.hidden && !found.vault.encryption;
          void ensureAvatar(`sender:${exportPeerId(m.sender)}`, m.sender.photo.small, (url) => {
            setTelegramSenderAvatar(deps.accountId, exportPeerId(m.sender), url);
          }, persist);
        }
      }
    });

  /** Takes a message as Telegram has it now into its entry: its words, reactions and when it was edited. */
  const applyEdit = async (m: Message) => {
    const found = await linkedFor(m.chat.id);
    if (!found || deps.isVaultSealed?.(found.vault.id)) return;
    const { read } = readLive(client, chatOf(found.id, found.link, found.vault), [m], me, deps.account);
    const edited = read[0];
    if (!edited) return;
    const id = await cardFor(myWriting, found.vault.id, found.id, m.id);
    const existing = deps.cards().get(id);
    if (existing && isSealed(existing)) return;
    // Its words, reactions and when it was edited change; its photo or file stays the one brought in. Telegram's
    // reactions name this account as `user<id>`; here it's the account, as its own reactions are written.
    const card = await deps.repo.rewrite(id, (card) => {
      if (card.type !== 'note' || isSealed(card)) return null;
      const existingNodes = card.content.content ?? [];
      const mediaNodes = existingNodes.filter((n) => n.type === 'photo' || n.type === 'file');
      let nextContent: JSONNode[];
      if (mediaNodes.length) {
        nextContent = [...mediaNodes, ...edited.content];
      } else {
        const standIns = existingNodes.filter((n) => n.type === 'paragraph' && STAND_IN.test((n.content ?? []).map((t) => t.text ?? '').join('')));
        if (standIns.length) nextContent = [...edited.content, ...standIns];
        else if (edited.content.length) nextContent = edited.content;
        else nextContent = existingNodes.length ? existingNodes : [{ type: 'paragraph' }];
      }
      return { content: { type: 'doc', content: nextContent }, editedAt: edited.editedAt ?? null, reactions: edited.reactions ?? {} };
    });
    // What Telegram has now, so it isn't taken for a change to send back.
    await myWriting.heard(card);
  };
  const onEdit = (m: Message) => later(() => applyEdit(m));

  const onDelete = (u: DeleteMessageUpdate) =>
    later(async () => {
      const linked = await linkedChats(deps.repo);
      // A supergroup's or channel's deletion carries a marked (negative) `channelId` in `@mtcute`; a DM or basic group doesn't.
      const targetPeer = matchDeleteTargetPeer(u.channelId);
      const chats = Object.entries(linked).filter(([, l]) => (targetPeer !== null ? l.peer === targetPeer : l.peer > -1_000_000_000_000));
      for (const [id, link] of chats) {
        if (deps.isVaultSealed?.(link.vault)) continue;
        for (const messageId of u.messageIds) {
          try {
            const card = await cardFor(myWriting, link.vault, id, messageId);
            if (!(await deps.repo.isKept(card))) continue;
            deps.repo.action({ auto: true });
            await deps.repo.setDeleted(card, true);
          } catch {
            // Skip sealed/unavailable cards without aborting deletion of the remaining messages.
          }
        }
      }
    });

  // Telegram sends a changed reaction as its own update, which the library leaves raw: the message is fetched again.
  const onRaw = ({ update }: { update: { _: string; peer?: unknown; msgId?: number } }) => {
    if (stopped || update._ !== 'updateMessageReactions' || !update.msgId || !update.peer) return;
    const markedId = rawPeerMarkedId(update.peer);
    if (markedId === null) return;
    const chatId = exportChatId(markedId);
    const msgId = update.msgId;
    const peer = update.peer as Parameters<typeof client.getMessages>[0];
    void linkedChats(deps.repo)
      .then((linked) => {
        if (stopped || !linked[chatId] || deps.isVaultSealed?.(linked[chatId].vault)) return;
        return client.getMessages(peer, msgId).then(([m]) => m && onEdit(m));
      })
      .catch(onError);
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

  const ensureAvatar = async (cacheKey: string, size: ChatPhotoSize, apply: (url: string) => void, persist = true) => {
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
      apply(url);
      if (persist) {
        avatarCache[cacheKey] = { fileId, url };
        persistAvatars();
      }
    } catch {
      // Profile photo unavailable or offline; keep fallback initial/icon.
    } finally {
      avatarInFlight.delete(cacheKey);
    }
  };

  const syncDialogsPresence = async (onlyVaultId?: string) => {
    if (stopped) return;
    const linked = await linkedChats(deps.repo);
    const vaultById = new Map(deps.vaults().filter((v) => !v.withheld).map((v) => [v.id, v]));
    const targets = Object.entries(linked).filter(([, l]) => (!onlyVaultId || l.vault === onlyVaultId) && l.peer !== me.id && vaultById.has(l.vault));
    if (!targets.length) return;
    for (let i = 0; i < targets.length; i += 50) {
      if (stopped) return;
      const chunk = targets.slice(i, i + 50);
      try {
        const dialogs = await client.getPeerDialogs(chunk.map(([, l]) => l.peer));
        for (let j = 0; j < chunk.length; j++) {
          const dialog = dialogs[j];
          const [, link] = chunk[j];
          const vault = vaultById.get(link.vault);
          if (!dialog || !vault) continue;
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
            const persist = !vault.hidden && !vault.encryption;
            void ensureAvatar(`vault:${link.vault}`, peer.photo.small, (url) => {
              setTelegramChatPresence(deps.accountId, link.vault, { avatarUrl: url });
            }, persist);
          }
        }
      } catch (err) {
        if (isAuthRevoked(err)) {
          onError?.(err);
          return;
        }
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
    void linkedFor(upd.chatId)
      .then((found) => {
        if (!found || stopped) return;
        setTelegramChatPresence(deps.accountId, found.vault.id, {
          peer: found.link.peer,
          readOutboxMaxId: upd.maxReadId,
        });
      })
      .catch(() => undefined);
  };

  const onUserStatus = (upd: UserStatusUpdate) => {
    if (stopped) return;
    void linkedChats(deps.repo)
      .then((linked) => {
        if (stopped) return;
        const visibleVaultIds = new Set(deps.vaults().filter((v) => !v.withheld).map((v) => v.id));
        for (const link of Object.values(linked)) {
          if (link.peer === upd.userId && visibleVaultIds.has(link.vault)) {
            setTelegramChatPresence(deps.accountId, link.vault, {
              peer: link.peer,
              status: upd.status,
              lastOnlineAt: upd.lastOnline?.getTime() ?? null,
              nextOfflineAt: upd.nextOffline?.getTime() ?? null,
            });
          }
        }
      })
      .catch(() => undefined);
  };

  const onUserTyping = (upd: UserTypingUpdate) => {
    if (stopped || upd.userId === me.id) return;
    void linkedFor(upd.chatId)
      .then(async (found) => {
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
      })
      .catch(() => undefined);
  };

  const unregisterPresenceActions = registerTelegramPresenceActions(deps.accountId, {
    markRead: (vaultId, maxId) => {
      if (stopped) return;
      void linkedChats(deps.repo)
        .then((linked) => {
          const link = Object.values(linked).find((l) => l.vault === vaultId);
          if (!link || link.peer === me.id) return;
          const targetId = maxId || link.last || 0;
          if (targetId <= 0 || (lastMarkedRead.get(vaultId) ?? 0) >= targetId) return;
          lastMarkedRead.set(vaultId, targetId);
          void client.readHistory(link.peer, { maxId: targetId }).catch(() => undefined);
        })
        .catch(() => undefined);
    },
    setTyping: (vaultId, typing) => {
      if (stopped) return;
      void linkedChats(deps.repo)
        .then((linked) => {
          const link = Object.values(linked).find((l) => l.vault === vaultId);
          if (!link || link.peer === me.id) return;
          void client.sendTyping(link.peer, typing ? 'typing' : 'cancel').catch(() => undefined);
        })
        .catch(() => undefined);
    },
    refresh: (vaultId) => {
      void syncDialogsPresence(vaultId).catch(() => undefined);
    },
  });

  client.onNewMessage.add(onNew);
  client.onEditMessage.add(onEdit);
  client.onDeleteMessage.add(onDelete);
  client.onHistoryRead.add(onHistoryRead);
  client.onUserStatusUpdate.add(onUserStatus);
  client.onUserTyping.add(onUserTyping);
  client.onRawUpdate.add(onRaw as never);
  void syncDialogsPresence().catch(() => undefined);

  // Reconcile cross-device linked chats first, then catch up what came while closed, then live.
  later(async () => {
    await syncRemoteLinks();
    await myWriting.settled();
    const linked = await linkedChats(deps.repo);
    for (const [id, link] of Object.entries(linked)) {
      if (stopped) return;
      const vault = deps.vaults().find((v) => v.id === link.vault && !v.withheld);
      if (!vault || deps.isVaultSealed?.(vault.id)) continue;
      try {
        const messages: Message[] = [];
        const isFirstScrollPage = link.mode === 'scroll' && link.last === 0;
        if (isFirstScrollPage) {
          messages.push(...(await client.getHistory(link.peer, { limit: SCROLL_PAGE })));
          if (stopped) return;
        } else {
          for await (const m of client.iterHistory(link.peer, { minId: link.last })) {
            if (stopped) return;
            messages.push(m);
          }
        }
        const { halted } = await saveLive(client, me, chatOf(id, link, vault), vault, messages, deps, { action: { current: '' }, auto: true, later: { peer: link.peer } });
        if (isFirstScrollPage && !halted && !stopped && !deps.isVaultSealed?.(vault.id)) {
          const oldest = messages.reduce((min, m) => Math.min(min, m.id), Infinity);
          await setLinked(
            deps.repo,
            (l) => l[id] && Object.assign(l[id], { oldest: Number.isFinite(oldest) ? oldest : undefined, complete: messages.length < SCROLL_PAGE }),
            { notify: false },
          );
        }
      } catch (err) {
        onError?.(err);
        if (isAuthRevoked(err)) return;
        // One inaccessible/kicked chat shouldn't prevent catching up the remaining linked chats.
      }
    }
  });
  void client.startUpdatesLoop().catch(onError);

  // What the person does in the linked chats, to Telegram. A chat linked before this could write back is taken as
  // linked now: what was written in it before wasn't meant for Telegram.
  const links = async (): Promise<Record<string, WriteLink>> => {
    let linked = await linkedChats(deps.repo);
    if (Object.values(linked).some((l) => l.since === undefined)) {
      const now = Date.now();
      linked = await setLinked(deps.repo, (l) => Object.values(l).forEach((c) => (c.since ??= now)), { notify: false });
    }
    const visibleVaults = new Set(deps.vaults().filter((v) => !v.withheld).map((v) => v.id));
    return Object.fromEntries(
      Object.entries(linked)
        .filter(([, l]) => visibleVaults.has(l.vault))
        .map(([id, l]) => [id, { peer: l.peer, vault: l.vault, since: l.since! }]),
    );
  };
  const myWriting = startWriteBack(
    client,
    {
      ...deps,
      canWrite: coordinator.canUploadMedia,
      allowed: () => stillAllowed('telegram_sync'),
      isAutoDeleteVault: (vid) => !!deps.vaults().find((v) => v.id === vid)?.chat?.autoDeleteSeconds,
      onError,
    },
    links,
    (_chat, m) => applyEdit(m),
  );
  writings.set(deps.accountId, myWriting);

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
    if (!found || !vault || deps.isVaultSealed?.(vault.id) || loading.has(vaultId)) return;
    const [id, link] = found;
    loading.add(vaultId);
    void publish();
    later(async () => {
      try {
        const page = [...(await client.getHistory(link.peer, { limit: SCROLL_PAGE, ...(link.oldest ? { offset: { id: link.oldest, date: 0 } } : {}) }))];
        const { halted } = await saveLive(client, me, chatOf(id, link, vault), vault, page, deps, { action: { current: '' }, auto: true, later: { peer: link.peer } });
        if (!halted && !stopped && !deps.isVaultSealed?.(vault.id)) {
          const oldest = page.reduce((min, m) => Math.min(min, m.id), link.oldest ?? Infinity);
          await setLinked(deps.repo, (l) => l[id] && Object.assign(l[id], { oldest: Number.isFinite(oldest) ? oldest : undefined, complete: page.length < SCROLL_PAGE }), { notify: false });
        }
      } catch (err) {
        onError?.(err);
      } finally {
        loading.delete(vaultId);
        await publish().catch(() => undefined);
      }
    });
  };
  const unhearEarlier = onEarlierAsked(deps.accountId, (vaultId) => void earlier(vaultId).catch(() => undefined));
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
      return {
        type: 'failed',
        chat: ask.chat,
        message:
          err instanceof Error && err.message === 'CHAT_KIND_LATER'
            ? 'This kind of chat can’t be linked yet.'
            : err instanceof Error && err.message === 'VAULT_LOCKED'
              ? 'Unlock this hidden space first before linking its Telegram chat.'
              : 'Telegram didn’t answer. Try again in a moment.',
      };
    }
  });
  const unhearChanges = onLinksChanged(() => {
    void publish().catch(() => undefined);
    void syncDialogsPresence().catch(() => undefined);
  });
  let lastLinkSyncAt = Date.now();
  const onVisibleLinks = () => {
    if (stopped || typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    if (Date.now() - lastLinkSyncAt < 60_000) return;
    lastLinkSyncAt = Date.now();
    later(() => syncRemoteLinks());
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibleLinks);

  void publish().catch(() => undefined);
  const filling = new AbortController();
  void fillFiles(client, me, deps, filling.signal, coordinator.canUploadMedia, () => wanted, onError);

  const stop = (destroyClient = true) => {
    if (stopped) return;
    stopped = true;
    wanted = null;
    if (activeUnfollows.get(deps.accountId) === stop) activeUnfollows.delete(deps.accountId);
    coordinator.stop();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibleLinks);
    filling.abort();
    myWriting.stop();
    if (writings.get(deps.accountId) === myWriting) writings.delete(deps.accountId);
    unregisterPresenceActions();
    clearTelegramPresence(deps.accountId, true);
    unhearEarlier();
    unhearWanted();
    unhearLinks();
    unhearChanges();
    try {
      publishScroll(deps.accountId, {});
    } catch {
      // Ignore storage errors during teardown.
    }
    client.onNewMessage.remove(onNew);
    client.onEditMessage.remove(onEdit);
    client.onDeleteMessage.remove(onDelete);
    client.onHistoryRead.remove(onHistoryRead);
    client.onUserStatusUpdate.remove(onUserStatus);
    client.onUserTyping.remove(onUserTyping);
    client.onRawUpdate.remove(onRaw as never);
    void client.stopUpdatesLoop().catch(() => undefined);
    if (destroyClient && clients.get(deps.accountId) === client) {
      clients.delete(deps.accountId);
      void trackClientDestroy(
        deps.accountId,
        flushTelegramStorage(client)
          .catch(() => undefined)
          .finally(() => client.destroy().catch(() => undefined)),
      );
    }
  };
  activeUnfollows.set(deps.accountId, stop);
  return () => stop(true);
}
