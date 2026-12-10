import { Long, type Message, type TelegramClient } from '@mtcute/web';
import { fileAttachments, photoIds, storedPages } from '../domain/content';
import { telegramCardId } from '../domain/telegramImport';
import type { Card, NoteCard, TodoCard } from '../domain/types';
import type { CardRepository } from '../storage/repository';
import { DELETE_GRACE, DELETING_KEY } from './deleting';
import { myReactions, randomIdHex, telegramText, textKey } from './toTelegram';

/**
 * Writing back to Telegram (since 2026-12-10): what the person does in a linked chat's space goes to Telegram, as
 * Telegram's own apps send it. An entry they write there is sent (its words and formatting, as a reply if it's one);
 * an edit to one of theirs edits it; their reactions are Telegram's reactions; "Delete for everyone" deletes it.
 *
 * It's done by looking, not by being told: after each change to the cards, and on opening, every linked chat's
 * space is gone through for what Telegram doesn't have yet. So an entry written on another device, or offline, or
 * while the app was closed, goes too, once this device is open. What Telegram has of each entry, as far as this
 * device knows, is kept (`telegram:known`): what it would send now that differs from that is what's new.
 *
 * Moving an entry to the Trash keeps it in the app only: the Trash can be undone, Telegram's deletion can't. Photos
 * and files aren't sent yet (the next stage): an entry with one stays here, and says so once.
 */

export interface WriteDeps {
  repo: CardRepository;
  accountId: string;
  /** Every card, by ID, as the app has them now, deleted ones too. */
  cards: () => ReadonlyMap<string, Card>;
  /** Hears each change to the cards. */
  onCards: (listener: () => void) => () => void;
  /** Says something to the person, in a toast. */
  tell: (text: string) => void;
}

/** A linked chat, as writing back needs it. */
export interface WriteLink {
  peer: number;
  vault: string;
  /** Entries made before this weren't written for Telegram, and aren't sent. */
  since: number;
}

/** What Telegram has of an entry, as far as this device knows: its words' key, and this account's reactions. */
type Known = Record<string, { t: string; r: string }>;

const KNOWN_KEY = 'telegram:known';
/** Entries that won't be sent, with why: a photo or file (not sent yet), or Telegram refused it. Said once. */
const UNSENT_KEY = 'telegram:unsent';

/** How long an entry is left unchanged before it's sent, or its edit is: typing in it isn't sent a key at a time. */
const SETTLE_NEW = 1500;
const SETTLE_EDIT = 3000;

type Entry = NoteCard | TodoCard;
const isEntry = (c: Card): c is Entry => c.type === 'note' || c.type === 'todo';

const rpcText = (err: unknown): string => (err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '');

const hasMedia = (card: Entry): boolean =>
  (card.type === 'note' && !!card.media) ||
  [card.content, ...storedPages(card)].some((d) => photoIds(d).length > 0 || fileAttachments(d).length > 0);

/** Telegram's refusals, in plain words. */
function refusal(err: unknown): string {
  const code = rpcText(err);
  if (code === 'CHAT_WRITE_FORBIDDEN' || code === 'CHAT_SEND_PLAIN_FORBIDDEN' || code === 'CHAT_RESTRICTED') return 'Telegram doesn’t let you write in this chat.';
  if (code === 'USER_IS_BLOCKED' || code === 'YOU_BLOCKED_USER') return 'Telegram can’t send it: one of you has blocked the other.';
  if (code === 'MESSAGE_TOO_LONG') return 'It’s longer than Telegram takes (4,096 characters).';
  if (code === 'MESSAGE_EDIT_TIME_EXPIRED') return 'Telegram no longer lets this message be edited.';
  if (code === 'MESSAGE_AUTHOR_REQUIRED') return 'Only who wrote it can change it in Telegram.';
  if (code === 'MESSAGE_DELETE_FORBIDDEN') return 'Telegram doesn’t let this message be deleted for everyone.';
  if (code === 'REACTION_INVALID' || code === 'REACTIONS_TOO_MANY') return 'Telegram doesn’t take that reaction here.';
  if (code.startsWith('FLOOD_WAIT')) return 'Telegram asks to slow down: it goes in a moment.';
  return code ? `Telegram said: ${code}` : 'Couldn’t reach Telegram: it goes when it can.';
}

/** Whether Telegram might take it on another try: offline, or asked to wait. */
const tryAgain = (err: unknown): boolean => {
  const code = rpcText(err);
  return !code || code.startsWith('FLOOD_WAIT') || code === 'RANDOM_ID_DUPLICATE';
};

