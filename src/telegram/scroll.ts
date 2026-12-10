import { useSyncExternalStore } from 'react';

/**
 * How a linked Telegram chat comes in (since 2026-12-10, the owner's ask): all of it ("Everything": its whole history,
 * words first and files behind them), or as it's read ("As I scroll", for a big chat: its latest messages, then
 * earlier ones a page at a time as the person scrolls up to them, kept once brought in). New messages come in as
 * they're sent either way. Kept apart from the connection, so a space can ask for its earlier messages without
 * loading the Telegram library: the tab that keeps the chats up to date (`follow`) hears the ask, here or in another
 * tab, and says how it's going.
 */
export type LinkMode = 'all' | 'scroll';

/** How many messages a page brought in as one scrolls is. */
export const SCROLL_PAGE = 50;

/** For each space of a chat linked "as I scroll": whether its first message is in, and whether a page is coming. */
export type ScrollState = Record<string, { complete: boolean; loading: boolean }>;

const stateKey = (accountId: string) => `telegram:scroll:${accountId}`;
const EVENT = 'telegram-scroll';

/** Said by the tab that keeps the chats up to date, for the spaces to show. */
export function publishScroll(accountId: string, state: ScrollState): void {
  localStorage.setItem(stateKey(accountId), JSON.stringify(state));
  window.dispatchEvent(new Event(EVENT));
}

/** Where a space linked "as I scroll" is, on this device; undefined for any other space. */
export function useScrollState(accountId: string, vaultId: string | undefined): ScrollState[string] | undefined {
  const raw = useSyncExternalStore(
    (listener) => {
      window.addEventListener('storage', listener);
      window.addEventListener(EVENT, listener);
      return () => {
        window.removeEventListener('storage', listener);
        window.removeEventListener(EVENT, listener);
      };
    },
    () => localStorage.getItem(stateKey(accountId)),
  );
  if (!raw || !vaultId) return undefined;
  try {
    return (JSON.parse(raw) as ScrollState)[vaultId];
  } catch {
    return undefined;
  }
}

const channelName = (accountId: string) => `telegram:${accountId}`;

/** Asks for a page of earlier messages for a space, from whichever tab keeps the chats up to date. */
export function askForEarlier(accountId: string, vaultId: string): void {
  const channel = new BroadcastChannel(channelName(accountId));
  channel.postMessage({ type: 'earlier', vault: vaultId });
  channel.close();
}

/** Hears asks for earlier messages, from this tab or another. */
export function onEarlierAsked(accountId: string, handler: (vaultId: string) => void): () => void {
  const channel = new BroadcastChannel(channelName(accountId));
  channel.onmessage = (e: MessageEvent<{ type?: string; vault?: string }>) => {
    if (e.data?.type === 'earlier' && typeof e.data.vault === 'string') handler(e.data.vault);
  };
  return () => channel.close();
}

const filesName = (accountId: string) => `telegram:files:${accountId}`;

/**
 * The messages of a chat on screen and near it, nearest the middle first: their photos and files are brought in before
 * the rest (`fillFiles`), as Telegram's own apps load what's being looked at first.
 */
export function wantFiles(accountId: string, chat: string, ids: number[]): void {
  const channel = new BroadcastChannel(filesName(accountId));
  channel.postMessage({ type: 'want', chat, ids });
  channel.close();
}

/** Hears which messages' files are wanted first, from this tab or another. */
export function onFilesWanted(accountId: string, handler: (chat: string, ids: number[]) => void): () => void {
  const channel = new BroadcastChannel(filesName(accountId));
  channel.onmessage = (e: MessageEvent<{ type?: string; chat?: unknown; ids?: unknown }>) => {
    const { type, chat, ids } = e.data ?? {};
    if (type === 'want' && typeof chat === 'string' && Array.isArray(ids)) handler(chat, ids.filter((id): id is number => Number.isInteger(id)).slice(0, 200));
  };
  return () => channel.close();
}
