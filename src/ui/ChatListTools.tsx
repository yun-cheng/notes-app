import { SEARCH_FROM, type ChatKind, type ChatOrder } from '../domain/chatSearch';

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

/** The kinds of chat as tabs above the list (All, Chats, Groups, …), each with how many; none for one kind alone. */
export function ChatKindTabs({ tabs, kind, onKind }: { tabs: { id: ChatKind; label: string; count: number }[]; kind: ChatKind; onKind: (k: ChatKind) => void }) {
  if (!tabs.length) return null;
  return (
    <div className="folder-tabs telegram-import__kinds" role="tablist" aria-label="Kinds of chat">
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={kind === t.id} className={`folder-tab${kind === t.id ? ' is-active' : ''}`} onClick={() => onKind(t.id)}>
          {t.label} <span className="telegram-import__kind-count">{t.count.toLocaleString()}</span>
        </button>
      ))}
    </div>
  );
}
