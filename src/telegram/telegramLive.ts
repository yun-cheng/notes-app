import { TelegramClient, type DeleteMessageUpdate, type Message, type User } from '@mtcute/web';
import { canBringIn, telegramCardId, telegramMessages, type TelegramChat, type TelegramMessage } from '../domain/telegramImport';
import type { CardAuthor, Vault } from '../domain/types';
import type { PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import { exportChat, exportChatId, exportMessage, type LiveFile } from './fromLive';
import { telegramKeys } from './keys';
import { chatSpace, fillFile, saveMessage, savePin, type Saving, type TelegramFiles } from './saveMessages';

/**
 * Telegram live (since 2026-12-10): this device signed in to the person's own Telegram account, as Telegram's own
 * apps are, talking to Telegram's servers itself, never through the app's server. Chats they link each come into a
 * space of their own, as an imported one does (the same one, if it was imported before), with their whole history,
 * then each new message, edit, reaction and deletion as it happens while the app is open, and on opening what came
 * meanwhile. Read only so far: writing back, sending files and calls come next (TELEGRAM.md).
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
}

/** A chat linked on this device: its space, and the newest message brought in, to go on from. */
export interface LinkedChat {
  /** Telegram's live ID for it, which history and updates are asked by. */
  peer: number;
  name: string;
  vault: string;
  last: number;
}

/** The chats linked on this device, by their ID as the export writes it (`exportChatId`). */
export type Linked = Record<string, LinkedChat>;

const LINKED_KEY = 'telegram:linked';

export async function linkedChats(repo: CardRepository): Promise<Linked> {
  const kept = await repo.getMeta(LINKED_KEY);
  return kept && typeof kept === 'object' ? (kept as Linked) : {};
}

async function setLinked(repo: CardRepository, change: (linked: Linked) => void): Promise<Linked> {
  const linked = { ...(await linkedChats(repo)) };
  change(linked);
  await repo.setMeta(LINKED_KEY, linked);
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

async function setComing(repo: CardRepository, change: (coming: ComingFiles) => void): Promise<void> {
  const coming = { ...(await comingFiles(repo)) };
  change(coming);
  for (const [id, c] of Object.entries(coming)) if (!c.ids.length) delete coming[id];
  await repo.setMeta(COMING_KEY, coming);
}

/** Wakes what brings in photos and files (`follow`), when a link leaves some to come. */
const wakers = new Set<() => void>();
const wakeFiles = () => wakers.forEach((wake) => wake());

const clients = new Map<string, TelegramClient>();

/** This account's Telegram connection on this device, made the first time it's asked for. Null with no app keys. */
export function telegramClient(accountId: string): TelegramClient | null {
  const keys = telegramKeys();
  if (!keys) return null;
  let client = clients.get(accountId);
  if (!client) {
    client = new TelegramClient({ apiId: keys.id, apiHash: keys.hash, storage: `telegram-${accountId}`, logLevel: 1 });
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
    return me;
  } catch (err) {
    if (['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'SESSION_PASSWORD_NEEDED'].includes(rpcText(err))) return null;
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
  deps: LiveDeps,
  { onProgress, signal, action }: { onProgress?: (p: LinkProgress) => void; signal?: AbortSignal; action?: { current: string } } = {},
): Promise<{ vault: Vault; saved: number }> {
  const { chat, peer } = live;
  if (!canBringIn(chat)) throw new Error('CHAT_KIND_LATER');
  const had = deps.vaults().find((v) => v.chat?.telegram?.chat === chat.id && !v.withheld);
  const vault = await chatSpace(deps.repo, deps.accountId, had, chat, `user${me.id}`);
  // A new space, or one newly in the Telegram folder, to the other devices.
  deps.sync();
  const linked = await linkedChats(deps.repo);
  const after = linked[chat.id]?.last ?? 0;
  await setLinked(deps.repo, (l) => (l[chat.id] = { peer, name: chat.name, vault: vault.id, last: after }));

  const messages: Message[] = [];
  for await (const m of client.iterHistory(peer, { minId: after })) {
    if (signal?.aborted) break;
    messages.push(m);
    if (messages.length % 100 === 0) onProgress?.({ stage: 'fetching', done: messages.length, total: 0 });
  }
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
  deps: LiveDeps,
  {
    onProgress,
    signal,
    action,
    auto,
    later,
  }: { onProgress?: (p: LinkProgress) => void; signal?: AbortSignal; action: { current: string }; auto?: boolean; later?: { peer: number } },
): Promise<number> {
  const { read, files, batchOf } = readLive(client, chat, messages, me, deps.account);
  const saving: Saving = { repo: deps.repo, photos: deps.photos, vaultId: vault.id, chatId: chat.id, files, known: new Map(read.map((m) => [m.id, m])), action, auto, later: !!later, missingNote: 'over 100 MB, in Telegram' };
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

/** Stops keeping a chat up to date. Its space stays, with everything that came in. */
export async function unlinkChat(repo: CardRepository, chatId: string): Promise<void> {
  await setLinked(repo, (l) => delete l[chatId]);
}

/** How many photos and files to ask Telegram for at once. */
const FILES_AT_ONCE = 20;

/**
 * Brings in the photos and files left to come after the words, newest first, a few at a time, until there are none,
 * then waits for more. Stops with `signal`; what's left goes on next time.
 */
async function fillFiles(client: TelegramClient, me: User, deps: LiveDeps, signal: AbortSignal, onError?: (err: unknown) => void): Promise<void> {
  let sinceUpload = 0;
  while (!signal.aborted) {
    const coming = await comingFiles(deps.repo);
    // The chat with the newest still to come first, so what's most likely looked at comes first.
    const next = Object.entries(coming).sort(([, a], [, b]) => (b.ids[0] ?? 0) - (a.ids[0] ?? 0))[0];
    if (!next) {
      await new Promise<void>((wake) => {
        const done = () => (wakers.delete(done), clearTimeout(timer), wake());
        const timer = setTimeout(done, 60_000);
        wakers.add(done);
        signal.addEventListener('abort', done);
      });
      continue;
    }
    const [chatId, { peer, name, vault: vaultId, ids }] = next;
    const batch = ids.slice(0, FILES_AT_ONCE);
    const vault = deps.vaults().find((v) => v.id === vaultId && !v.withheld);
    try {
      if (vault) {
        const messages = (await client.getMessages(peer, batch)).filter((m): m is Message => !!m);
        const chat: TelegramChat = { id: chatId, name, type: 'personal_chat', messages: [], folder: '' };
        const { read, files, batchOf } = readLive(client, chat, messages, me, deps.account);
        const saving: Saving = { repo: deps.repo, photos: deps.photos, vaultId: vault.id, chatId, files, known: new Map(), action: { current: '' }, auto: true };
        for (const m of read) {
          if (signal.aborted) return;
          // One that can't be had (gone from Telegram since) keeps saying it's in Telegram.
          const filled = await fillFile(saving, m, batchOf).catch(() => false);
          if (filled && ++sinceUpload % 10 === 0) await deps.photos.upload();
        }
      }
    } catch (err) {
      onError?.(err);
      // Offline, or Telegram asks to wait: try again in a while rather than drop them.
      await new Promise((wait) => setTimeout(wait, 30_000));
      continue;
    }
    if (signal.aborted) return;
    await setComing(deps.repo, (c) => c[chatId] && (c[chatId].ids = c[chatId].ids.filter((id) => !batch.includes(id))));
    void deps.photos.upload();
    deps.sync();
  }
}

/**
 * Keeps the linked chats up to date while the app is open: first what came while it was closed, then each new
 * message, edit, reaction and deletion as Telegram sends it. Returns what stops it.
 */
export function follow(client: TelegramClient, me: User, deps: LiveDeps, onError?: (err: unknown) => void): () => void {
  let stopped = false;
  // One at a time, in the order Telegram sent them, so a reply never comes in before what it answers.
  let queue = Promise.resolve();
  const later = (work: () => Promise<void>) => {
    queue = queue.then(() => (stopped ? undefined : work())).catch((err) => onError?.(err));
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
      const found = await linkedFor(m.chat.id);
      if (found) await saveLive(client, me, chatOf(found.id, found.link), found.vault, [m], deps, { action: { current: '' }, auto: true });
    });

  const onEdit = (m: Message) =>
    later(async () => {
      const found = await linkedFor(m.chat.id);
      if (!found) return;
      const { read } = readLive(client, chatOf(found.id, found.link), [m], me, deps.account);
      const edited = read[0];
      if (!edited) return;
      const id = await telegramCardId(found.vault.id, found.id, m.id);
      deps.repo.action({ auto: true });
      // Its words, reactions and when it was edited change; its photo or file stays the one brought in.
      await deps.repo.rewrite(id, (card) => {
        if (card.type !== 'note') return null;
        const kept = card.media && card.content.content?.[0] ? [card.content.content[0]] : [];
        return { content: { type: 'doc', content: [...kept, ...edited.content] }, editedAt: edited.editedAt ?? null, reactions: edited.reactions ?? {} };
      });
    });

  const onDelete = (u: DeleteMessageUpdate) =>
    later(async () => {
      const linked = await linkedChats(deps.repo);
      // A group's or channel's deletion says which it is; a chat's or a small group's doesn't, but its IDs are this
      // account's own, so whichever linked chat has it.
      const chats = Object.entries(linked).filter(([, l]) => (u.channelId ? l.peer === -1_000_000_000_000 - u.channelId : l.peer > -1_000_000_000_000));
      for (const [id, link] of chats)
        for (const messageId of u.messageIds) {
          const card = await telegramCardId(link.vault, id, messageId);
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

  client.onNewMessage.add(onNew);
  client.onEditMessage.add(onEdit);
  client.onDeleteMessage.add(onDelete);
  client.onRawUpdate.add(onRaw as never);

  // What came while the app was closed, then live.
  later(async () => {
    const linked = await linkedChats(deps.repo);
    for (const [id, link] of Object.entries(linked)) {
      if (stopped) return;
      const vault = deps.vaults().find((v) => v.id === link.vault && !v.withheld);
      if (!vault) continue;
      const messages: Message[] = [];
      for await (const m of client.iterHistory(link.peer, { minId: link.last })) messages.push(m);
      await saveLive(client, me, chatOf(id, link), vault, messages, deps, { action: { current: '' }, auto: true, later: { peer: link.peer } });
    }
  });
  void client.startUpdatesLoop().catch(onError);
  const filling = new AbortController();
  void fillFiles(client, me, deps, filling.signal, onError);

  return () => {
    stopped = true;
    filling.abort();
    client.onNewMessage.remove(onNew);
    client.onEditMessage.remove(onEdit);
    client.onDeleteMessage.remove(onDelete);
    client.onRawUpdate.remove(onRaw as never);
    void client.stopUpdatesLoop().catch(() => undefined);
  };
}
