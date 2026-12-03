import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { unreadBySpace, useVaultSeen } from './vaultSeen';

/** The app's own name, as the page was served ("Notes", or "Notes Dev" from the dev server). */
const APP_NAME = typeof document === 'undefined' ? 'Notes' : document.title;

/**
 * The browser tab says which space is open and how many unread messages wait in shared spaces, as a chat app's does:
 * "(3) Family – Notes". A hidden space's name isn't shown while it's locked.
 */
export function useTabTitle() {
  const { accountId } = useServices();
  const seen = useVaultSeen(accountId);
  const [params] = useSearchParams();
  const spaceId = params.get('vault');
  const unread = useCardsSelect((v) => {
    let n = 0;
    for (const count of unreadBySpace({ index: v.index, sharedInto: v.sharedInto, vaults: v.vaults, locked: v.locked, accountId: v.accountId, seen }).values()) n += count;
    return n;
  });
  const name = useCardsSelect((v) => {
    const vault = v.vaults.find((x) => x.id === spaceId);
    return vault && !(vault.hidden && v.locked.has(vault.id)) ? vault.name : null;
  });
  useEffect(() => {
    document.title = `${unread > 0 ? `(${unread > 99 ? '99+' : unread}) ` : ''}${name ? `${name} – ` : ''}${APP_NAME}`;
  }, [unread, name]);
}
