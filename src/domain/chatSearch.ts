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

/** The tabs a list of Telegram's chats is split into, as Telegram's own folders split them. */
export type ChatKind = 'all' | 'chats' | 'groups' | 'public' | 'channels' | 'bots';

const KIND_LABELS: Record<ChatKind, string> = { all: 'All', chats: 'Chats', groups: 'Groups', public: 'Public groups', channels: 'Channels', bots: 'Bots' };

/** Which tab a chat is in, by the export's name for its type: Saved Messages with the chats, as one's chat with oneself. */
export function chatKind(type: string): Exclude<ChatKind, 'all'> {
  if (type === 'private_group' || type === 'private_supergroup') return 'groups';
  if (type === 'public_supergroup') return 'public';
  if (type === 'public_channel' || type === 'private_channel') return 'channels';
  if (type === 'bot_chat') return 'bots';
  return 'chats';
}

/** The tabs for these chats: All, then each kind there is, in Telegram's order; none for chats all of one kind. */
export function chatKindTabs(types: readonly string[]): { id: ChatKind; label: string; count: number }[] {
  const counts = new Map<ChatKind, number>();
  for (const t of types) counts.set(chatKind(t), (counts.get(chatKind(t)) ?? 0) + 1);
  if (counts.size < 2) return [];
  const kinds = (Object.keys(KIND_LABELS) as ChatKind[]).filter((k) => k === 'all' || counts.has(k));
  return kinds.map((id) => ({ id, label: KIND_LABELS[id], count: id === 'all' ? types.length : counts.get(id)! }));
}
