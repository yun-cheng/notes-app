import { Long, type InputMediaLike, type Message, type TelegramClient } from '@mtcute/web';
import { telegramCardId } from '../domain/telegramImport';
import type { Card, NoteCard, TodoCard } from '../domain/types';
import { isSealed, type CardRepository } from '../storage/repository';
import { DELETE_GRACE, DELETING_KEY, onTelegramDeleteAsked } from './deleting';
import {
  buildInputMedia,
  extractOutgoingMedia,
  isAlbumMedia,
  MAX_ALBUM_ITEMS,
  MAX_TELEGRAM_CAPTION,
  supportsCaption,
  type MediaReader,
  type OutgoingMedia,
} from './mediaOut';
import { heldAsTooMany, heldForAge, heldForNumber, whyNotSent } from './sendRule';
import { myReactions, randomIdHex, telegramText, textKey, type TelegramText } from './toTelegram';

/**
 * Writing back to Telegram (since 2026-12-10; media & albums since 2026-12-11): what the person does in a linked
 * chat's space goes to Telegram, as Telegram's own apps send it. An entry they write there is sent (its words,
 * formatting, photos, videos, voice messages, files, stickers, locations, and multi-photo albums, as a reply if it's
 * one); an edit to one of theirs edits it (or its caption); their reactions are Telegram's reactions; "Delete for
 * everyone" deletes it.
 *
 * It's done by looking, not by being told: after each change to the cards, and on opening, every linked chat's
 * space is gone through for what Telegram doesn't have yet. So an entry written on another device, or offline, or
 * while the app was closed, goes too, once this device is open. What Telegram has of each entry, as far as this
 * device knows, is kept (`telegram:known`): what it would send now that differs from that is what's new.
 *
 * Moving an entry to the Trash keeps it in the app only: the Trash can be undone, Telegram's deletion can't.
 */

export interface WriteDeps {
  repo: CardRepository;
  photos?: MediaReader;
  accountId: string;
  /** Every card, by ID, as the app has them now, deleted ones too. */
  cards: () => ReadonlyMap<string, Card>;
  /** Hears each change to the cards. */
  onCards: (listener: () => void) => () => void;
  /** Says something to the person, in a toast. */
  tell: (text: string) => void;
  /** Optional sync nudge so other devices learn `card.telegram` right after sending. */
  sync?: () => void;
  /** Whether this device currently holds the primary media-upload lease (guards multi-device duplicate albums). */
  canWrite?: () => boolean;
  /** Returns true while an encrypted space is sealed (locked) so write-back never corrupts known/deleting state. */
  isVaultSealed?: (vaultId: string) => boolean;
  /** Returns true when a space has disappearing auto-delete enabled (never mirror ephemeral spaces to Telegram). */
  isAutoDeleteVault?: (vaultId: string) => boolean;
  /** Whether the owner still lets the apps write to Telegram (the `telegram_sync` switch in /admin). */
  allowed?: () => Promise<boolean>;
  /** Called on fatal runtime RPC errors (e.g. AUTH_KEY_UNREGISTERED / SESSION_REVOKED) so live sync can sign off cleanly. */
  onError?: (err: unknown) => void;
}

/** A linked chat, as writing back needs it. */
export interface WriteLink {
  peer: number;
  vault: string;
  /** Entries made before this weren't written for Telegram, and aren't sent. */
  since: number;
}

/** What Telegram has of an entry, as far as this device knows: its words' key, this account's reactions, and any extra sent IDs. */
type Known = Record<
  string,
  {
    t: string;
    r: string;
    extraIds?: { vault: string; chat: string; ids: number[] };
    /** Explicit message ID of a companion/overflow text message (so edits target it instead of guessing). */
    textMsgId?: number;
    /** True when media already sent, while its companion/overflow text still needs to be sent (retried without duplicating media). */
    pendingText?: true;
  }
>;

export const KNOWN_KEY = 'telegram:known';
/** Entries that won't be sent, with why: Telegram refused it, or held back from before media sending. Said once. */
export const UNSENT_KEY = 'telegram:unsent';

/** How long an entry is left unchanged before it's sent, or its edit is: typing in it isn't sent a key at a time. */
const SETTLE_NEW = 1500;
const SETTLE_EDIT = 3000;
const RETRY_MS = 30_000;

type Entry = NoteCard | TodoCard;
const isEntry = (c: Card): c is Entry => c.type === 'note' || c.type === 'todo';

const rpcText = (err: unknown): string => (err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '');

const AUTH_REVOKED_CODES = new Set([
  'AUTH_KEY_UNREGISTERED',
  'SESSION_REVOKED',
  'AUTH_KEY_DUPLICATED',
  'USER_DEACTIVATED',
  'USER_DEACTIVATED_BAN',
]);

/** Whether Telegram permanently revoked/invalidated this device's auth session. */
export function isAuthRevoked(err: unknown): boolean {
  return AUTH_REVOKED_CODES.has(rpcText(err));
}

