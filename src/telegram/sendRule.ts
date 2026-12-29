import { isConflictCopy } from '../domain/conflictCopy';
import type { Card } from '../domain/types';

/**
 * Which entries of a linked chat's space may go to Telegram as new messages. A message sent by mistake reaches other
 * people, so every app asks this one rule, tried on the same examples in each (`spec/vectors/telegram-send.json`).
 */

/** An entry older than this is never sent by itself: whatever makes old entries look new, they stay in the app. */
export const MOST_AGE_TO_SEND = 24 * 60 * 60 * 1000;

/** More messages than this, each left waiting for a while, aren't something one person wrote: none of them is sent. */
export const MOST_WAITING = 30;
export const WAITED = 10 * 60 * 1000;

export type NotSent = 'not-an-entry' | 'in-telegram' | 'not-mine' | 'before-linking' | 'disappears' | 'copy' | 'old';

/** Why an entry isn't sent to Telegram as a new message, or null when it is. */
export function whyNotSent(card: Card, at: { me: string; since: number; now: number; autoDelete: boolean }): NotSent | null {
  if ((card.type !== 'note' && card.type !== 'todo') || card.deleted || card.template || card.service) return 'not-an-entry';
  if (card.type === 'note' && card.call) return 'not-an-entry';
  if (card.telegram) return 'in-telegram';
  // One with no author may be someone else's words.
  if (card.author?.id !== at.me) return 'not-mine';
  if (card.createdAt < at.since) return 'before-linking';
  if (card.viewOnce || (card.expiresAt ?? 0) > 0 || at.autoDelete) return 'disappears';
  if (isConflictCopy(card)) return 'copy';
  if (at.now - card.createdAt > MOST_AGE_TO_SEND) return 'old';
  return null;
}

/**
 * Which of one chat's entries still to be sent are held back, there being too many at once. Photos added together count
 * as one, and entries only just written go however many there are.
 */
export function heldAsTooMany<C extends { id: string; createdAt: number; batch?: string | null }>(waiting: readonly C[], now: number): C[] {
  const waited = waiting.filter((c) => now - c.createdAt > WAITED);
  return new Set(waited.map((c) => c.batch || c.id)).size > MOST_WAITING ? waited : [];
}

/** What the person is told about entries held back for being too many at once. */
export const heldForNumber = (n: number): string => `${n} entries were waiting to go to Telegram at once, so they weren’t sent.`;

/** What the person is told about entries held back for their age. */
export const heldForAge = (n: number): string =>
  `${n === 1 ? 'An entry' : `${n} entries`} written over a day ago ${n === 1 ? 'wasn’t' : 'weren’t'} sent to Telegram.`;
