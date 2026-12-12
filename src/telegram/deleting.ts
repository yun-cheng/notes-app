import type { NoteCard, TodoCard, Vault } from '../domain/types';
import type { CardRepository } from '../storage/repository';

/**
 * Deleting messages in a linked Telegram chat (since 2026-12-10; unified with Move to Trash on 2026-12-12):
 * trashing an eligible Telegram message queues it here (`telegram:deleting`) and deletes it in Telegram a few
 * seconds later (`writeBack.ts`), unless Undo or "Keep in Telegram" cancels it meanwhile. Kept apart from the
 * Telegram client so UI actions never pull `@mtcute/web` into the main bundle.
 */

/** Entries queued to be deleted in Telegram, keyed by card ID -> queued timestamp. */
export const DELETING_KEY = 'telegram:deleting';
/** How long Undo / "Keep in Telegram" has to cancel before Telegram is told. */
export const DELETE_GRACE = 5000;
/** The chats linked to Telegram on this device (`telegramLive.ts`). */
export const LINKED_KEY = 'telegram:linked';

const deleteListeners = new Set<() => void>();

/** Subscribes `writeBack.ts` so newly queued deletions schedule immediately instead of waiting for the 30s tick. */
export function onTelegramDeleteAsked(listener: () => void): () => void {
  deleteListeners.add(listener);
  return () => deleteListeners.delete(listener);
}

const notifyDeleteAsked = () => {
  for (const fn of deleteListeners) fn();
};

/** Whether trashing `card` in `vault` can also delete the corresponding message on Telegram. */
export function canDeleteInTelegram(
  card: Pick<NoteCard | TodoCard, 'telegram' | 'author' | 'service'>,
  vault: Pick<Vault, 'chat'> | undefined,
  accountId: string,
): boolean {
  if (!card.telegram || card.service || !vault?.chat?.telegram) return false;
  return card.author?.id === accountId || vault.chat.telegram.personal === true;
}

/**
 * Queues eligible cards belonging to chats linked on this device for Telegram deletion (call *after* setting
 * `deleted: true` so `writeBack` never sees a live card and drops the request). Returns the queued card IDs.
 */
export async function askToDeleteInTelegram(
  repo: CardRepository,
  items: readonly { id: string; chatId: string }[],
): Promise<string[]> {
  if (!items.length) return [];
  const linked = (await repo.getMeta(LINKED_KEY)) as Record<string, unknown> | undefined;
  if (!linked) return [];
  const eligible = items.filter((item) => !!linked[item.chatId]);
  if (!eligible.length) return [];
  const asked = ((await repo.getMeta(DELETING_KEY)) as Record<string, number> | undefined) ?? {};
  const now = Date.now();
  const next = { ...asked };
  for (const item of eligible) next[item.id] = now;
  await repo.setMeta(DELETING_KEY, next);
  notifyDeleteAsked();
  return eligible.map((item) => item.id);
}

/** Cancels queued Telegram deletions (e.g. when the user clicks "Keep in Telegram" or Undo). */
export async function cancelDeleteInTelegram(repo: CardRepository, cardIds: readonly string[]): Promise<void> {
  if (!cardIds.length) return;
  const asked = (await repo.getMeta(DELETING_KEY)) as Record<string, number> | undefined;
  if (!asked) return;
  const next = { ...asked };
  let changed = false;
  for (const id of cardIds) {
    if (id in next) {
      delete next[id];
      changed = true;
    }
  }
  if (changed) await repo.setMeta(DELETING_KEY, next);
}

/** Asks for a single entry of a chat to be deleted in Telegram for everyone; false if not linked on this device. */
export async function askToDeleteForEveryone(repo: CardRepository, cardId: string, chatId: string): Promise<boolean> {
  const queued = await askToDeleteInTelegram(repo, [{ id: cardId, chatId }]);
  return queued.length > 0;
}
