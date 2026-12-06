import { useNavigate } from 'react-router';
import { stacksOf } from '../domain/stacks';
import type { Card } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { journalPath } from './paths';
import { openStacks } from './useStacking';

/** Router state for the journal: an entry to scroll to and mark, and optionally load in the Reply bar. */
export interface ShowState {
  show?: string;
  replyTo?: string;
}

/**
 * Goes to an entry where it sits in its space's stream (from Photos, Files, Links, or PhotoViewer): scrolled to it
 * and marked for a moment. One in a stack shows in its stack, opened.
 */
export function useShowInJournal() {
  const navigate = useNavigate();
  const { index } = useCards();
  return (card: Card) => {
    const stack = stacksOf(index).get(card.id);
    if (stack) openStacks.add(stack);
    const to =
      card.type === 'tag'
        ? journalPath({})
        : journalPath({
            vaultId: card.vaultId || undefined,
            archived: card.archived || undefined,
            template: card.template || undefined,
          });
    void navigate(to, { state: { show: card.id } satisfies ShowState });
  };
}

/** Opens an entry's space stream with that entry pre-loaded in the Reply bar so you can reply to it immediately. */
export function useReplyInJournal() {
  const navigate = useNavigate();
  return (card: Card) => {
    if (card.type === 'tag' || card.archived || card.deleted) return;
    const to = journalPath({ vaultId: card.vaultId || undefined });
    void navigate(to, { state: { show: card.id, replyTo: card.id } satisfies ShowState });
  };
}
