import type { ComingFiles } from './telegramLive';

/**
 * The order photos and files come in after a linked chat's words (`fillFiles`): those on screen first, as Telegram's
 * own apps load what's looked at first, then the newest. Kept apart from the connection, to be tested without it.
 */

/** How many photos and files to ask Telegram for at once. */
export const FILES_AT_ONCE = 10;
/** How long what was on screen counts as wanted first, once the space stops saying so. */
export const WANTED_FOR = 60_000;

/**
 * The photos and files to bring in next: those of the messages on screen still to come, as they were asked for;
 * otherwise the newest of the chat with the newest still to come. Null when none are left.
 */
export function nextFiles(coming: ComingFiles, want: { chat: string; ids: number[]; at: number } | null, now: number): { chat: string; ids: number[]; onScreen: boolean } | null {
  const fresh = want && now - want.at < WANTED_FOR ? want : null;
  const left = fresh && coming[fresh.chat] ? new Set(coming[fresh.chat].ids) : null;
  const onScreen = fresh && left ? fresh.ids.filter((id) => left.has(id)) : [];
  if (onScreen.length) return { chat: fresh!.chat, ids: onScreen.slice(0, FILES_AT_ONCE), onScreen: true };
  const newest = Object.entries(coming)
    .filter(([, c]) => c.ids.length)
    .sort(([, a], [, b]) => b.ids[0] - a.ids[0])[0];
  return newest ? { chat: newest[0], ids: newest[1].ids.slice(0, FILES_AT_ONCE), onScreen: false } : null;
}

