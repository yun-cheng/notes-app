import { fold } from './placeNames';

/**
 * Whether a chat's name has every word typed, wherever, as Telegram's chat search finds one: case and marks aside
 * ("zoe" finds "Zoë"), and in any order ("lee ann" finds "Ann Lee").
 */
export function chatMatches(name: string, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const folded = fold(name);
  return words.every((w) => folded.includes(w));
}

/** Lists this long or longer get a search box. */
export const SEARCH_FROM = 6;

/** How a list of chats is ordered: the latest message first, as Telegram lists them, or by name. */
export type ChatOrder = 'latest' | 'name';

/** Chats in `order`: by name as the reader's language sorts names, else the latest message first. */
export function sortChats<T>(chats: readonly T[], order: ChatOrder, name: (c: T) => string, latest: (c: T) => number): T[] {
  const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  return [...chats].sort((a, b) => (order === 'name' ? byName.compare(name(a), name(b)) : latest(b) - latest(a)) || byName.compare(name(a), name(b)));
}