export interface WriteBack {
  stop(): void;
  /** Goes through the linked chats again soon, as after a change. */
  nudge(): void;
  /** The entry a message sent from here is, if it is one. */
  sentCard(vaultId: string, chatId: string, messageId: number): string | undefined;
  /** Waits for what's being sent now, so a message coming back from Telegram isn't taken for a new one. */
  settled(): Promise<void>;
  /** Takes an entry as Telegram has it now, after it was brought in or changed from Telegram. */
  heard(card: Card | undefined): Promise<void>;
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
  /** Messages sent this session, before their entries show it: `vault:chat:message` to the entry. */
  const justSent = new Map<string, string>();
  /** Entries that failed in a way that may pass, with when to try again. */
  const retryAt = new Map<string, number>();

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

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => nudge(), Math.max(ms, 50));
  };

  const nudge = () => {
    if (stopped) return;
    again = true;
    running = running.then(async () => {
      while (again && !stopped) {
        again = false;
        await pass().catch((err) => console.warn('Telegram: writing back', err));
      }
    });
  };

  /** One look through every linked chat for what Telegram doesn't have yet. */
  async function pass(): Promise<void> {
    const linked = await links();
    const byVault = new Map(Object.entries(linked).map(([chatId, l]) => [l.vault, { chatId, ...l }]));
    if (!byVault.size) return;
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
    const cards = deps.cards();
    const now = Date.now();

    for (const card of cards.values()) {
      if (stopped) break;
      const link = byVault.get(card.vaultId);
      if (!link || !isEntry(card) || card.service || card.template) continue;
      const mine = card.author?.id === deps.accountId;
      const wait = retryAt.get(card.id);
      if (wait && wait > now) {
        soonest = Math.min(soonest, wait - now);
        continue;
      }

      // Asked to be deleted for everyone: once Undo's moment has passed, if it's still in the Trash.
      if (deleting[card.id] !== undefined) {
        if (!card.deleted || !card.telegram) {
          clearDeleting(card.id);
          continue;
        }
        const left = deleting[card.id] + DELETE_GRACE - now;
        if (left > 0) {
          soonest = Math.min(soonest, left);
          continue;
        }
        try {
          await client.deleteMessagesById(link.peer, [card.telegram.id], { revoke: true });
          clearDeleting(card.id);
        } catch (err) {
          if (tryAgain(err)) {
            retryAt.set(card.id, now + 30_000);
            soonest = Math.min(soonest, 30_000);
          } else {
            clearDeleting(card.id);
            deps.tell(refusal(err));
          }
        }
        continue;
      }
      if (card.deleted) continue;

      // New: written here (or on another device) since the chat was linked, and not sent yet.
      if (!card.telegram) {
        if (!mine || card.createdAt < link.since || unsent[card.id]) continue;
        const words = telegramText(card);
        if (!words.text && !hasMedia(card)) continue;
        if (hasMedia(card)) {
          markUnsent(card.id, 'media');
          deps.tell('Photos and files aren’t sent to Telegram yet: that one stays here for now. Words alone are sent.');
          continue;
        }
        const left = card.updatedAt + SETTLE_NEW - now;
        if (left > 0) {
          soonest = Math.min(soonest, left);
          continue;
        }
        const target = card.replyTo ? cards.get(card.replyTo.id) : undefined;
        const replyTo = target?.telegram?.chat === link.chatId ? target.telegram.id : undefined;
        try {
          const sent = await client.sendText(link.peer, words, { ...(replyTo ? { replyTo } : {}), randomId: Long.fromString(randomIdHex(card.id), false, 16) });
          justSent.set(`${card.vaultId}:${link.chatId}:${sent.id}`, card.id);
          await deps.repo.rewrite(card.id, (c) => (c.telegram ? null : { telegram: { chat: link.chatId, id: sent.id } }));
          learn(card.id, { t: textKey(words), r: '' });
          // A reaction put on it before it went goes after it.
          if (myReactions(card.reactions, deps.accountId).length) soonest = Math.min(soonest, 0);
        } catch (err) {
          if (tryAgain(err)) {
            retryAt.set(card.id, now + 30_000);
            soonest = Math.min(soonest, 30_000);
          } else {
            markUnsent(card.id, rpcText(err) || 'refused');
            deps.tell(`Not sent to Telegram. ${refusal(err)}`);
          }
        }
        continue;
      }

      // One Telegram has: its words (if it's theirs) and their reactions, against what Telegram has of it.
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
      if (had.t !== is.t) {
        // Only one's own words can be changed, and a message can't be left with none.
        if (mine && words.text) {
          try {
            await client.editMessage({ chatId: link.peer, message, text: words });
          } catch (err) {
            if (tryAgain(err)) {
              retryAt.set(card.id, now + 30_000);
              soonest = Math.min(soonest, 30_000);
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
          if (tryAgain(err)) {
            retryAt.set(card.id, now + 30_000);
            soonest = Math.min(soonest, 30_000);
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

    if (Object.keys(learnt).length) await deps.repo.setMeta(KNOWN_KEY, { ...(await readMeta<Known>(KNOWN_KEY)), ...learnt });
    if (clearedDeleting.size) {
      const latest = await readMeta<Record<string, number>>(DELETING_KEY);
      for (const [id, at] of clearedDeleting) if (latest[id] === at) delete latest[id];
      await deps.repo.setMeta(DELETING_KEY, latest);
    }
    if (Object.keys(addedUnsent).length) await deps.repo.setMeta(UNSENT_KEY, { ...(await readMeta<Record<string, string>>(UNSENT_KEY)), ...addedUnsent });
    if (!stopped && soonest < Infinity) schedule(soonest);
  }

  const heard = async (card: Card | undefined) => {
    if (!card || !isEntry(card)) return;
    const known = await readMeta<Known>(KNOWN_KEY);
    known[card.id] = { t: textKey(telegramText(card)), r: myReactions(card.reactions, deps.accountId).join(' ') };
    await deps.repo.setMeta(KNOWN_KEY, known);
  };

  const unhear = deps.onCards(() => schedule(300));
  // Every half minute too: a "Delete for everyone" from another tab, or a try again.
  const tick = setInterval(nudge, 30_000);
  nudge();

  return {
    stop() {
      stopped = true;
      unhear();
      clearInterval(tick);
      if (timer) clearTimeout(timer);
    },
    nudge,
    sentCard,
    settled: () => running,
    heard,
  };
}

/** The entry for a message of a linked chat: one sent from here, else the one brought in from Telegram. */
export async function cardFor(w: WriteBack | null, vaultId: string, chatId: string, messageId: number): Promise<string> {
  return w?.sentCard(vaultId, chatId, messageId) ?? telegramCardId(vaultId, chatId, messageId);
}
