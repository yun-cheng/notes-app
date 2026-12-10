import { SEARCH_FROM, type ChatOrder } from '../domain/chatSearch';

/**
 * Above a list of chats to pick from (Telegram's, to import or link): a search by name and the order, latest message
 * first as Telegram lists them, or by name. Shown once the list is long enough to need them.
 */
export function ChatListTools({ count, query, onQuery, order, onOrder }: { count: number; query: string; onQuery: (q: string) => void; order: ChatOrder; onOrder: (o: ChatOrder) => void }) {
  if (count < SEARCH_FROM) return null;
  return (
    <div className="telegram-import__tools">
      <input className="text-input telegram-import__search" type="search" value={query} placeholder="Search chats" aria-label="Search chats" onChange={(e) => onQuery(e.target.value)} />
      <select className="telegram-import__order" value={order} aria-label="Order" onChange={(e) => onOrder(e.target.value as ChatOrder)}>
        <option value="latest">Latest first</option>
        <option value="name">By name</option>
      </select>
    </div>
  );
}
