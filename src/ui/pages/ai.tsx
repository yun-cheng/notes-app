import { useEffect, useState } from 'react';
import { askedScope } from '../../domain/aiScope';
import { changeTitle, describeChange, syncedChange, versionEntry, type Change } from '../../domain/changes';
import { formatMoment } from '../../domain/dates';
import { count as plural } from '../../domain/plural';
import { describeSettingsChange, REVERTIBLE, type SettingsChange } from '../../domain/settingsChanges';
import type { AiAccess, Vault } from '../../domain/types';
import { Link, useLocation } from 'react-router';
import { useAccount } from '../../auth/AuthContext';
import { useCards } from '../../state/CardsContext';
import { SyncAuthExpired, SyncOffline } from '../../sync/engine';
import { answerOAuth, disconnectAiApp, fetchAiActivity, fetchAiApps, fetchOAuthClient, updateAiSettingsAllowed } from '../../sync/http';
import { AI_DEFAULT_ACCESS_KEY } from '../../storage/vaultOps';
import type { AiActivityItem, AiCardAction, AiCardActivityItem, ConnectedApp, RecentVersion } from '../../sync/protocol';
import { Empty, Section } from '../components';
import { revertSettingsChange } from '../revertSettings';
import { useToast } from '../Toast';
import { useCanRevert, useUndo } from '../useUndo';
import { AI_ACCESS_LABEL, AiAccessField } from '../AiAccessField';

export const mcpUrl = () => `${location.origin}/api/mcp`;

const vaultSummary = (vaults: Vault[]) => {
  const shown = vaults.slice(0, 5).map((v) => `${v.name} (${AI_ACCESS_LABEL[v.ai_access].toLowerCase()}${v.role && v.role !== 'owner' ? ', shared' : ''})`);
  return vaults.length > 5 ? `${shown.join(', ')} and ${vaults.length - 5} more` : shown.join(', ');
};

/**
 * The page an AI app sends the person to, to approve it once. Which vaults AI apps may reach is managed in the app
 * under Settings → Privacy and security → AI apps (default for open vaults, plus per-vault overrides).
 */
