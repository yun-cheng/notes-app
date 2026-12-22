import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import type { Vault } from '../domain/types';
import {
  isNotionAutoSyncEnabled,
  loadSyncedNotionLinks,
  removeSyncedNotionLink,
  setNotionAutoSyncEnabled,
  syncNotionSource,
  type LinkedNotionSource,
} from '../integrations/notionSync';
import { useCards } from '../state/CardsContext';
import { trackEvent } from '../state/telemetry';
import { LOG_LIMIT } from '../storage/repository';
import { SyncHttpError } from '../sync/engine';
import {
  connectNotionToken,
  disconnectNotion,
  fetchNotionStatus,
  searchNotion,
  startNotionOAuth,
  type NotionSearchResult,
  type NotionStatus,
} from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

/**
 * Connect Notion (via OAuth or personal integration token), browse shared pages & databases, pull rich content +
 * attachments into any space, and re-sync incrementally across devices whenever Notion updates.
 */
export function NotionConnect({ onClose }: { onClose: () => void }) {
  const { index, repo, photos, engine, accountId, vaults, locked, keyring, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [status, setStatus] = useState<NotionStatus | null>(null);
  const [token, setToken] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<NotionSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [links, setLinks] = useState<LinkedNotionSource[]>([]);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [destVaultId, setDestVaultId] = useState<string>('__new__');
  const [autoSync, setAutoSync] = useState<boolean>(() => isNotionAutoSyncEnabled());

  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const searchGenRef = useRef(0);
  const busyRef = useRef(false);
  const vaultStateRef = useRef({ vaults, locked, keyring, accountId });
  vaultStateRef.current = { vaults, locked, keyring, accountId };
  const isVaultOpen = (vaultId: string) => {
    const cur = vaultStateRef.current;
    const v = cur.vaults.find((x) => x.id === vaultId);
    return !!v && !v.withheld && !cur.locked.has(vaultId) && (!v.encryption || !!cur.keyring.key(vaultId));
  };

  const writableVaults = useMemo(
    () =>
      vaults.filter(
        (v) =>
          !v.withheld &&
          !locked.has(v.id) &&
          (!v.encryption || !!keyring.key(v.id)) &&
          !isFeedSpace(v) &&
          canPostWithRole(v.role, v.chat) &&
          !slowSecondsFor(v.role, v.chat),
      ),
    [vaults, locked, keyring],
  );

  useEffect(() => {
    if (destVaultId !== '__new__' && !writableVaults.some((v) => v.id === destVaultId)) {
      setDestVaultId('__new__');
    }
  }, [destVaultId, writableVaults]);

  const closeSafe = () => {
    if (busyRef.current || syncingId) {
      toast('Wait for the current Notion sync to finish.');
      return;
    }
    onClose();
  };
  const backdrop = useBackdropClose(closeSafe);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (busyRef.current || syncingId) toast('Wait for the current Notion sync to finish.');
      else onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [syncingId, onClose, toast]);

  const handleRevokedIf409 = (err: unknown) => {
    if (err instanceof SyncHttpError && err.status === 409 && mountedRef.current) {
      setStatus((prev) => ({ connected: false, workspaceName: null, oauthEnabled: prev?.oauthEnabled ?? false }));
      setItems([]);
    }
  };

  const loadSearch = async (q = '') => {
    const gen = ++searchGenRef.current;
    setSearching(true);
    try {
      const results = await searchNotion(q, accountId);
      if (mountedRef.current && searchGenRef.current === gen) setItems(results);
    } catch (err) {
      handleRevokedIf409(err);
      if (mountedRef.current && searchGenRef.current === gen) toast(err instanceof Error ? err.message : 'Could not search Notion.');
    } finally {
      if (mountedRef.current && searchGenRef.current === gen) setSearching(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    let alive = true;
    void loadSyncedNotionLinks(repo, { accountId, isCancelled: () => !alive })
      .then((list) => {
        if (alive) setLinks(list);
      })
      .catch(() => {
        if (alive) setLinks([]);
      });
    fetchNotionStatus(accountId)
      .then((s) => {
        if (!alive) return;
        setStatus(s);
        if (!s.connected) return;
        const gen = ++searchGenRef.current;
        setSearching(true);
        void searchNotion('', accountId)
          .then((results) => {
            if (alive && searchGenRef.current === gen) setItems(results);
          })
          .catch((err) => {
            if (!alive || searchGenRef.current !== gen) return;
            if (err instanceof SyncHttpError && err.status === 409) {
              setStatus((prev) => ({ connected: false, workspaceName: null, oauthEnabled: prev?.oauthEnabled ?? false }));
              setItems([]);
            }
            toast(err instanceof Error ? err.message : 'Could not search Notion.');
          })
          .finally(() => {
            if (alive && searchGenRef.current === gen) setSearching(false);
          });
      })
      .catch(() => {
        if (alive) setStatus({ connected: false, workspaceName: null, oauthEnabled: false });
      });
    return () => {
      alive = false;
      mountedRef.current = false;
    };
  }, [repo, accountId, toast]);

  const connectWithToken = async () => {
    if (!token.trim()) return;
    setConnecting(true);
    try {
      const res = await connectNotionToken(token.trim(), accountId);
      trackEvent('notion_connected');
      if (!mountedRef.current) return;
      setToken('');
      setStatus((prev) => ({ connected: true, workspaceName: res.workspaceName, oauthEnabled: prev?.oauthEnabled ?? false }));
      toast(`Connected Notion (${res.workspaceName})`);
      void loadSearch('');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not connect Notion.');
    } finally {
      if (mountedRef.current) setConnecting(false);
    }
  };

  const connectWithOAuth = async () => {
    setConnecting(true);
    try {
      const { url } = await startNotionOAuth(accountId);
      trackEvent('notion_connected');
      window.location.href = url;
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Could not start Notion OAuth.');
        setConnecting(false);
      }
    }
  };

  const disconnect = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setSyncingId('disconnect');
    try {
      await disconnectNotion(accountId);
      if (!mountedRef.current) return;
      setStatus((prev) => ({ connected: false, workspaceName: null, oauthEnabled: prev?.oauthEnabled ?? false }));
      setItems([]);
      toast('Disconnected Notion');
    } catch {
      if (mountedRef.current) toast('Could not disconnect Notion.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSyncingId(null);
    }
  };

  const syncSource = async (item: { id: string; type: 'page' | 'database'; title: string }, existingLink?: LinkedNotionSource) => {
    if (busyRef.current || syncingId) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }

    // Always match an existing link by ID so clicking "Sync" on an already-linked search row respects locked spaces.
    const linked = existingLink ?? links.find((l) => l.id === item.id);

    // Never silently bypass a locked/encrypted/read-only linked space into a new unencrypted space.
    let targetVault: Vault | undefined;
    if (linked) {
      targetVault = writableVaults.find((v) => v.id === linked.vaultId);
      if (!targetVault) {
        const known = vaults.find((v) => v.id === linked.vaultId);
        if (known) {
          const isLocked = locked.has(known.id);
          const label = known.hidden && isLocked ? 'that private space' : `“${resolveLockedDisplay(known, isLocked).name}”`;
          toast(`Unlock ${label} (or make it writable) before syncing Notion updates into it.`);
          return;
        }
      }
    } else if (destVaultId !== '__new__') {
      targetVault = writableVaults.find((v) => v.id === destVaultId);
      if (!targetVault) {
        toast('Choose an unlocked space to sync into.');
        return;
      }
    }

    busyRef.current = true;
    setSyncingId(item.id);
    try {
      const outcome = await syncNotionSource(
        {
          index,
          repo,
          photos,
          sync: () => void engine.sync(),
          accountId,
          author,
          sharedInto,
          isCancelled: () => !mountedRef.current || vaultStateRef.current.accountId !== accountId,
          isVaultOpen,
        },
        item,
        targetVault,
        linked,
      );
      if (!outcome) {
        toast(`“${item.title}” is already up to date`);
        return;
      }

      if (mountedRef.current) {
        setLinks((prev) => [outcome.nextLink, ...prev.filter((l) => l.id !== outcome.nextLink.id)]);
      }

      const totalTouched = outcome.addedCount + outcome.updatedCount;
      const parts = [
        outcome.addedCount ? `${outcome.addedCount} added` : '',
        outcome.updatedCount ? `${outcome.updatedCount} updated` : '',
        outcome.failedCount ? `${outcome.failedCount} skipped` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const msg = `Synced Notion “${item.title}” (${parts})${outcome.truncated ? ' — click Sync now for more pages' : ''}`;
      if (totalTouched > 0 && totalTouched <= LOG_LIMIT) said(msg, outcome.actionId);
      else toast(msg);
    } catch (err) {
      handleRevokedIf409(err);
      toast(err instanceof Error ? err.message : 'Notion sync failed.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSyncingId(null);
    }
  };

  const unlinkSource = async (id: string) => {
    if (busyRef.current || syncingId) return;
    busyRef.current = true;
    setSyncingId(`unlink:${id}`);
    try {
      const next = await removeSyncedNotionLink(repo, id, { accountId });
      if (mountedRef.current) setLinks(next);
      toast('Unlinked Notion source across devices (imported notes stay in your space)');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not unlink Notion source.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSyncingId(null);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label="Connect Notion" style={{ maxWidth: 520 }}>
        <div className="dialog__head">
          <h2>Notion sync</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        {!status && <p className="prose-note">Checking Notion connection…</p>}

        {status && !status.connected && (
          <div className="vault-gap">
            <p className="prose-note">
              Sync pages and databases directly from Notion, and re-sync anytime to pull updates in place.
            </p>
            {status.oauthEnabled && (
              <div className="button-row">
                <button type="button" className="btn btn--primary" disabled={connecting} onClick={() => void connectWithOAuth()}>
                  Connect with Notion
                </button>
              </div>
            )}
            <p className="prose-note">
              Create an internal integration at <strong>notion.so/my-integrations</strong>, share the pages or databases you want with it, and paste its token below:
            </p>
            <form
              className="lock-panel__row"
              onSubmit={(e) => {
                e.preventDefault();
                void connectWithToken();
              }}
            >
              <input
                type="password"
                className="text-input"
                placeholder="ntn_… or secret_…"
                aria-label="Notion integration token"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
              <button type="submit" className="btn btn--primary" disabled={connecting || token.trim().length < 10}>
                {connecting ? 'Connecting…' : 'Connect'}
              </button>
            </form>
          </div>
        )}

        {status?.connected && (
          <div className="vault-gap">
            <div className="integration-bar">
              <span className="prose-note" style={{ margin: 0 }}>
                Connected to <strong>{status.workspaceName || 'Notion'}</strong>
              </span>
              <button type="button" className="btn btn--quiet" disabled={syncingId !== null} onClick={() => void disconnect()}>
                Disconnect
              </button>
            </div>

            {links.length > 0 && (
              <div className="vault-gap">
                <span className="field-row__label">Synced from Notion</span>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={autoSync}
                    onChange={(e) => {
                      setAutoSync(e.target.checked);
                      setNotionAutoSyncEnabled(e.target.checked);
                    }}
                  />
                  <span>Auto-sync updates in the background (desktop takes priority)</span>
                </label>
                <div className="list">
                  {links.map((l) => {
                    const targetSpace = vaults.find((v) => v.id === l.vaultId);
                    const spaceLocked = !!targetSpace && locked.has(targetSpace.id);
                    const spaceLabel = targetSpace
                      ? targetSpace.hidden && spaceLocked
                        ? 'Private space'
                        : resolveLockedDisplay(targetSpace, spaceLocked).name
                      : '';
                    return (
                      <div key={l.id} className="row">
                        <span className="row__body">
                          <span className="row__title">{l.title}</span>
                          <span className="row__preview">
                            {targetSpace ? `In ${spaceLabel}` : 'Space removed'}
                            {l.lastSyncedAt ? ` · Last synced ${new Date(l.lastSyncedAt).toLocaleDateString()}` : ''}
                          </span>
                        </span>
                        <div className="button-row">
                          <button
                            type="button"
                            className="btn"
                            disabled={syncingId !== null}
                            onClick={() => void syncSource({ id: l.id, type: l.type, title: l.title }, l)}
                          >
                            {syncingId === l.id ? 'Syncing…' : 'Sync now'}
                          </button>
                          {targetSpace && !spaceLocked && (
                            <button
                              type="button"
                              className="btn btn--quiet"
                              disabled={syncingId !== null}
                              onClick={() => {
                                onClose();
                                void navigate(spacePath(targetSpace));
                              }}
                            >
                              Open
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon-btn"
                            disabled={syncingId !== null}
                            aria-label={`Unlink ${l.title}`}
                            title="Unlink"
                            onClick={() => void unlinkSource(l.id)}
                          >
                            <Icon name="close" size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <label className="field-row">
              <span className="field-row__label">Sync new items into</span>
              <select value={destVaultId} onChange={(e) => setDestVaultId(e.target.value)}>
                <option value="__new__">New space per page / database</option>
                {writableVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>

            <form
              className="lock-panel__row"
              onSubmit={(e) => {
                e.preventDefault();
                void loadSearch(query);
              }}
            >
              <input
                type="search"
                className="text-input"
                placeholder="Search shared Notion pages & databases…"
                aria-label="Search Notion"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button type="submit" className="btn" disabled={searching}>
                {searching ? 'Searching…' : 'Search'}
              </button>
            </form>

            <div className="list" style={{ maxHeight: 240, overflowY: 'auto' }}>
              {items.map((item) => (
                <div key={item.id} className="row">
                  <span className="row__icon">{item.icon || <Icon name={item.type === 'database' ? 'board' : 'notes'} size={18} />}</span>
                  <span className="row__body">
                    <span className="row__title">{item.title}</span>
                    <span className="row__preview">
                      {item.type === 'database' ? 'Database' : 'Page'} · Edited {new Date(item.editedAt).toLocaleDateString()}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn"
                    disabled={syncingId !== null}
                    onClick={() => void syncSource(item)}
                  >
                    {syncingId === item.id ? 'Syncing…' : 'Sync'}
                  </button>
                </div>
              ))}
              {!searching && items.length === 0 && (
                <p className="prose-note">
                  No shared pages found. In Notion, open a page or database → <strong>⋯ → Connections</strong> and add your integration.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