/** Extracts Telegram's requested wait duration in ms from `@mtcute` `FLOOD_WAIT_%d` / `SLOWMODE_WAIT_%d` / `FLOOD_PREMIUM_WAIT_%d` errors. */
export function floodWaitMs(err: unknown): number | null {
  const code = rpcText(err);
  if (!code.startsWith('FLOOD_WAIT') && !code.startsWith('SLOWMODE_WAIT') && !code.startsWith('FLOOD_PREMIUM_WAIT')) return null;
  if (err && typeof err === 'object' && 'seconds' in err) {
    const secs = Number((err as { seconds: unknown }).seconds);
    if (Number.isFinite(secs) && secs > 0) return Math.min((secs + 1) * 1000, 15 * 60_000);
  }
  const m = /_(\d+)$/.exec(code);
  if (m) {
    const secs = Number(m[1]);
    if (Number.isFinite(secs) && secs > 0) return Math.min((secs + 1) * 1000, 15 * 60_000);
  }
  return RETRY_MS;
}

/** Telegram's refusals, in plain words. */
function refusal(err: unknown): string {
  const code = rpcText(err);
  if (code === 'CHAT_WRITE_FORBIDDEN' || code === 'CHAT_SEND_PLAIN_FORBIDDEN' || code === 'CHAT_RESTRICTED') return 'Telegram doesn’t let you write in this chat.';
  if (
    code === 'CHAT_SEND_MEDIA_FORBIDDEN' ||
    code === 'CHAT_SEND_PHOTOS_FORBIDDEN' ||
    code === 'CHAT_SEND_VIDEOS_FORBIDDEN' ||
    code === 'CHAT_SEND_DOCS_FORBIDDEN' ||
    code === 'CHAT_SEND_VOICES_FORBIDDEN' ||
    code === 'CHAT_SEND_STICKERS_FORBIDDEN' ||
    code === 'CHAT_SEND_GIFS_FORBIDDEN'
  ) {
    return 'Telegram doesn’t let you send that kind of media in this chat.';
  }
  if (code === 'USER_IS_BLOCKED' || code === 'YOU_BLOCKED_USER') return 'Telegram can’t send it: one of you has blocked the other.';
  if (code === 'MESSAGE_TOO_LONG') return 'It’s longer than Telegram takes (4,096 characters).';
  if (code === 'MEDIA_CAPTION_TOO_LONG') return 'Caption is longer than Telegram takes (1,024 characters).';
  if (code === 'MESSAGE_EDIT_TIME_EXPIRED') return 'Telegram no longer lets this message be edited.';
  if (code === 'MESSAGE_AUTHOR_REQUIRED') return 'Only who wrote it can change it in Telegram.';
  if (code === 'MESSAGE_DELETE_FORBIDDEN') return 'Telegram doesn’t let this message be deleted for everyone.';
  if (code === 'REACTION_INVALID' || code === 'REACTIONS_TOO_MANY') return 'Telegram doesn’t take that reaction here.';
  if (code === 'FILE_PARTS_INVALID' || code === 'PHOTO_INVALID_DIMENSIONS' || code === 'MEDIA_INVALID') return 'Telegram couldn’t take that file.';
  if (code.startsWith('FLOOD_WAIT') || code.startsWith('SLOWMODE_WAIT') || code.startsWith('FLOOD_PREMIUM_WAIT')) return 'Telegram asks to slow down: it goes in a moment.';
  return code ? `Telegram said: ${code}` : 'Couldn’t reach Telegram: it goes when it can.';
}

/** Whether Telegram might take it on another try: offline, server 5xx, or asked to wait. */
const tryAgain = (err: unknown): boolean => {
  const code = rpcText(err);
  const status = err && typeof err === 'object' && 'code' in err ? Number((err as { code: unknown }).code) : 0;
  return (
    !code ||
    code.startsWith('FLOOD_WAIT') ||
    code.startsWith('SLOWMODE_WAIT') ||
    code.startsWith('FLOOD_PREMIUM_WAIT') ||
    code === 'RANDOM_ID_DUPLICATE' ||
    (Number.isFinite(status) && status >= 500)
  );
};

const isEphemeral = (card: Entry): boolean =>
  !!card.viewOnce || (typeof card.expiresAt === 'number' && card.expiresAt > 0);

const randomIdFor = (seed: string) => Long.fromString(randomIdHex(seed), false, 16);

export interface WriteBack {
  stop(): void;
  /** Goes through the linked chats again soon, as after a change. */
  nudge(): void;
  /** The entry a message sent from here is, if it is one. */
  sentCard(vaultId: string, chatId: string, messageId: number): string | undefined;
  /**
   * Matches an outgoing Telegram echo against a recently written local entry whose `telegram.id` hasn't synced yet
   * (e.g. written on another device), stamping `telegram` on that entry so a duplicate card isn't created.
   */
  claimUnsentCard(vaultId: string, chatId: string, msg: { id: number; at: number; authorId: string; text: string; hasMedia?: boolean }): Promise<string | undefined>;
  /** Waits for what's being sent now, so a message coming back from Telegram isn't taken for a new one. */
  settled(): Promise<void>;
  /** Takes an entry as Telegram has it now, after it was brought in or changed from Telegram. */
  heard(card: Card | undefined): Promise<void>;
  /** Batch version of `heard` for bulk import/catch-up (single serialized `KNOWN_KEY` write). */
  heardMany(cards: readonly Card[]): Promise<void>;
}

