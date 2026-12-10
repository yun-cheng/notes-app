import type { CardRepository } from '../storage/repository';

/**
 * "Delete for everyone" in a linked Telegram chat (since 2026-12-10): the entry goes to the Trash here at once, and
 * is deleted in Telegram, for everyone in the chat, a few seconds later (`writeBack.ts`), unless Undo brought it
 * back meanwhile. Kept apart from the connection, so asking for it doesn't load the Telegram library.
 */

/** Entries asked to be deleted for everyone, with when. */
export const DELETING_KEY = 'telegram:deleting';
/** How long Undo has to take it back before Telegram is told. */
export const DELETE_GRACE = 5000;
/** The chats linked to Telegram on this device (`telegramLive.ts`). */
export const LINKED_KEY = 'telegram:linked';

/** Asks for an entry of a chat to be deleted in Telegram for everyone; false if the chat isn't linked on this device. */
export async function askToDeleteForEveryone(repo: CardRepository, cardId: string, chatId: string): Promise<boolean> {
  const linked = (await repo.getMeta(LINKED_KEY)) as Record<string, unknown> | undefined;
  if (!linked?.[chatId]) return false;
  const asked = ((await repo.getMeta(DELETING_KEY)) as Record<string, number> | undefined) ?? {};
  await repo.setMeta(DELETING_KEY, { ...asked, [cardId]: Date.now() });
  return true;
}
