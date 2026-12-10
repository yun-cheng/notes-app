import type { ComingFiles } from './telegramLive';

/**
 * The order photos and files come in after a linked chat's words (`fillFiles`): those on screen first, as Telegram's
 * own apps load what's looked at first, then the newest. Kept apart from the connection, to be tested without it.
 */

/** How many photos and files are downloaded at once, as Telegram's own apps do, each taking the next as it's done. */
export const DOWNLOADS_AT_ONCE = 4;
/** How many messages are asked of Telegram at once for their files: the one wanted next and those after it. */
export const ASK_AT_ONCE = 8;
/** How long what was on screen counts as wanted first, once the space stops saying so. */
export const WANTED_FOR = 60_000;

/** How a message being downloaded is known (`busy`): its chat and ID. */
export const fileKey = (chat: string, id: number) => `${chat}:${id}`;

/**
 * The photos and files to bring in next, leaving out those being downloaded (`busy`): those of the messages on
 * screen still to come, as they were asked for; otherwise the newest of the chat with the newest still to come.
 * The first is the one to download; the rest are asked of Telegram with it. Null when none are left.
 */
export function nextFiles(
  coming: ComingFiles,
  want: { chat: string; ids: number[]; at: number } | null,
  now: number,
  busy: ReadonlySet<string> = new Set(),
): { chat: string; ids: number[]; onScreen: boolean } | null {
  const free = (chat: string) => (coming[chat]?.ids ?? []).filter((id) => !busy.has(fileKey(chat, id)));
  const fresh = want && now - want.at < WANTED_FOR ? want : null;
  if (fresh) {
    const left = new Set(free(fresh.chat));
    const onScreen = fresh.ids.filter((id) => left.has(id));
    if (onScreen.length) return { chat: fresh.chat, ids: onScreen.slice(0, ASK_AT_ONCE), onScreen: true };
  }
  const newest = Object.keys(coming)
    .map((chat) => [chat, free(chat)] as const)
    .filter(([, ids]) => ids.length)
    .sort(([, a], [, b]) => b[0] - a[0])[0];
  return newest ? { chat: newest[0], ids: newest[1].slice(0, ASK_AT_ONCE), onScreen: false } : null;
}
