import { useEffect, useState } from 'react';
import type { ChatFolder } from '../../domain/chatFolders';
import { parseVaultChatSettings } from '../../domain/chatSettings';
import { formatClock, relativeDay, toDateKey } from '../../domain/dates';
import type { NotifyMode, VaultNotify } from '../../domain/notifications';
import { describeSettingsChange, REVERTIBLE, type SettingsChange } from '../../domain/settingsChanges';
import type { AiAccess } from '../../domain/types';
import { useCards, useToday } from '../../state/CardsContext';
import { setNotifyDefaultLocal } from '../../state/notifyDefault';
import { fetchSettingsHistory, updateNotifyDefault } from '../../sync/http';
import { Empty } from '../components';
import { useToast } from '../Toast';

/**
 * What was changed in settings, newest first (since 2026-12-05): a space's (from its History) or all of this
 * account's, each with who made it, through what AI app if one, and from what to what. A plain change, as a rename
 * or a rule, can be changed back with a press, which is a change of its own; locks, encryption and people can't, as
 * each needs its own steps. Read from the server, so it needs a connection.
 */
export function SettingsHistory({ vaultId }: { vaultId?: string }) {
  const { repo, engine, vaults, accountId } = useCards();
  const today = useToday();
  const toast = useToast();
  const [changes, setChanges] = useState<SettingsChange[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    fetchSettingsHistory(vaultId).then(
      (res) => live && (setChanges(res.changes), setFailed(false)),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [vaultId, round]);

  /** Sets the setting again as it was before `c`, the way the app sets it, then reads the history again. */
  const changeBack = async (c: SettingsChange) => {
    const vault = c.vault_id ? vaults.find((v) => v.id === c.vault_id) : undefined;
    try {
      if (c.field === 'notify_default') {
        await updateNotifyDefault(c.before as NotifyMode);
        setNotifyDefaultLocal(accountId, c.before as NotifyMode);
      } else if (c.field === 'ai_default') {
        await repo.setAiDefaultLocal(accountId, c.before as AiAccess);
      } else if (c.field === 'folders') {
        await repo.setChatFoldersLocal(c.before as ChatFolder[]);
      } else if (vault) {
        const id = vault.id;
        if (c.field === 'name') await repo.updateVaultLocal(id, { name: String(c.before) });
        else if (c.field === 'ai_access') await repo.updateVaultLocal(id, { ai_access: c.before as AiAccess | 'default' });
        else if (c.field === 'notify') await repo.updateVaultLocal(id, { notify: (c.before as VaultNotify | null) ?? null });
        else if (c.field === 'pinned') await repo.updateVaultLocal(id, { pinned_at: c.before ? Date.now() : null });
        else {
          const chat = parseVaultChatSettings({ ...vault.chat, [c.field]: c.before ?? undefined });
          if (chat === undefined) throw new Error('refused');
          await repo.updateVaultLocal(id, { chat });
        }
      } else throw new Error('gone');
      await engine.sync();
      toast('Changed back');
      setRound((n) => n + 1);
    } catch {
      toast("That couldn't be changed back here. Change it in the settings it belongs to.");
    }
  };

  if (failed) return <Empty>Settings history needs a connection. Try again once online.</Empty>;
  if (!changes) return <Empty>Loading settings history…</Empty>;
  if (!changes.length) return <Empty>No settings have been changed {vaultId ? 'in this space ' : ''}yet.</Empty>;

  // By day, as the History's changes are.
  const days: { day: string; list: SettingsChange[] }[] = [];
  for (const c of changes) {
    const day = toDateKey(new Date(c.at));
    if (days.at(-1)?.day !== day) days.push({ day, list: [] });
    days.at(-1)!.list.push(c);
  }
  return (
    <div className="changes settings-changes">
      {days.map(({ day, list }) => (
        <section key={day} aria-label={relativeDay(day, today)}>
          <h2 className="changes__day">{relativeDay(day, today)}</h2>
          <ul className="settings-changes__list">
            {list.map((c) => {
              const { what, from, to } = describeSettingsChange(c);
              const who = c.actor_id === accountId ? 'You' : (c.actor_name ?? 'Someone');
              return (
                <li key={c.id} className="settings-change">
                  <div className="settings-change__body">
                    <span className="settings-change__what">
                      {what}
                      {from !== undefined && to !== undefined ? (
                        <>
                          : <s>{from}</s> → {to}
                        </>
                      ) : to !== undefined ? (
                        <>: {to}</>
                      ) : from !== undefined ? (
                        <>: {from}</>
                      ) : null}
                    </span>
                    <span className="settings-change__meta">
                      {who}
                      {c.via ? `, via ${c.via}` : ''}
                      {!vaultId && c.vault_name ? ` · ${c.vault_name}` : ''} · {formatClock(c.at)}
                    </span>
                  </div>
                  {REVERTIBLE.has(c.field) && (
                    <button type="button" className="btn btn--quiet" onClick={() => void changeBack(c)}>
                      Change back
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
