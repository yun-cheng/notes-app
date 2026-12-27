import { useEffect } from 'react';
import type { Card } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { getRequestAccount } from '../sync/http';
import { canInteractWithFeedCard, ensureFeedInteractionsHydrated, feedVoteMessage, setFeedCardVote, useFeedInteractions } from './feedInteractions';
import { useToast } from './Toast';
import { useViewOnly } from './viewOnly';

/** "More like this" and "Less like this" on a feed post, for the menus outside the feed's own list. Neither where voting isn't allowed. */
export function useFeedVote(card: Card): { vote: -1 | 0 | 1; more?: () => void; less?: () => void } {
  const { accountId } = useServices();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const { votes } = useFeedInteractions(accountId);
  const allowed = card.type !== 'tag' && canInteractWithFeedCard(card, vault, viewOnly);
  useEffect(() => {
    if (allowed) ensureFeedInteractionsHydrated(accountId, card.vaultId);
  }, [allowed, accountId, card.vaultId]);
  const vote = votes.get(card.id) ?? 0;
  if (!allowed) return { vote };

  const set = (next: -1 | 0 | 1, cleared = '') => {
    // The menu is gone by the time the server answers; another account may be open by then too.
    const here = () => !getRequestAccount() || getRequestAccount() === accountId;
    void setFeedCardVote(accountId, card.id, next).then(
      (res) => here() && toast(next === 0 ? cleared : feedVoteMessage(next, res)),
      (err) => here() && toast(err instanceof Error ? err.message : 'Could not save feedback.'),
    );
  };
  return {
    vote,
    more: () => (vote === 1 ? set(0, 'Removed like') : set(1)),
    less: () => (vote === -1 ? set(0, 'No longer shown less') : set(-1)),
  };
}
