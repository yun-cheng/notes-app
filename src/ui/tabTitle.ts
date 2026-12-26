import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { useReadFeedIds } from './feedReadState';
import { unreadBySpace, useVaultSeen } from './vaultSeen';

/** The app's own name, as the page was served ("Notes", or "Notes Dev" from the dev server). */
const APP_NAME = typeof document === 'undefined' ? 'Notes' : document.title;

/**
 * The browser tab says which space is open and how many unread messages wait in shared spaces, as a chat app's does:
 * "(3) Family – Notes". A hidden space's name isn't shown while it's locked, and a disguised space shows its cover name.
 */
export function useTabTitle() {
  const { accountId } = useServices();
  const seen = useVaultSeen(accountId);
  const readFeedIds = useReadFeedIds();
  const [params] = useSearchParams();
  const spaceId = params.get('vault');
  const unread = useCardsSelect((v) => {
    const archivedIds = new Set(v.vaults.filter((x) => !!x.archived_at).map((x) => x.id));
    let n = 0;
    for (const [vid, count] of unreadBySpace({ index: v.index, sharedInto: v.sharedInto, vaults: v.vaults, locked: v.locked, accountId: v.accountId, seen, readFeedIds }).entries()) {
      if (!archivedIds.has(vid)) n += count;
    }
    return n;
  });
  const name = useCardsSelect((v) => {
    const vault = v.vaults.find((x) => x.id === spaceId);
    if (!vault) return null;
    const isLocked = v.locked.has(vault.id);
    if (vault.hidden && isLocked) return null;
    return resolveLockedDisplay(vault, isLocked).name;
  });
  useEffect(() => {
    document.title = `${unread > 0 ? `(${unread > 99 ? '99+' : unread}) ` : ''}${name ? `${name} – ` : ''}${APP_NAME}`;
  }, [unread, name]);
}
