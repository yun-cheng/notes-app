import { useEffect, useState } from 'react';
import type { CardRepository } from '../storage/repository';
import { deleteTelegramSyncedLink } from '../sync/http';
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
const TAB_ID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;

/** Says the chats linked on this device changed, to every space showing one, in this tab and the others. */
export function linksChanged(): void {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(CHANGED);
      channel.postMessage({ from: TAB_ID });
      channel.close();
    } catch {
      // Ignore restricted-context channel errors.
    }
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED));
}

/** Hears that the chats linked on this device changed, here or in another tab. */
export function onLinksChanged(handler: () => void): () => void {
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(CHANGED);
      channel.onmessage = (e: MessageEvent<{ from?: string } | string>) => {
        // In browsers, same-tab subscribers are already notified via `window.dispatchEvent(CHANGED)` to avoid double firing.
        if (typeof window !== 'undefined' && typeof e.data === 'object' && e.data?.from === TAB_ID) return;
        handler();
      };
    } catch {
      channel = null;
    }
  }
  if (typeof window !== 'undefined') window.addEventListener(CHANGED, handler);
  return () => {
    try {
      channel?.close();
    } catch {
      // Ignore close errors.
    }
    if (typeof window !== 'undefined') window.removeEventListener(CHANGED, handler);
  };
}

/** Asks the tab keeping the chats up to date to link a chat again, or to bring it in another way. */
export function askLink(accountId: string, ask: LinkAsk): void {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(asks(accountId));
    channel.postMessage(ask);
    channel.close();
  } catch {
    // Ignore restricted-context channel errors.
  }
}

/** Hears what's asked (in the tab keeping the chats up to date), and answers how it went. */
export function onLinkAsked(accountId: string, handle: (ask: LinkAsk) => Promise<LinkAnswer>): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  try {
    const channel = new BroadcastChannel(asks(accountId));
    channel.onmessage = (e: MessageEvent<LinkAsk | LinkAnswer>) => {
      const ask = e.data;
      if (ask?.type !== 'link' && ask?.type !== 'mode') return;
      // Answered on a channel of its own: one doesn't hear what it sent itself.
      const say = (answer: LinkAnswer) => {
        try {
          const reply = new BroadcastChannel(asks(accountId));
          reply.postMessage(answer);
          reply.close();
        } catch {
          // Ignore reply channel errors.
        }
      };
      say({ type: 'working', chat: ask.chat });
      void handle(ask).then(say);
    };
    return () => {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    };
  } catch {
    return () => undefined;
  }
}

/** Takes a chat off this device's links: nothing more comes in or goes out; what's in the space stays. */
export async function unlinkHere(repo: CardRepository, chatId: string, accountId?: string): Promise<void> {
  const kept = ((await repo.getMeta(LINKED_KEY)) as Record<string, unknown> | undefined) ?? {};
  if (!(chatId in kept)) return;
  const { [chatId]: _, ...rest } = kept;
  await repo.setMeta(LINKED_KEY, rest);
  linksChanged();
  void deleteTelegramSyncedLink(chatId, accountId);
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
    let answers: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        answers = new BroadcastChannel(asks(accountId));
        answers.onmessage = (e: MessageEvent<LinkAsk | LinkAnswer>) => {
          if ((e.data?.type === 'working' || e.data?.type === 'linked' || e.data?.type === 'failed') && e.data.chat === chatId) {
            setAnswer(e.data);
            void read();
          }
        };
      } catch {
        answers = null;
      }
    }
    return () => {
      live = false;
      unhear();
      try {
        answers?.close();
      } catch {
        // Ignore close errors.
      }
    };
  }, [repo, accountId, chatId]);
  return { link, answer, setAnswer };
}