export function ConnectPage() {
  const query = new URLSearchParams(useLocation().search);
  const { vaults, locked } = useCards();
  const { account, signOut } = useAccount();
  const [client, setClient] = useState<{ name: string; redirect_host: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const params: Record<string, string> = {};
  for (const key of ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope']) {
    const value = query.get(key);
    if (value !== null) params[key] = value;
  }
  const valid = query.get('response_type') === 'code' && !!params.client_id && !!params.redirect_uri;

  useEffect(() => {
    if (!valid) return;
    fetchOAuthClient(params.client_id, params.redirect_uri).then(setClient, (err: unknown) =>
      setProblem(err instanceof SyncOffline ? 'Connect to the internet to continue.' : "This connection request isn't valid. Start again from the AI app."),
    );
    // The query string is fixed for the life of this page.
  }, [valid]);

  const answer = async (approve: boolean) => {
    setBusy(true);
    try {
      location.href = await answerOAuth(params, approve);
    } catch (err) {
      setBusy(false);
      setProblem(err instanceof SyncAuthExpired ? 'Your session ended. Sign in again, then start again from the AI app.' : "That didn't go through. Try again.");
    }
  };

  const reports = askedScope(params) === 'reports';
  const reachable = vaults.filter(
    (v) => !v.encryption && !v.withheld && v.ai_access !== 'off' && ((v.role ?? 'owner') === 'owner' || v.lock === 'none') && !(v.hidden && locked.has(v.id)),
  );

  return (
    <main className="connect">
      <div className="connect__card">
        {!valid || problem ? (
          <>
            <h1>Can't connect</h1>
            <p>{problem ?? "This link is missing details. Start again from the AI app."}</p>
            {problem?.startsWith('Your session') && (
              <button type="button" className="btn" onClick={() => void signOut()}>
                Sign in again
              </button>
            )}
            <Link className="btn" to="/today">
              Back to notes
            </Link>
          </>
        ) : !client ? (
          <p className="prose-note">Checking the request…</p>
        ) : (
          <>
            <h1>Connect {client.name}?</h1>
            <p className="prose-note">
              {client.name} ({client.redirect_host}) wants to {reports ? `read the reports people send about this app, as ${account.name}` : `use the notes of ${account.name}`}.
            </p>

            <h2>What it can reach</h2>
            {reports ? (
              <ReportsReach name={client.name} />
            ) : reachable.length ? (
              <p className="prose-note">
                Currently open to AI: {vaultSummary(reachable)}.
              </p>
            ) : (
              <p className="connect__warn">No space is open to AI yet, so {client.name} will see nothing until you turn it on.</p>
            )}
            {!reports && (
              <>
                <ul className="connect__caps">
                  <li>
                    <strong>Read</strong> notes, todos, stacks, tags, saved links, photo descriptions, and version history in open spaces.
                  </li>
                  <li>
                    <strong>Edit</strong> (in spaces set to Read and write): create or update entries, manage tags and stacks, pin items, comment, and move items to reversible Trash.
                  </li>
                  <li>
                    <strong>Never</strong> permanently delete anything, read end-to-end encrypted spaces, or change locks, sharing, or AI access.
                  </li>
                </ul>
                <p className="prose-note">
                  You can set a default for all open spaces or change individual spaces any time in{' '}
                  <Link to="/settings/privacy">Settings, Privacy and security</Link>. Private spaces default to off, and end-to-end encrypted spaces are never visible to AI. Every
                  change it makes is kept in history, marked as made by {client.name}, and can be undone.
                </p>
              </>
            )}

            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void answer(true)}>
                Allow
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => void answer(false)}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}

/** What a connection to the reports reaches, which is no notes at all. */
function ReportsReach({ name }: { name: string }) {
  return (
    <p className="prose-note">
      Only the problems and suggestions people send from the app, with their screenshots. {name} can change where each stands and answer the person in your name. It can't
      reach any notes. This works only for the account that runs the app.
    </p>
  );
}

const ACTION_LABEL: Record<AiCardAction, string> = {
  created: 'Created',
  edited: 'Edited',
  trashed: 'Trashed',
  restored: 'Restored',
};

function lastUsed(app: ConnectedApp, recentCount: number): string {
  const parts: string[] = [];
  if (app.scope === 'reports') parts.push('Reports only, no notes');
  parts.push(app.last_used_at ? `Last used ${formatMoment(app.last_used_at)}` : 'Not used yet');
  if (app.scope === 'notes' && recentCount > 0) parts.push(`${plural(recentCount, 'change')} in last 7 days`);
  return parts.join(' · ');
}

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

function AiActivityFeed({
  appName,
  vaultsById,
  locked,
  onCounts,
}: {
  appName: string;
  vaultsById: Map<string, Vault>;
  locked: ReadonlySet<string>;
  onCounts: (counts: Record<string, number>) => void;
}) {
  const { index, repo, engine, vaults, accountId } = useCards();
  const canRevert = useCanRevert();
  const { undoAction } = useUndo();
  const toast = useToast();
  const [items, setItems] = useState<AiActivityItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const [decoded, setDecoded] = useState<Map<string, Change>>(() => new Map());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [undoneIds, setUndoneIds] = useState<Set<string>>(() => new Set());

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
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [appName, round]);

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

  const undoCard = async (item: AiCardActivityItem, change: Change) => {
    setBusyId(item.id);
    try {
      const current = index.byId.get(change.cardId);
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
    } finally {
      setBusyId(null);
    }
  };

  const undoSetting = async (itemId: string, c: SettingsChange) => {
    setBusyId(itemId);
    try {
      await revertSettingsChange(c, { repo, engine, vaults, accountId });
      setUndoneIds((prev) => new Set(prev).add(itemId));
      toast('Changed back');
      reload();
    } catch {
      toast("That couldn't be changed back here. Change it in the settings it belongs to.");
    } finally {
      setBusyId(null);
    }
  };

  if (failed) {
    return (
      <div className="ai-activity">
        <p className="prose-note">Connect to the internet to see recent activity for {appName}.</p>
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
            const canUndoSetting = !isUndone && item.is_latest !== false && REVERTIBLE.has(item.change.field);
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
                    disabled={busyId === item.id}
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
          const space = item.vault_name ?? vaultsById.get(item.vault_id)?.name ?? null;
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
                  disabled={busyId === item.id}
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

/** Settings: how to connect an AI app, default & per-vault AI access, and the apps already connected. */
export function AiAppsSection() {
  const { vaults, locked, repo, engine, accountId } = useCards();
  const toast = useToast();
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [counts7d, setCounts7d] = useState<Record<string, number>>({});
  const [expandedAppId, setExpandedAppId] = useState<string | null>(null);
  const [defaultAccess, setDefaultAccess] = useState<AiAccess | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  // Whether AI apps may change settings: off unless turned on, read from the server (null until it says).
  const [settingsAllowed, setSettingsAllowed] = useState<boolean | null>(null);
  const [filter, setFilter] = useState('');
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    void repo.getMeta(AI_DEFAULT_ACCESS_KEY).then((stored) => {
      if (stored === 'off' || stored === 'read' || stored === 'write') {
        setDefaultAccess((cur) => cur ?? stored);
      }
    });
    fetchAiApps().then(
      (res) => {
        setApps(res.apps);
        setDefaultAccess(res.default_access);
        setSettingsAllowed(res.settings);
        void repo.setMeta(AI_DEFAULT_ACCESS_KEY, res.default_access);
      },
      () => setOffline(true),
    );
    // Load only lightweight 7-day counts on mount; each app's detailed activity loads when expanded.
    fetchAiActivity(undefined, 0).then(
      (res) => setCounts7d(res.counts_7d),
      () => undefined,
    );
  }, [repo]);

  const changeDefault = async (next: AiAccess) => {
    setSavingDefault(true);
    try {
      await repo.setAiDefaultLocal(accountId, next);
      setDefaultAccess(next);
      void engine.sync();
      toast('Default AI access updated');
    } catch {
      toast("That change couldn't be saved.");
    } finally {
      setSavingDefault(false);
    }
  };

  const allowSettings = async (on: boolean) => {
    setSettingsAllowed(on);
    try {
      await updateAiSettingsAllowed(on);
      toast(on ? 'AI apps may change settings' : 'AI apps may no longer change settings');
    } catch {
      setSettingsAllowed(!on);
      toast('Connect to the internet to change this.');
    }
  };

  const disconnect = async (app: ConnectedApp) => {
    try {
      await disconnectAiApp(app.id);
      setApps((list) => list?.filter((a) => a.id !== app.id) ?? null);
      toast(`Disconnected ${app.name}`);
    } catch {
      toast("Couldn't disconnect. Check your connection and try again.");
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl());
      toast('Copied');
    } catch {
      toast("Couldn't copy. Select the address and copy it yourself.");
    }
  };

  const ownedOpen = vaults.filter((v) => (v.role ?? 'owner') === 'owner' && v.lock === 'none');
  const ownedConfigurable = vaults.filter((v) => (v.role ?? 'owner') === 'owner' && !v.encryption && (v.lock === 'none' || !locked.has(v.id)));
  const shownDefault: AiAccess = defaultAccess ?? ownedOpen.find((v) => !v.ai_access_override)?.ai_access ?? 'off';
  const lockedPrivateCount = vaults.filter(
    (v) => (v.role ?? 'owner') === 'owner' && v.lock === 'pin' && !v.encryption && locked.has(v.id) && !v.hidden,
  ).length;
  const encryptedCount = vaults.filter((v) => !!v.encryption && !(v.hidden && locked.has(v.id))).length;
  const sharedOpen = vaults.filter((v) => v.role && v.role !== 'owner' && v.lock === 'none' && !v.withheld && v.ai_access !== 'off');
  const query = filter.trim().toLowerCase();
  const shownVaults = query ? ownedConfigurable.filter((v) => v.name.toLowerCase().includes(query)) : ownedConfigurable;

  const vaultsById = new Map(vaults.map((v) => [v.id, v]));

  return (
    <Section title="AI apps">
      <p className="prose-note">
        Claude and other AI apps can search, organize, and edit spaces you open to them (including reusable prompts like Daily briefing and Triage overdue, plus live read-only
        digests). Every edit is reversible in history, and AI apps can never permanently delete anything or see encrypted spaces. In Claude: Settings, Connectors, add this address:
      </p>
      <div className="lock-panel__row vault-gap">
        <input className="text-input" readOnly value={mcpUrl()} aria-label="Connector address" onFocus={(e) => e.target.select()} />
        <button type="button" className="btn" onClick={() => void copy()}>
          Copy
        </button>
      </div>

      <div className="ai-field vault-gap">
        <label className="field-row">
          Default for open spaces
          <select
            value={shownDefault}
            disabled={savingDefault}
            aria-label="Default AI access for open spaces"
            onChange={(e) => void changeDefault(e.target.value as AiAccess)}
          >
            <option value="off">Off</option>
            <option value="read">Read</option>
            <option value="write">Read and write</option>
          </select>
        </label>
        <p className="prose-note">
          Applies to every unlocked space you own, including new ones, unless you choose otherwise below. Private spaces default to off; end-to-end encrypted spaces are always off.
        </p>
      </div>

      {/* Off unless turned on (since 2026-12-05): what they may change, and what never, said where it's allowed. */}
      <div className="ai-field vault-gap">
        <label className="check-row">
          <input type="checkbox" checked={!!settingsAllowed} disabled={settingsAllowed === null} onChange={(e) => void allowSettings(e.target.checked)} />
          <span>Let AI apps change settings</span>
        </label>
        <p className="prose-note">
          In spaces they may read and write: a space’s name, description, rules and archiving (where you’re its owner or an admin), your notifications for it, and
          pinning it; your sidebar folders; and your default for shared spaces’ notifications. Never AI access, PINs, encryption, hidden spaces or people. Each change is kept in
          your <Link to="/history?settings=1">settings history</Link>, marked with the app, and can be changed back there.
        </p>
      </div>

      {ownedConfigurable.length > 0 && (
        <div className="ai-vaults vault-gap">
          {ownedConfigurable.length > 6 && (
            <input
              className="text-input ai-vaults__filter"
              value={filter}
              placeholder="Filter spaces…"
              aria-label="Filter spaces"
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
          <div className="list">
            {shownVaults.map((v) => (
              <AiAccessField key={v.id} vault={v} defaultAccess={shownDefault} compact />
            ))}
          </div>
          {query && !shownVaults.length && <p className="prose-note">No space matches "{filter}".</p>}
        </div>
      )}

      {lockedPrivateCount > 0 && (
        <p className="prose-note vault-gap">
          {plural(lockedPrivateCount, 'locked private space')} — unlock {lockedPrivateCount === 1 ? 'it' : 'them'} first to change AI access (off by default).
        </p>
      )}
      {encryptedCount > 0 && (
        <p className="prose-note vault-gap">
          {plural(encryptedCount, 'encrypted space')} {encryptedCount === 1 ? 'is' : 'are'} always off.
        </p>
      )}
      {sharedOpen.length > 0 && (
        <p className="prose-note vault-gap">
          Shared spaces open to AI (read only): {sharedOpen.map((v) => v.name).join(', ')}.
        </p>
      )}

      {offline ? (
        <Empty>Connect to the internet to see connected apps.</Empty>
      ) : apps === null ? null : apps.length ? (
        <div className="list vault-gap">
          {apps.map((app) => {
            const expanded = expandedAppId === app.id;
            return (
              <div className="ai-app-item" key={app.id}>
                <div className="row">
                  <span className="row__body">
                    <span className="row__title">{app.name}</span>
                    <span className="row__preview">{lastUsed(app, counts7d[app.name] ?? 0)}</span>
                  </span>
                  <span className="ai-app-item__actions">
                    {app.scope === 'notes' && (
                      <button
                        type="button"
                        className="btn"
                        aria-expanded={expanded}
                        onClick={() => setExpandedAppId((cur) => (cur === app.id ? null : app.id))}
                      >
                        {expanded ? 'Hide activity' : 'Activity'}
                      </button>
                    )}
                    <button type="button" className="btn" onClick={() => void disconnect(app)}>
                      Disconnect
                    </button>
                  </span>
                </div>
                {expanded && <AiActivityFeed appName={app.name} vaultsById={vaultsById} locked={locked} onCounts={setCounts7d} />}
              </div>
            );
          })}
        </div>
      ) : (
        <Empty>No AI app is connected.</Empty>
      )}
    </Section>
  );
}
