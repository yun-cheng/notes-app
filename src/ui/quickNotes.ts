import { useEffect, useRef } from 'react';
import { quickNotesId } from '../domain/access';
import { useCardsSelect, useServices, useSyncStatus } from '../state/CardsContext';

/**
 * Makes the account's Quick notes when it hasn't one: an account from before it existed gets it at its next sign-in
 * from the server, and here meanwhile, once a sync has said which spaces it has. Its ID comes from the account, so a
 * second device making it too, or the server, makes the same one, not another. A space can't be deleted, so it's
 * never made again after being got rid of.
 */
export function useQuickNotes() {
  const { accountId, repo, engine } = useServices();
  const { lastSyncedAt } = useSyncStatus();
  const missing = useCardsSelect((v) => v.vaults.length > 0 && !v.vaults.some((x) => x.id === quickNotesId(accountId)));
  const asked = useRef(false);
  useEffect(() => {
    if (!missing || !lastSyncedAt || asked.current) return;
    asked.current = true;
    void repo.createVaultLocal(accountId, { id: quickNotesId(accountId), name: 'Quick notes' }).then(() => void engine.sync());
  }, [missing, lastSyncedAt, accountId, repo, engine]);
}
