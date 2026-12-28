import { useEffect, useRef, useState } from 'react';
import { doneTodosToArchive } from '../domain/autoArchive';
import { count } from '../domain/plural';
import { useCardsSelect, useServices, useSyncStatus } from '../state/CardsContext';
import { useUndo } from './useUndo';

/** How often an open app looks again, as todos come of age while it stays open. */
const EVERY = 60 * 60 * 1000;

/**
 * Archives done todos left as long as their space's setting says (`doneTodosToArchive`), as one action said in a
 * toast with an Undo and marked "Archived automatically" in History. Looks after each sync (so what other devices
 * changed is in first, and never before the first), when a space's settings change, and once an hour. Each member's
 * devices do it for themselves; two doing it at once archive the same todos, which changes nothing.
 */
export function useAutoArchive() {
  const { repo, latest } = useServices();
  const { lastSyncedAt } = useSyncStatus();
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const { said } = useUndo();
  const say = useRef(said);
  say.current = said;
  const [tick, setTick] = useState(0);
  const busy = useRef(false);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((n) => n + 1), EVERY);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!lastSyncedAt || busy.current) return;
    const due = doneTodosToArchive(latest().index.todos, vaults, locked, Date.now());
    if (!due.length) return;
    busy.current = true;
    const action = repo.action({ auto: true });
    void repo
      .updateAll(due.map((t) => ({ id: t.id, patch: { archived: true } })))
      .then(() => say.current(`Archived ${count(due.length, 'done todo', 'done todos')}`, action))
      .finally(() => (busy.current = false));
  }, [lastSyncedAt, vaults, locked, tick, repo, latest]);
}
