import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { isChatSpace, isSavedMessages } from '../domain/chatSettings';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { useJournalFilter } from './FilterPanel';
import { spacePath } from './paths';
import { isVaultManuallyUnread, markVaultSeen, newestIn } from './vaultSeen';

/**
 * Marks a space seen when it's opened in another layout than the journal's, which marks its own: a space that opens as
 * Photos, Files or a map would otherwise keep its unread badge for good. Only in the layout it opens in, as looking at the
 * photos of a chat isn't reading it.
 */
export function useSpaceLayoutSeen(): void {
  const { pathname } = useLocation();
  const { vaultId } = useJournalFilter();
  const { accountId } = useServices();
  const seen = useCardsSelect((v) => {
    const vault = vaultId ? v.vaults.find((x) => x.id === vaultId) : undefined;
    if (!vault || vault.withheld || v.locked.has(vault.id)) return null;
    if (pathname === '/journal' || spacePath(vault).split('?')[0] !== pathname) return null;
    const newest = newestIn(v.index, v.sharedInto, vault.id, !!vault.encryption);
    // What has an unread badge at all (`unreadBySpace`).
    const counts = (vault.members ?? 1) > 1 || (isChatSpace(vault) && !isSavedMessages(vault)) || newest.feedAt > 0;
    return { ...newest, counts };
  }, sameSeen);
  const opened = useRef('');
  const { at = 0, feedAt = 0, counts = false } = seen ?? {};
  const open = seen && vaultId ? vaultId : '';
  useEffect(() => {
    const justOpened = opened.current !== open;
    opened.current = open;
    if (!open) return;
    // Marked unread by hand while it's open, it stays so until it's opened again.
    const manual = isVaultManuallyUnread(accountId, open);
    if (justOpened && manual ? true : counts && at > 0 && !manual) markVaultSeen(accountId, open, at || Date.now(), feedAt);
  }, [open, at, feedAt, counts, accountId]);
}

type Seen = { at: number; feedAt: number; counts: boolean } | null;
const sameSeen = (a: Seen, b: Seen) => a === b || (!!a && !!b && a.at === b.at && a.feedAt === b.feedAt && a.counts === b.counts);
