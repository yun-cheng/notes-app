import { useEffect, useState } from 'react';
import type { CardRepository } from '../storage/repository';
import { LINKED_KEY } from './deleting';
import type { LinkMode } from './scroll';

/**
 * A space's link to its Telegram chat, as its settings show it (since 2026-12-10, the owner's ask): whether it's
 * kept up to date on this device and how, Unlink, Link again and the switch between Everything and As I scroll. Kept
 * apart from the connection, so a space's settings don't load the Telegram library: linking and switching are asked
 * of the tab that keeps the chats up to date (`follow`), here or in another tab, which says how it went.
 */

/** A chat linked on this device, as far as its space's settings need it. */
export interface LinkView {
  mode: LinkMode;
  /** As it's scrolled to: its first message is in. */
  complete: boolean;
}

export type LinkAsk = { type: 'link'; chat: string; mode: LinkMode } | { type: 'mode'; chat: string; mode: LinkMode };
export type LinkAnswer = { type: 'working'; chat: string } | { type: 'linked'; chat: string; saved: number } | { type: 'failed'; chat: string; message: string };

const asks = (accountId: string) => `telegram:links:${accountId}`;
const CHANGED = 'telegram:links-changed';

/** Says the chats linked on this device changed, to every space showing one, in this tab and the others. */
export function linksChanged(): void {
  const channel = new BroadcastChannel(CHANGED);
  channel.postMessage('changed');
  channel.close();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED));
}

/** Hears that the chats linked on this device changed, here or in another tab. */
export function onLinksChanged(handler: () => void): () => void {
  const channel = new BroadcastChannel(CHANGED);
  channel.onmessage = handler;
  window.addEventListener(CHANGED, handler);
  return () => {
    channel.close();
    window.removeEventListener(CHANGED, handler);
  };
}

/** Asks the tab keeping the chats up to date to link a chat again, or to bring it in another way. */
export function askLink(accountId: string, ask: LinkAsk): void {
  const channel = new BroadcastChannel(asks(accountId));
  channel.postMessage(ask);
  channel.close();
}

/** Hears what's asked (in the tab keeping the chats up to date), and answers how it went. */
export function onLinkAsked(accountId: string, handle: (ask: LinkAsk) => Promise<LinkAnswer>): () => void {
  const channel = new BroadcastChannel(asks(accountId));
  channel.onmessage = (e: MessageEvent<LinkAsk | LinkAnswer>) => {
    const ask = e.data;
    if (ask?.type !== 'link' && ask?.type !== 'mode') return;
    // Answered on a channel of its own: one doesn't hear what it sent itself.
    const say = (answer: LinkAnswer) => {
      const reply = new BroadcastChannel(asks(accountId));
      reply.postMessage(answer);
      reply.close();
    };
    say({ type: 'working', chat: ask.chat });
    void handle(ask).then(say);
  };
  return () => channel.close();
}

/** Takes a chat off this device's links: nothing more comes in or goes out; what's in the space stays. */
export async function unlinkHere(repo: CardRepository, chatId: string): Promise<void> {
  const kept = ((await repo.getMeta(LINKED_KEY)) as Record<string, unknown> | undefined) ?? {};
  if (!(chatId in kept)) return;
  const { [chatId]: _, ...rest } = kept;
  await repo.setMeta(LINKED_KEY, rest);
  linksChanged();
}

/**
 * Whether a chat is linked on this device and how (undefined while that's read, null when it isn't), kept current,
 * and where the last thing asked for it is: being done, done, or not done and why.
 */
export function useTelegramLink(repo: CardRepository, accountId: string, chatId: string) {
  const [link, setLink] = useState<LinkView | null | undefined>(undefined);
  const [answer, setAnswer] = useState<LinkAnswer | null>(null);
  useEffect(() => {
    let live = true;
    const read = async () => {
      const kept = ((await repo.getMeta(LINKED_KEY)) as Record<string, { mode?: LinkMode; complete?: boolean }> | undefined)?.[chatId];
      if (live) setLink(kept ? { mode: kept.mode ?? 'all', complete: !!kept.complete } : null);
    };
    void read();
    const unhear = onLinksChanged(() => void read());
    const answers = new BroadcastChannel(asks(accountId));
    answers.onmessage = (e: MessageEvent<LinkAsk | LinkAnswer>) => {
      if ((e.data?.type === 'working' || e.data?.type === 'linked' || e.data?.type === 'failed') && e.data.chat === chatId) {
        setAnswer(e.data);
        void read();
      }
    };
    return () => {
      live = false;
      unhear();
      answers.close();
    };
  }, [repo, accountId, chatId]);
  return { link, answer, setAnswer };
}
