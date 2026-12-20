import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { changeTitle, describeChange, syncedChange, versionEntry, type Change } from '../domain/changes';
import { formatMoment } from '../domain/dates';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { describeSettingsChange, REVERTIBLE, type SettingsChange } from '../domain/settingsChanges';
import type { Vault } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { fetchAiActivity } from '../sync/http';
import type { AiActivityItem, AiCardAction, AiCardActivityItem, RecentVersion } from '../sync/protocol';
import { revertSettingsChange } from './revertSettings';
import { useToast } from './Toast';
import { useCanRevert, useUndo } from './useUndo';

const ACTION_LABEL: Record<AiCardAction, string> = {
  created: 'Created',
  edited: 'Edited',
  trashed: 'Trashed',
  restored: 'Restored',
};

function toRecentVersion(item: AiCardActivityItem): RecentVersion | null {
  if (!item.undo) return null;
  return {
    id: item.version_id,
    card_id: item.card_id,
    vault_id: item.vault_id,
    started_at: item.undo.started_at,
    saved_at: item.at,
    payload: item.undo.after_payload,
    deleted: item.undo.after_deleted,
    before: item.undo.before,
    author: null,
    via: item.via,
    mine: true,
    device: null,
  };
}

/** Expandable per-app AI activity list with inline one-click Undo for card edits and settings changes. */
export function AiActivityFeed({
  appName,
  vaultsById,
  locked,
  onCounts,
}: {
  appName: string;
  vaultsById: ReadonlyMap<string, Vault>;
  locked: ReadonlySet<string>;
  onCounts: (counts: Record<string, number>) => void;
}) {
  const { index, repo, engine, vaults, accountId } = useCards();
  const { latest } = useServices();
  const canRevert = useCanRevert();
  const { undoAction } = useUndo();
  const toast = useToast();
  const [items, setItems] = useState<AiActivityItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const [decoded, setDecoded] = useState<Map<string, Change>>(() => new Map());
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(new Set());
  const [undoneIds, setUndoneIds] = useState<Set<string>>(() => new Set());
  const itemsRef = useRef<AiActivityItem[] | null>(null);
  itemsRef.current = items;

  // Make sure newly created/edited AI entries are synced locally so inline Undo can match current state.
  useEffect(() => {
    void engine.sync();
  }, [engine]);

  // Fetch this specific app's recent activity on demand so busy apps never crowd out quieter ones,
  // and opening Privacy settings doesn't download card bodies until needed.
  useEffect(() => {
    let live = true;
    fetchAiActivity(appName, 20).then(
      (res) => {
        if (!live) return;
        setItems(res.items);
        setFailed(false);
        onCounts(res.counts_7d);
      },
      () => {
        // Keep already-loaded activity visible when a background refresh fails offline.
        if (live && itemsRef.current === null) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [appName, round, onCounts]);

  useEffect(() => {
    if (!failed) return;
    const onOnline = () => setRound((n) => n + 1);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [failed]);

  useEffect(() => {
    let live = true;
    const undoable = (items ?? []).filter((item): item is AiCardActivityItem => item.kind === 'card' && !item.locked && !!item.undo);
    if (!undoable.length) {
      setDecoded(new Map());
      return;
    }
    void Promise.all(
      undoable.map(async (item) => {
        const recent = toRecentVersion(item);
        if (!recent) return null;
        try {
          const change = syncedChange(await repo.decodeChange(versionEntry(recent)), recent);
          return change ? ([item.id, change] as const) : null;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (!live) return;
      const next = new Map<string, Change>();
      for (const pair of pairs) if (pair) next.set(pair[0], pair[1]);
      setDecoded(next);
    });
    return () => {
      live = false;
    };
  }, [items, repo, locked]);

  const reload = () => setRound((n) => n + 1);

  const setItemBusy = (id: string, on: boolean) => {
    if (on) busyRef.current.add(id);
    else busyRef.current.delete(id);
    setBusyIds(new Set(busyRef.current));
  };

  const undoCard = async (item: AiCardActivityItem, change: Change) => {
    if (busyRef.current.has(item.id)) return;
    if (locked.has(item.vault_id)) {
      toast('Unlock this space first to undo this change.');
      return;
    }
    setItemBusy(item.id, true);
    try {
      // Pull any newer remote/human edits before reverting so an offline/stale local copy never clobbers them.
      await engine.sync().catch(() => undefined);
      const fresh = latest();
      if (fresh.locked.has(item.vault_id)) {
        toast('Unlock this space first to undo this change.');
        return;
      }
      const current = fresh.index.byId.get(change.cardId);
      if (!canRevert(change, current, 'undo')) {
        toast("That change can't be undone any more: the entry was changed again.");
        reload();
        return;
      }
      const said = `${describeChange(change)} “${changeTitle(change, current)}”`;
      const action = await repo.takeBack(change);
      if (!action) {
        toast("That change can't be undone any more: the entry was changed again.");
        reload();
        return;
      }
      setUndoneIds((prev) => new Set(prev).add(item.id));
      toast(`Undid: ${said}`, {
        action: {
          label: 'Redo',
          run: () => {
            void undoAction(action).then(() => {
              setUndoneIds((prev) => {
                const next = new Set(prev);
                next.delete(item.id);
                return next;
              });
              void engine.sync().then(reload, reload);
            });
          },
        },
      });
      void engine.sync().then(reload, reload);
    } catch {
      toast("That change couldn't be undone right now.");
    } finally {
      setItemBusy(item.id, false);
    }
  };

  const undoSetting = async (itemId: string, c: SettingsChange) => {
    if (busyRef.current.has(itemId)) return;
    if (c.vault_id && locked.has(c.vault_id)) return;
    setItemBusy(itemId, true);
    try {
      await revertSettingsChange(c, { repo, engine, vaults, locked, accountId });
      setUndoneIds((prev) => new Set(prev).add(itemId));
      toast('Changed back');
      reload();
    } catch {
      toast("That couldn't be changed back here. Change it in the settings it belongs to.");
    } finally {
      setItemBusy(itemId, false);
    }
  };

  if (failed) {
    return (
      <div className="ai-activity">
        <p className="prose-note">Connect to the internet to see recent activity for {appName}.</p>
        <button type="button" className="btn btn--quiet" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }
  if (items === null) {
    return (
      <div className="ai-activity">
        <p className="prose-note">Loading recent activity…</p>
      </div>
    );
  }

  const visible = items.filter((item) => {
    const vid = item.kind === 'card' ? item.vault_id : item.change.vault_id;
    if (!vid) return true;
    // Never reveal settings diffs or Undo controls for locked spaces (matching SettingsHistory).
    if (item.kind === 'setting' && locked.has(vid)) return false;
    const v = vaultsById.get(vid);
    return !(v?.hidden && locked.has(vid));
  });

  if (!visible.length) {
    return (
      <div className="ai-activity">
        <p className="prose-note">No recent edits or settings changes from {appName} yet.</p>
      </div>
    );
  }

  return (
    <div className="ai-activity" aria-label={`Recent activity for ${appName}`}>
      <ul className="ai-activity__list">
        {visible.slice(0, 15).map((item) => {
          const isUndone = undoneIds.has(item.id);
          if (item.kind === 'setting') {
            const desc = describeSettingsChange(item.change);
            const space = item.change.vault_name ?? (item.change.vault_id ? vaultsById.get(item.change.vault_id)?.name : null);
            const settingLocked = !!item.change.vault_id && locked.has(item.change.vault_id);
            const canUndoSetting = !isUndone && !settingLocked && item.is_latest !== false && REVERTIBLE.has(item.change.field);
            return (
              <li className={`ai-activity__row${isUndone ? ' is-undone' : ''}`} key={item.id}>
                <span className="ai-activity__badge ai-activity__badge--setting">Setting</span>
                <span className="ai-activity__main">
                  <Link className="ai-activity__link" to="/history?settings=1">
                    {desc.what}
                    {desc.to ? `: ${desc.to}` : ''}
                  </Link>
                  <span className="ai-activity__meta">
                    {space ? `${space} · ` : ''}
                    {formatMoment(item.at)}
                  </span>
                </span>
                {isUndone ? (
                  <span className="ai-activity__undone">Undone</span>
                ) : canUndoSetting ? (
                  <button
                    type="button"
                    className="btn btn--quiet ai-activity__undo"
                    disabled={busyIds.has(item.id)}
                    aria-label={`Undo ${desc.what}`}
                    onClick={() => void undoSetting(item.id, item.change)}
                  >
                    Undo
                  </button>
                ) : null}
              </li>
            );
          }
          const isLocked = item.locked || locked.has(item.vault_id);
          const vault = vaultsById.get(item.vault_id);
          const space = vault ? resolveLockedDisplay(vault, isLocked).name : isLocked ? null : item.vault_name ?? null;
          const label = isLocked ? 'Locked entry' : item.title || 'Untitled';
          const href = isLocked ? null : item.deleted ? '/trash' : `/journal/${encodeURIComponent(item.card_id)}`;
          const change = !isLocked ? decoded.get(item.id) : undefined;
          const canUndoCard = !isUndone && !!change && canRevert(change, index.byId.get(item.card_id), 'undo');
          return (
            <li className={`ai-activity__row${isUndone ? ' is-undone' : ''}`} key={item.id}>
              <span className={`ai-activity__badge ai-activity__badge--${item.action}`}>{ACTION_LABEL[item.action]}</span>
              <span className="ai-activity__main">
                {href ? (
                  <Link className="ai-activity__link" to={href}>
                    {label}
                  </Link>
                ) : (
                  <span className="ai-activity__title">{label}</span>
                )}
                <span className="ai-activity__meta">
                  {space ? `${space} · ` : ''}
                  {formatMoment(item.at)}
                </span>
              </span>
              {isUndone ? (
                <span className="ai-activity__undone">Undone</span>
              ) : canUndoCard && change ? (
                <button
                  type="button"
                  className="btn btn--quiet ai-activity__undo"
                  disabled={busyIds.has(item.id)}
                  aria-label={`Undo ${ACTION_LABEL[item.action].toLowerCase()} ${label}`}
                  onClick={() => void undoCard(item, change)}
                >
                  Undo
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="ai-activity__foot">
        <Link to="/history">View full history</Link>
      </div>
    </div>
  );
}