export function startWriteBack(
  client: TelegramClient,
  deps: WriteDeps,
  links: () => Promise<Record<string, WriteLink>>,
  /** Takes a message as Telegram has it now into its entry, as an edit from Telegram is (`follow`). */
  apply: (chatId: string, m: Message) => Promise<void>,
): WriteBack {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Messages sent this session (plus persisted secondary message IDs), before their entries show it: `vault:chat:message` to the entry. */
  const justSent = new Map<string, string>();
  /** Entries that failed in a way that may pass, with when to try again. */
  const retryAt = new Map<string, number>();
  /** Pass-wide Telegram flood-wait deadline so one FLOOD_WAIT pauses all further RPCs cleanly. */
  let floodUntil = 0;

  // Which entry each message sent from here is: kept on the entry (`telegram`), found once for each set of cards.
  let sentIndex: { of: ReadonlyMap<string, Card>; map: Map<string, string> } | null = null;
  const sentCard = (vaultId: string, chatId: string, messageId: number): string | undefined => {
    const key = `${vaultId}:${chatId}:${messageId}`;
    const now = justSent.get(key);
    if (now) return now;
    const cards = deps.cards();
    if (sentIndex?.of !== cards) {
      const map = new Map<string, string>();
      for (const c of cards.values()) if (c.telegram) map.set(`${c.vaultId}:${c.telegram.chat}:${c.telegram.id}`, c.id);
      sentIndex = { of: cards, map };
    }
    return sentIndex.map.get(key);
  };

  const readMeta = async <T extends object>(key: string): Promise<T> => {
    const kept = await deps.repo.getMeta(key);
    return (kept && typeof kept === 'object' ? { ...kept } : {}) as T;
  };

  /** Serializes every `KNOWN_KEY` read-modify-write across `pass()` and `heard()`/`heardMany()` so concurrent writes never clobber `extraIds`. */
  let knownChain: Promise<void> = Promise.resolve();
  const updateKnown = (mutate: (known: Known) => void): Promise<void> => {
    const next = knownChain.then(async () => {
      const latest = await readMeta<Known>(KNOWN_KEY);
      mutate(latest);
      await deps.repo.setMeta(KNOWN_KEY, latest);
    });
    knownChain = next.catch(() => undefined);
    return next;
  };

  // Hydrate persisted secondary message IDs (overflow captions / multi-attachment cards) so reloads don't duplicate them.
  const hydrated = readMeta<Known>(KNOWN_KEY)
    .then((known) => {
      for (const [cardId, entry] of Object.entries(known)) {
        if (!entry?.extraIds?.ids?.length) continue;
        for (const mid of entry.extraIds.ids) justSent.set(`${entry.extraIds.vault}:${entry.extraIds.chat}:${mid}`, cardId);
      }
    })
    .catch(() => undefined);

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => nudge(), Math.max(ms, 50));
  };

  const nudge = () => {
    if (stopped) return;
    again = true;
    running = running.then(async () => {
      await hydrated;
      while (again && !stopped) {
        again = false;
        await pass().catch((err) => console.warn('Telegram: writing back', err));
      }
    });
  };

  /** One look through every linked chat for what Telegram doesn't have yet. */
  async function pass(): Promise<void> {
    const nowStart = Date.now();
    if (floodUntil > nowStart) {
      schedule(floodUntil - nowStart);
      return;
    }
    const linked = await links();
    const byVault = new Map(Object.entries(linked).map(([chatId, l]) => [l.vault, { chatId, ...l }]));
    if (!byVault.size) return;
    // Switched off, nothing is lost: the next look, at most half a minute away, finds it all again.
    if (deps.allowed && !(await deps.allowed())) return;
    const known = await readMeta<Known>(KNOWN_KEY);
    // Only what this pass learnt is written back, over what's kept by then (`heard` may have written meanwhile).
    const learnt: Known = {};
    const learn = (id: string, k: Known[string]) => {
      known[id] = k;
      learnt[id] = k;
    };
    const deleting = await readMeta<Record<string, number>>(DELETING_KEY);
    const unsent = await readMeta<Record<string, string>>(UNSENT_KEY);
    const clearedDeleting = new Map<string, number>();
    const addedUnsent: Record<string, string> = {};
    const clearDeleting = (id: string) => {
      if (deleting[id] !== undefined) clearedDeleting.set(id, deleting[id]);
      delete deleting[id];
    };
    const markUnsent = (id: string, reason: string) => {
      unsent[id] = reason;
      addedUnsent[id] = reason;
    };
    let soonest = Infinity;
    let passAborted = false;
    const cards = deps.cards();
    const now = Date.now();
    const vaultSealed = (vaultId: string) => !!deps.isVaultSealed?.(vaultId);

    const flushMeta = async () => {
      if (Object.keys(learnt).length) {
        await updateKnown((latest) => {
          Object.assign(latest, learnt);
        });
      }
      if (clearedDeleting.size) {
        const latest = await readMeta<Record<string, number>>(DELETING_KEY);
        for (const [id, at] of clearedDeleting) if (latest[id] === at) delete latest[id];
        await deps.repo.setMeta(DELETING_KEY, latest);
      }
      if (Object.keys(addedUnsent).length) await deps.repo.setMeta(UNSENT_KEY, { ...(await readMeta<Record<string, string>>(UNSENT_KEY)), ...addedUnsent });
    };

    const handleFatalOrFlood = (err: unknown): boolean => {
      if (isAuthRevoked(err)) {
        passAborted = true;
        stopped = true;
        deps.onError?.(err);
        return true;
      }
      const waitMs = floodWaitMs(err);
      if (waitMs !== null) {
        floodUntil = Math.max(floodUntil, Date.now() + waitMs);
        soonest = Math.min(soonest, waitMs);
        passAborted = true;
        return true;
      }
      return false;
    };

    // Which entries go to Telegram as new messages, decided before anything is sent.
    const maySend = new Set<string>();
    let heldOld = 0;
    let heldMany = 0;
    const waiting = new Map<string, Card[]>();
    for (const card of cards.values()) {
      const link = byVault.get(card.vaultId);
      if (!link || vaultSealed(card.vaultId) || isSealed(card) || unsent[card.id]) continue;
      const why = whyNotSent(card, { me: deps.accountId, since: link.since, now, autoDelete: !!deps.isAutoDeleteVault?.(card.vaultId) });
      if (why && why !== 'copy' && why !== 'old') continue;
      // A blank entry has nothing to send yet, or to say wasn't sent.
      if (!isEntry(card) || (!telegramText(card).text && !extractOutgoingMedia(card).length && !card.location)) continue;
      if (why) {
        // Kept, so renaming a copy later doesn't make it new, and an old one is told of once.
        markUnsent(card.id, why);
        if (why === 'old') heldOld++;
        continue;
      }
      maySend.add(card.id);
      const chat = waiting.get(card.vaultId);
      if (chat) chat.push(card);
      else waiting.set(card.vaultId, [card]);
    }
    for (const chat of waiting.values()) {
      for (const card of heldAsTooMany(chat, now)) {
        markUnsent(card.id, 'too-many');
        maySend.delete(card.id);
        heldMany++;
      }
    }

    const replyIdFor = (card: Entry, chatId: string): number | undefined => {
      const target = card.replyTo ? cards.get(card.replyTo.id) : undefined;
      return target?.telegram?.chat === chatId ? target.telegram.id : undefined;
    };

    const recordSent = async (
      card: Entry,
      chatId: string,
      primaryMsgId: number,
      allMsgIds: number[],
      words: TelegramText,
      opts?: { textMsgId?: number; pendingText?: true },
    ) => {
      for (const mid of allMsgIds) justSent.set(`${card.vaultId}:${chatId}:${mid}`, card.id);
      const extras = allMsgIds.filter((mid) => mid !== primaryMsgId);
      await deps.repo.rewrite(card.id, (c) => (c.telegram ? null : { telegram: { chat: chatId, id: primaryMsgId } }));
      learn(card.id, {
        t: opts?.pendingText ? '' : textKey(words),
        r: '',
        ...(extras.length ? { extraIds: { vault: card.vaultId, chat: chatId, ids: extras } } : {}),
        ...(opts?.textMsgId !== undefined ? { textMsgId: opts.textMsgId } : {}),
        ...(opts?.pendingText ? { pendingText: true } : {}),
      });
      // If another connected device raced an echo card (`telegramCardId`) for this message, remove the duplicate.
      const dupId = await telegramCardId(card.vaultId, chatId, primaryMsgId);
      if (dupId !== card.id && deps.repo.isKept && (await deps.repo.isKept(dupId))) {
        deps.repo.action({ auto: true });
        await deps.repo.setDeleted(dupId, true);
      }
      deps.sync?.();
      if (myReactions(card.reactions, deps.accountId).length) soonest = Math.min(soonest, 0);
    };

    const sendCompanionText = async (card: Entry, chatId: string, peer: number, primaryMsgId: number, words: TelegramText): Promise<void> => {
      try {
        const extra = await client.sendText(peer, words, {
          replyTo: primaryMsgId,
          randomId: randomIdFor(`${card.id}:text`),
        });
        justSent.set(`${card.vaultId}:${chatId}:${extra.id}`, card.id);
        const cur = known[card.id];
        const prevExtra = cur?.extraIds?.chat === chatId ? cur.extraIds.ids : [];
        const mergedExtras = [...new Set([...prevExtra, extra.id])].filter((id) => id !== primaryMsgId);
        learn(card.id, {
          t: textKey(words),
          r: cur?.r ?? '',
          textMsgId: extra.id,
          ...(mergedExtras.length ? { extraIds: { vault: card.vaultId, chat: chatId, ids: mergedExtras } } : {}),
        });
      } catch (overflowErr) {
        if (handleFatalOrFlood(overflowErr)) return;
        if (tryAgain(overflowErr)) {
          retryAt.set(card.id, now + RETRY_MS);
          soonest = Math.min(soonest, RETRY_MS);
        } else {
          const cur = known[card.id];
          learn(card.id, {
            t: textKey(words),
            r: cur?.r ?? '',
            ...(cur?.extraIds ? { extraIds: cur.extraIds } : {}),
            ...(cur?.textMsgId !== undefined ? { textMsgId: cur.textMsgId } : {}),
          });
          deps.tell(`Not sent to Telegram. ${refusal(overflowErr)}`);
        }
      }
    };

    // Group pure visual album batches (`card.batch` with >= 2 unsent entries) so they go out as one Telegram media group.
    type BatchEntry = { card: NoteCard; link: { chatId: string } & WriteLink; item: OutgoingMedia; words: TelegramText };
    const pendingBatches = new Map<string, BatchEntry[]>();
    for (const card of cards.values()) {
      const link = byVault.get(card.vaultId);
      if (!link || !maySend.has(card.id) || card.type !== 'note' || !card.batch) continue;
      const items = extractOutgoingMedia(card);
      if (items.length !== 1 || !isAlbumMedia(items[0])) continue;
      const key = `${card.vaultId}:${card.batch}`;
      const list = pendingBatches.get(key) ?? [];
      list.push({ card, link, item: items[0], words: telegramText(card) });
      pendingBatches.set(key, list);
    }

    const handledInBatch = new Set<string>();
    for (const group of pendingBatches.values()) {
      if (stopped || passAborted) break;
      if (group.length < 2) continue;
      for (const g of group) handledInBatch.add(g.card.id);
      if (deps.canWrite && !deps.canWrite()) {
        soonest = Math.min(soonest, 5_000);
        continue;
      }
      if (!deps.photos) {
        for (const g of group) markUnsent(g.card.id, 'no_media_reader');
        continue;
      }
      const blockedWait = Math.max(...group.map((g) => retryAt.get(g.card.id) ?? 0));
      if (blockedWait > now) {
        soonest = Math.min(soonest, blockedWait - now);
        continue;
      }
      const newestUpdate = Math.max(...group.map((g) => g.card.updatedAt));
      const left = newestUpdate + SETTLE_NEW - now;
      if (left > 0) {
        soonest = Math.min(soonest, left);
        continue;
      }
      group.sort((a, b) => a.card.createdAt - b.card.createdAt || a.card.id.localeCompare(b.card.id));

      // Build all InputMedia items before sending so a missing blob retries cleanly without splitting the album.
      const built: (InputMediaLike | null)[] = [];
      for (const g of group) {
        const cap = g.words.text && g.words.text.length <= MAX_TELEGRAM_CAPTION ? g.words : undefined;
        built.push(await buildInputMedia(g.item, deps.photos, cap));
      }
      if (built.some((m) => !m)) {
        for (const g of group) retryAt.set(g.card.id, now + RETRY_MS);
        soonest = Math.min(soonest, RETRY_MS);
        continue;
      }

      const link = group[0].link;
      const replyTo = replyIdFor(group[0].card, link.chatId);
      const sentCardIds = new Set<string>();
      try {
        for (let offset = 0; offset < group.length; offset += MAX_ALBUM_ITEMS) {
          if (stopped || passAborted) break;
          const slice = group.slice(offset, offset + MAX_ALBUM_ITEMS);
          const medias = built.slice(offset, offset + MAX_ALBUM_ITEMS) as InputMediaLike[];
          const sent = await client.sendMediaGroup(link.peer, medias, offset === 0 && replyTo ? { replyTo } : undefined);
          // Stamp all sent media messages immediately so a later overflow-text or next-chunk error never resends them.
          const sentPairs: { entry: BatchEntry; msgId: number; needsOverflow: boolean }[] = [];
          for (let i = 0; i < slice.length; i++) {
            const msg = sent[i];
            if (!msg) continue;
            sentCardIds.add(slice[i].card.id);
            const needsOverflow = slice[i].words.text.length > MAX_TELEGRAM_CAPTION;
            sentPairs.push({ entry: slice[i], msgId: msg.id, needsOverflow });
            await recordSent(slice[i].card, link.chatId, msg.id, [msg.id], slice[i].words, needsOverflow ? { pendingText: true } : undefined);
          }
          for (const { entry, msgId, needsOverflow } of sentPairs) {
            if (stopped || passAborted) break;
            if (needsOverflow) await sendCompanionText(entry.card, link.chatId, link.peer, msgId, entry.words);
          }
          if (stopped || passAborted) break;
        }
      } catch (err) {
        if (handleFatalOrFlood(err)) break;
        const remaining = group.filter((g) => !sentCardIds.has(g.card.id));
        if (tryAgain(err)) {
          for (const g of remaining) retryAt.set(g.card.id, now + RETRY_MS);
          if (remaining.length) soonest = Math.min(soonest, RETRY_MS);
        } else if (remaining.length) {
          for (const g of remaining) markUnsent(g.card.id, rpcText(err) || 'refused');
          deps.tell(`Not sent to Telegram. ${refusal(err)}`);
        }
      }
    }

    // Batch ready-to-delete Telegram messages per chat so multi-select Trash sends one RPC per chat.
    const readyDeletes = new Map<string, { link: WriteLink & { chatId: string }; items: { cardId: string; msgId: number; allMsgIds: number[] }[] }>();
    if (!stopped && !passAborted) {
      for (const card of cards.values()) {
        if (stopped) break;
        const link = byVault.get(card.vaultId);
        if (!link || !isEntry(card) || card.service || card.template || (card.type === 'note' && card.call)) continue;
        if (deleting[card.id] === undefined) continue;
        // Never drop queued deletes while an encrypted space is sealed: `card.telegram` is unavailable on sealed shells.
        if (vaultSealed(card.vaultId) || isSealed(card)) continue;
        const wait = retryAt.get(card.id);
        if (wait && wait > now) {
          soonest = Math.min(soonest, wait - now);
          continue;
        }
        if (!card.deleted || !card.telegram) {
          clearDeleting(card.id);
          continue;
        }
        const left = deleting[card.id] + DELETE_GRACE - now;
        if (left > 0) {
          soonest = Math.min(soonest, left);
          continue;
        }
        const extra = known[card.id]?.extraIds;
        const allMsgIds = [
          card.telegram.id,
          ...(extra && extra.chat === link.chatId ? extra.ids.filter((id) => id !== card.telegram!.id) : []),
        ];
        const bucket = readyDeletes.get(link.chatId) ?? { link, items: [] };
        bucket.items.push({ cardId: card.id, msgId: card.telegram.id, allMsgIds });
        readyDeletes.set(link.chatId, bucket);
      }
    }
    const filterStillDeleting = async (items: { cardId: string; msgId: number; allMsgIds: number[] }[]) => {
      const freshDeleting = await readMeta<Record<string, number>>(DELETING_KEY);
      const freshCards = deps.cards();
      const out: { cardId: string; msgId: number; allMsgIds: number[] }[] = [];
      for (const item of items) {
        if (freshDeleting[item.cardId] === undefined) continue;
        // Read authoritative card state from Dexie/repo when available so React state lag can't cancel a valid delete.
        const fresh =
          (typeof deps.repo.getCard === 'function' ? await deps.repo.getCard(item.cardId).catch(() => undefined) : undefined) ??
          freshCards.get(item.cardId);
        if (!fresh || isSealed(fresh) || vaultSealed(fresh.vaultId)) continue;
        if (fresh.deleted && fresh.telegram?.id === item.msgId) out.push(item);
      }
      return out;
    };
    for (const { link, items } of readyDeletes.values()) {
      if (stopped || passAborted) break;
      // Re-verify right before the irreversible Telegram RPC in case Undo / Keep-in-Telegram raced with the pass.
      const activeItems = await filterStillDeleting(items);
      if (!activeItems.length) continue;
      const ids = [...new Set(activeItems.flatMap((x) => x.allMsgIds))];
      try {
        await client.deleteMessagesById(link.peer, ids, { revoke: true });
        for (const item of activeItems) clearDeleting(item.cardId);
      } catch (err) {
        if (handleFatalOrFlood(err)) break;
        if (tryAgain(err)) {
          for (const item of activeItems) retryAt.set(item.cardId, now + RETRY_MS);
          soonest = Math.min(soonest, RETRY_MS);
        } else if (activeItems.length > 1) {
          // If one message in a batch was refused, fall back per message so the rest still delete.
          let toldOnce = false;
          for (const item of activeItems) {
            if (stopped || passAborted) break;
            const still = await filterStillDeleting([item]);
            if (!still.length) continue;
            try {
              await client.deleteMessagesById(link.peer, item.allMsgIds, { revoke: true });
              clearDeleting(item.cardId);
            } catch (singleErr) {
              if (handleFatalOrFlood(singleErr)) break;
              if (tryAgain(singleErr)) {
                retryAt.set(item.cardId, now + RETRY_MS);
                soonest = Math.min(soonest, RETRY_MS);
              } else {
                clearDeleting(item.cardId);
                if (!toldOnce) {
                  toldOnce = true;
                  deps.tell(refusal(singleErr));
                }
              }
            }
          }
        } else {
          clearDeleting(activeItems[0].cardId);
          deps.tell(refusal(err));
        }
      }
    }

    for (const card of cards.values()) {
      if (stopped || passAborted) break;
      if (handledInBatch.has(card.id)) continue;
      const link = byVault.get(card.vaultId);
      if (!link || vaultSealed(card.vaultId) || isSealed(card)) continue;
      if (!isEntry(card) || card.service || card.template || (card.type === 'note' && card.call)) continue;
      const mine = card.author?.id === deps.accountId;
      const wait = retryAt.get(card.id);
      if (wait && wait > now) {
        soonest = Math.min(soonest, wait - now);
        continue;
      }
      if (deleting[card.id] !== undefined) continue;
      if (card.deleted) continue;

      const media = extractOutgoingMedia(card);

      // New: written here (or on another device) since the chat was linked, and not sent yet.
      if (!card.telegram) {
        if (!maySend.has(card.id)) continue;
        const words = telegramText(card);
        const geoOnly = !words.text && !media.length && !!card.location;
        if (!words.text && !media.length && !geoOnly) continue;

        // Stickers sent from the picker go immediately; typed messages/captions settle briefly so typing finishes.
        const isPureSticker = media.length === 1 && media[0].kind === 'sticker' && !words.text;
        const left = isPureSticker ? 0 : card.updatedAt + SETTLE_NEW - now;
        if (left > 0) {
          soonest = Math.min(soonest, left);
          continue;
        }

        const replyTo = replyIdFor(card, link.chatId);

        try {
          if (geoOnly && card.location) {
            const sent = await client.sendMedia(
              link.peer,
              { type: 'geo', latitude: card.location.lat, longitude: card.location.lng },
              { ...(replyTo ? { replyTo } : {}), randomId: randomIdFor(card.id) },
            );
            await recordSent(card, link.chatId, sent.id, [sent.id], words);
            continue;
          }

          if (!media.length) {
            const sent = await client.sendText(link.peer, words, { ...(replyTo ? { replyTo } : {}), randomId: randomIdFor(card.id) });
            await recordSent(card, link.chatId, sent.id, [sent.id], words);
            continue;
          }

          if (!deps.photos) {
            markUnsent(card.id, 'no_media_reader');
            continue;
          }

          // Single attachment.
          if (media.length === 1) {
            const canCaption = !!words.text && words.text.length <= MAX_TELEGRAM_CAPTION && supportsCaption(media[0]);
            const built = await buildInputMedia(media[0], deps.photos, canCaption ? words : undefined);
            if (!built) {
              retryAt.set(card.id, now + RETRY_MS);
              soonest = Math.min(soonest, RETRY_MS);
              continue;
            }
            const sent = await client.sendMedia(link.peer, built, { ...(replyTo ? { replyTo } : {}), randomId: randomIdFor(card.id) });
            const needsCompanion = !!words.text && !canCaption;
            // Record primary message immediately so a companion-text failure never resends the media.
            await recordSent(card, link.chatId, sent.id, [sent.id], words, needsCompanion ? { pendingText: true } : undefined);
            if (needsCompanion) {
              await sendCompanionText(card, link.chatId, link.peer, sent.id, words);
              if (stopped || passAborted) break;
            }
            continue;
          }

          // Multiple inline attachments in one card.
          const allAlbum = media.every(isAlbumMedia);
          if (allAlbum && deps.canWrite && !deps.canWrite()) {
            soonest = Math.min(soonest, 5_000);
            continue;
          }
          let captionUsed = false;
          const builtList: (InputMediaLike | null)[] = [];
          for (let i = 0; i < media.length; i++) {
            const useCap = !captionUsed && !!words.text && words.text.length <= MAX_TELEGRAM_CAPTION && supportsCaption(media[i]);
            if (useCap) captionUsed = true;
            builtList.push(await buildInputMedia(media[i], deps.photos, useCap ? words : undefined));
          }
          if (builtList.some((m) => !m)) {
            retryAt.set(card.id, now + RETRY_MS);
            soonest = Math.min(soonest, RETRY_MS);
            continue;
          }
          const ready = builtList as InputMediaLike[];
          const ids: number[] = [];
          const needsCompanion = !!words.text && !captionUsed;
          try {
            if (allAlbum) {
              for (let offset = 0; offset < ready.length; offset += MAX_ALBUM_ITEMS) {
                const sent = await client.sendMediaGroup(link.peer, ready.slice(offset, offset + MAX_ALBUM_ITEMS), offset === 0 && replyTo ? { replyTo } : undefined);
                for (const m of sent) {
                  ids.push(m.id);
                  justSent.set(`${card.vaultId}:${link.chatId}:${m.id}`, card.id);
                }
              }
            } else {
              for (let i = 0; i < ready.length; i++) {
                const sent = await client.sendMedia(link.peer, ready[i], {
                  ...(i === 0 && replyTo ? { replyTo } : {}),
                  randomId: randomIdFor(`${card.id}:${i}`),
                });
                ids.push(sent.id);
                justSent.set(`${card.vaultId}:${link.chatId}:${sent.id}`, card.id);
              }
            }
          } catch (multiErr) {
            // Persist whatever chunks already went out so the next pass never duplicates them or creates echo cards.
            if (ids.length) {
              await recordSent(card, link.chatId, ids[0], ids, words, needsCompanion ? { pendingText: true } : undefined);
              if (handleFatalOrFlood(multiErr)) break;
              continue;
            }
            throw multiErr;
          }
          if (ids.length) {
            await recordSent(card, link.chatId, ids[0], ids, words, needsCompanion ? { pendingText: true } : undefined);
            if (needsCompanion) {
              await sendCompanionText(card, link.chatId, link.peer, ids[0], words);
              if (stopped || passAborted) break;
            }
          }
        } catch (err) {
          if (handleFatalOrFlood(err)) break;
          if (tryAgain(err)) {
            retryAt.set(card.id, now + RETRY_MS);
            soonest = Math.min(soonest, RETRY_MS);
          } else {
            markUnsent(card.id, rpcText(err) || 'refused');
            deps.tell(`Not sent to Telegram. ${refusal(err)}`);
          }
        }
        continue;
      }

      // One Telegram has: its words/caption (if it's theirs) and their reactions, against what Telegram has of it.
      if (card.telegram.chat !== link.chatId) continue;
      const words = telegramText(card);
      const reacted = myReactions(card.reactions, deps.accountId);
      const is = { t: textKey(words), r: reacted.join(' ') };
      const had = known[card.id];
      if (!had) {
        // First seen: as Telegram has it.
        learn(card.id, is);
        continue;
      }
      if (had.t === is.t && had.r === is.r) continue;
      const left = card.updatedAt + SETTLE_EDIT - now;
      if (left > 0) {
        soonest = Math.min(soonest, left);
        continue;
      }
      const message = card.telegram.id;
      if (had.pendingText && mine) {
        if (words.text) {
          await sendCompanionText(card, link.chatId, link.peer, message, words);
          if (stopped || passAborted) break;
        } else {
          learn(card.id, {
            t: is.t,
            r: had.r,
            ...(had.extraIds ? { extraIds: had.extraIds } : {}),
            ...(had.textMsgId !== undefined ? { textMsgId: had.textMsgId } : {}),
          });
        }
      } else if (had.t !== is.t) {
        // Only one's own words can be changed; a text-only message can't be left empty, while a media caption can.
        if (mine && (words.text || media.length > 0)) {
          // If the card's text was sent as a separate companion/overflow message, edit that explicit message ID.
          const targetMsgId = had.textMsgId ?? message;
          try {
            await client.editMessage({ chatId: link.peer, message: targetMsgId, text: words });
          } catch (err) {
            if (handleFatalOrFlood(err)) break;
            if (tryAgain(err)) {
              retryAt.set(card.id, now + RETRY_MS);
              soonest = Math.min(soonest, RETRY_MS);
              continue;
            }
            if (rpcText(err) !== 'MESSAGE_NOT_MODIFIED') deps.tell(`Not changed in Telegram. ${refusal(err)}`);
          }
        }
        learn(card.id, { ...known[card.id], t: is.t });
      }
      if (had.r !== is.r) {
        try {
          const back = await client.sendReaction({ chatId: link.peer, message, emoji: reacted.length ? reacted : null });
          learn(card.id, { ...known[card.id], r: is.r });
          // What Telegram kept (one reaction, unless Premium) is what the entry shows.
          if (back) await apply(link.chatId, back);
        } catch (err) {
          if (handleFatalOrFlood(err)) break;
          if (tryAgain(err)) {
            retryAt.set(card.id, now + RETRY_MS);
            soonest = Math.min(soonest, RETRY_MS);
            continue;
          }
          deps.tell(refusal(err));
          learn(card.id, { ...known[card.id], r: is.r });
          // Back to what Telegram has.
          const [m] = await client.getMessages(link.peer, [message]).catch(() => [null]);
          if (m) await apply(link.chatId, m);
        }
      }
    }

    await flushMeta();
    if (heldOld) deps.tell(heldForAge(heldOld));
    if (heldMany) deps.tell(heldForNumber(heldMany));
    if (!stopped && soonest < Infinity) schedule(soonest);
  }

  const heardMany = async (incoming: readonly Card[]) => {
    const entries = incoming.filter((c): c is Entry => !!c && isEntry(c) && !isSealed(c));
    if (!entries.length) return;
    await updateKnown((latest) => {
      for (const card of entries) {
        const prev = latest[card.id];
        latest[card.id] = {
          ...(prev?.extraIds ? { extraIds: prev.extraIds } : {}),
          ...(prev?.textMsgId !== undefined ? { textMsgId: prev.textMsgId } : {}),
          t: textKey(telegramText(card)),
          r: myReactions(card.reactions, deps.accountId).join(' '),
        };
      }
    });
  };

  const heard = async (card: Card | undefined) => {
    if (!card) return;
    await heardMany([card]);
  };

  const claimUnsentCard = async (
    vaultId: string,
    chatId: string,
    msg: { id: number; at: number; authorId: string; text: string; hasMedia?: boolean },
  ): Promise<string | undefined> => {
    if (deps.isVaultSealed?.(vaultId) || msg.authorId !== deps.accountId) return undefined;
    const trimmed = msg.text.trim();
    const cards = deps.cards();
    let best: Entry | undefined;
    let bestDiff = Infinity;
    let mediaOnlyMatches = 0;
    for (const c of cards.values()) {
      if (c.vaultId !== vaultId || c.deleted || isSealed(c) || !isEntry(c) || c.service || c.template || c.telegram) continue;
      if (isEphemeral(c) || deps.isAutoDeleteVault?.(vaultId)) continue;
      if (c.author?.id !== deps.accountId) continue;
      const diff = Math.abs(c.createdAt - msg.at);
      if (diff > 5 * 60_000) continue;
      const words = telegramText(c);
      if (trimmed) {
        if (words.text.trim() !== trimmed || diff >= bestDiff) continue;
        best = c;
        bestDiff = diff;
      } else if (msg.hasMedia) {
        if (words.text.trim() !== '' || extractOutgoingMedia(c).length === 0) continue;
        mediaOnlyMatches++;
        if (diff < bestDiff) {
          best = c;
          bestDiff = diff;
        }
      }
    }
    // Only claim media-only echoes when the local candidate is unambiguous (avoid collapsing distinct photos).
    if (!trimmed && mediaOnlyMatches !== 1) return undefined;
    if (!best) return undefined;
    justSent.set(`${vaultId}:${chatId}:${msg.id}`, best.id);
    await deps.repo.rewrite(best.id, (c) => (c.telegram ? null : { telegram: { chat: chatId, id: msg.id } }));
    await heard(best);
    deps.sync?.();
    return best.id;
  };

  const unhear = deps.onCards(() => schedule(300));
  const unhearDelete = onTelegramDeleteAsked(() => schedule(300));
  // Every half minute too: a "Delete for everyone" from another tab, or a try again.
  const tick = setInterval(nudge, RETRY_MS);
  nudge();

  return {
    stop() {
      stopped = true;
      unhear();
      unhearDelete();
      clearInterval(tick);
      if (timer) clearTimeout(timer);
    },
    nudge,
    sentCard,
    claimUnsentCard,
    settled: () => hydrated.then(() => running),
    heard,
    heardMany,
  };
}

/** The entry for a message of a linked chat: one sent from here, else the one brought in from Telegram. */
export async function cardFor(w: WriteBack | null, vaultId: string, chatId: string, messageId: number): Promise<string> {
  return w?.sentCard(vaultId, chatId, messageId) ?? telegramCardId(vaultId, chatId, messageId);
}
