import type { CardColor, CardFeedSource, CardLocation, JSONNode, LiveLocation, MediaKind, PreviewStyle, Repeat, TelegramSource } from '../domain/types';

export interface CardPatch {
  /** Turns a note into a todo or back. See `retype.ts`. */
  type?: 'note' | 'todo';
  title?: string;
  content?: JSONNode;
  tags?: string[];
  status?: 'open' | 'done';
  due?: string | null;
  /** null for any time that day. */
  dueTime?: string | null;
  /** null takes the start date off. */
  start?: string | null;
  /** null to stop repeating. */
  repeat?: Repeat | null;
  waiting?: boolean;
  pinned?: boolean;
  /** Epoch ms when pinned inside its vault; null unpins. */
  pinnedAt?: number | null;
  /** Replaces the whole style; `{}` goes back to the device's setting. */
  preview?: PreviewStyle;
  /** null takes the color off. */
  color?: CardColor | null;
  viewOnly?: boolean;
  archived?: boolean;
  /** Its place in a board column. */
  position?: number;
  /** Its pages after the first, in order; null takes them all off. */
  pages?: JSONNode[] | null;
  /** Its one page after the first, from before it could have more; written null once `pages` takes its place. */
  back?: JSONNode | null;
  /** A stack's entries, in order. */
  stack?: string[];
  /** A pure media entry's kind; null promotes it back to a regular note. */
  media?: MediaKind | null;
  /** The Telegram message it is, once one written here was sent there (`writeBack.ts`). */
  telegram?: TelegramSource | null;
  /** Social / RSS feed attribution metadata (e.g. clearing `images` after archiving to Drive). */
  feed?: CardFeedSource | null;
  /** Shared batch ID across grouped pure photo/video entries; null ungroups it. */
  batch?: string | null;
  template?: boolean;
  /** Every reaction, as `toggleReaction` leaves them; null takes the last off. */
  reactions?: Record<string, string[]> | null;
  /** Attached location; null removes it. */
  location?: CardLocation | null;
  /** Live location sharing state; null clears it. */
  liveLocation?: LiveLocation | null;
  /** Disappearing timestamp (epoch ms); null removes timer. */
  expiresAt?: number | null;
  /** View-once flag. */
  viewOnce?: boolean;
  /** Silent send flag. */
  silent?: boolean;
  members?: string[];
  choice?: 'one' | 'many';
  ordered?: boolean;
}
/** An edit not yet stored. A journal saved before the diary was a vault may hold `diary` ops too, which are let go. */
export type JournalOp = { kind: 'update'; at: number; id: string; patch: CardPatch } | { kind: 'diary' };

/**
 * Edits not yet committed to the store. IndexedDB is asynchronous, so a write started
 * as the page closes never finishes. This journal is written synchronously and replayed
 * on next launch. It holds plaintext, so end-to-end encryption must cover or remove it.
 */
export interface Journal {
  load(): JournalOp[];
  save(ops: JournalOp[]): void;
}

export const noJournal: Journal = { load: () => [], save: () => undefined };

export function localStorageJournal(key = 'notes-app:journal'): Journal {
  return {
    load() {
      try {
        const raw = localStorage.getItem(key);
        const ops: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(ops) ? (ops as JournalOp[]) : [];
      } catch {
        return [];
      }
    },
    save(ops) {
      try {
        if (ops.length) localStorage.setItem(key, JSON.stringify(ops));
        else localStorage.removeItem(key);
      } catch {
        // Storage full or blocked: the normal asynchronous write still happens.
      }
    },
  };
}
