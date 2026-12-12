import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
import { notionBlocksToDoc, notionCardId, type PulledNotionPage } from '../domain/notionBlocks';
import { isGroupName } from '../domain/tagGroups';
import { tagNamedIn } from '../domain/tagScope';
import { inferMimeType } from '../domain/whatsappImport';
import type { JSONNode, Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { LOG_LIMIT } from '../storage/repository';
import {
  connectNotionToken,
  disconnectNotion,
  fetchNotionMediaBlob,
  fetchNotionStatus,
  pullNotionTarget,
  searchNotion,
  startNotionOAuth,
  type NotionSearchResult,
  type NotionStatus,
} from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

const NOTION_LINKS_KEY = 'notion:links';
const MAX_PULL_BATCHES = 15;

interface LinkedNotionSource {
  id: string;
  type: 'page' | 'database';
  title: string;
  vaultId: string;
  lastSyncedAt: number;
}

/**
 * Connect Notion (via OAuth or personal integration token), browse shared pages & databases, pull rich content +
 * attachments into any space, and re-sync incrementally whenever Notion updates.
 */
export function NotionConnect({ onClose }: { onClose: () => void }) {
  const { index, repo, photos, engine, accountId, vaults, locked, sharedInto } = useCards();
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

  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const linksRef = useRef<LinkedNotionSource[]>([]);

  const writableVaults = useMemo(
    () => vaults.filter((v) => !v.withheld && !locked.has(v.id) && canPostWithRole(v.role, v.chat) && !slowSecondsFor(v.role, v.chat)),
    [vaults, locked],
  );

  const closeSafe = () => {
    if (syncingId) {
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
      if (syncingId) toast('Wait for the current Notion sync to finish.');
      else onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [syncingId, onClose, toast]);

  const updateLinks = async (updater: (prev: LinkedNotionSource[]) => LinkedNotionSource[]) => {
    const next = updater(linksRef.current);
    linksRef.current = next;
    if (mountedRef.current) setLinks(next);
    await repo.setMeta(NOTION_LINKS_KEY, next);
  };

  const loadSearch = async (q = '') => {
    setSearching(true);
    try {
      const results = await searchNotion(q);
      if (mountedRef.current) setItems(results);
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not search Notion.');
    } finally {
      if (mountedRef.current) setSearching(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void repo.getMeta(NOTION_LINKS_KEY).then((kept) => {
      if (!mountedRef.current) return;
      const list = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
      linksRef.current = list;
      setLinks(list);
    });
    fetchNotionStatus()
      .then((s) => {
        if (!mountedRef.current) return;
        setStatus(s);
        if (!s.connected) return;
        setSearching(true);
        void searchNotion('')
          .then((results) => {
            if (mountedRef.current) setItems(results);
          })
          .catch((err) => {
            if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not search Notion.');
          })
          .finally(() => {
            if (mountedRef.current) setSearching(false);
          });
      })
      .catch(() => {
        if (mountedRef.current) setStatus({ connected: false, workspaceName: null, oauthEnabled: false });
      });
    return () => {
      mountedRef.current = false;
    };
  }, [repo, toast]);

  const connectWithToken = async () => {
    if (!token.trim()) return;
    setConnecting(true);
    try {
      const res = await connectNotionToken(token.trim());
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
      const { url } = await startNotionOAuth();
      window.location.href = url;
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Could not start Notion OAuth.');
        setConnecting(false);
      }
    }
  };

  const disconnect = async () => {
    try {
      await disconnectNotion();
      if (!mountedRef.current) return;
      setStatus((prev) => ({ connected: false, workspaceName: null, oauthEnabled: prev?.oauthEnabled ?? false }));
      setItems([]);
      toast('Disconnected Notion');
    } catch {
      if (mountedRef.current) toast('Could not disconnect Notion.');
    }
  };

  const syncSource = async (item: { id: string; type: 'page' | 'database'; title: string }, existingLink?: LinkedNotionSource) => {
    if (syncingId) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }

    // Never silently bypass a locked/encrypted/read-only linked space into a new unencrypted space.
    let targetVault: Vault | undefined;
    if (existingLink) {
      targetVault = writableVaults.find((v) => v.id === existingLink.vaultId);
      if (!targetVault) {
        const known = vaults.find((v) => v.id === existingLink.vaultId);
        if (known) {
          toast(`Unlock “${known.name}” (or make it writable) before syncing Notion updates into it.`);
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

    setSyncingId(item.id);
    try {
      // Pull from Notion BEFORE creating any new space so errors or 0-page pulls never leave empty spaces behind.
      const pulledPages: PulledNotionPage[] = [];
      let cursor: string | undefined;
      let truncated = false;
      for (let batch = 0; batch < MAX_PULL_BATCHES; batch++) {
        const res = await pullNotionTarget(item.id, item.type, existingLink?.lastSyncedAt, cursor);
        pulledPages.push(...res.pages);
        if (!res.hasMore || !res.nextCursor) break;
        cursor = res.nextCursor;
        if (batch === MAX_PULL_BATCHES - 1) truncated = true;
      }

      if (!pulledPages.length) {
        toast(`“${item.title}” is already up to date`);
        return;
      }

      const vault = targetVault ?? (await repo.createVaultLocal(accountId, { name: item.title.slice(0, 60) || 'Notion' }));
      const vaultAuthor = authorForVault(author, vault);
      const actionId = repo.action();
      const createdTags = new Map<string, string>();
      let addedCount = 0;
      let updatedCount = 0;
      let failedCount = 0;
      let maxEdited = existingLink?.lastSyncedAt ?? 0;

      for (const page of pulledPages) {
        try {
          maxEdited = Math.max(maxEdited, page.editedAt);
          const cardId = await notionCardId(vault.id, page.id);
          const { content, media } = notionBlocksToDoc(page.blocks);

          const mediaNodes: JSONNode[] = [];
          let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
          for (const m of media) {
            const blob = await fetchNotionMediaBlob(m.url);
            if (!blob) continue;
            try {
              const mime = blob.type || inferMimeType(m.name);
              const file = new File([blob], m.name, mime ? { type: mime } : undefined);
              if (m.kind === 'photo' || m.kind === 'video') {
                const added = await photos.addBlock(m.kind, file, vault.id);
                mediaNodes.push(added.node);
                firstMedia ??= m.kind;
              } else {
                const attrs = await photos.addFile(file, vault.id);
                mediaNodes.push({ type: 'file', attrs });
                firstMedia ??= m.kind;
              }
            } catch {
              // Skip unreadable attachment without failing the page sync.
            }
          }
          const doc: JSONNode = mediaNodes.length
            ? { type: 'doc', content: [...mediaNodes, ...(content.content ?? [])] }
            : content;

          const tagIds: string[] = [];
          for (const rawTag of page.tags) {
            const tName = rawTag.trim();
            if (!tName || isGroupName(tName, index.tagGroups.groups)) continue;
            const key = `${vault.id}:${tName.toLowerCase()}`;
            let tagId = createdTags.get(key);
            if (!tagId) {
              const found = tagNamedIn(index.tags, tName, vault.id, sharedInto);
              if (found) tagId = found.id;
              else {
                repo.action({ more: actionId });
                tagId = (await repo.createTag({ title: tName, vaultId: vault.id })).id;
              }
              createdTags.set(key, tagId);
            }
            if (!tagIds.includes(tagId)) tagIds.push(tagId);
          }

          const existingCard = index.byId.get(cardId);
          repo.action({ more: actionId });
          if (existingCard && !existingCard.deleted && existingCard.type === 'note') {
            await repo.update(cardId, {
              title: page.title,
              content: doc,
              tags: tagIds,
              media: firstMedia ?? null,
            });
            updatedCount++;
          } else {
            await repo.createNote({
              id: cardId,
              title: page.title,
              content: doc,
              tags: tagIds,
              vaultId: vault.id,
              createdAt: page.createdAt,
              ...(vaultAuthor ? { author: vaultAuthor } : {}),
              ...(page.editedAt > page.createdAt ? { editedAt: page.editedAt } : {}),
              ...(firstMedia ? { media: firstMedia } : {}),
            });
            addedCount++;
          }
        } catch (err) {
          console.warn('Notion page sync skipped:', err);
          failedCount++;
        }
      }

      const nextLink: LinkedNotionSource = {
        id: item.id,
        type: item.type,
        title: item.title,
        vaultId: vault.id,
        // Only advance watermark if the full pull completed without truncation so older pages aren't skipped.
        lastSyncedAt: truncated ? (existingLink?.lastSyncedAt ?? 0) : maxEdited || Date.now(),
      };
      await updateLinks((prev) => [nextLink, ...prev.filter((l) => l.id !== item.id)]);
      void photos.upload();
      void engine.sync();

      const totalTouched = addedCount + updatedCount;
      const parts = [
        addedCount ? `${addedCount} added` : '',
        updatedCount ? `${updatedCount} updated` : '',
        failedCount ? `${failedCount} skipped` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const msg = `Synced Notion “${item.title}” (${parts})${truncated ? ' — click Sync now for more pages' : ''}`;
      if (totalTouched > 0 && totalTouched <= LOG_LIMIT) said(msg, actionId);
      else toast(msg);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Notion sync failed.');
    } finally {
      if (mountedRef.current) setSyncingId(null);
    }
  };

  const unlinkSource = async (id: string) => {
    if (syncingId) return;
    await updateLinks((prev) => prev.filter((l) => l.id !== id));
    toast('Unlinked Notion source (imported notes stay in your space)');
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
                <div className="list">
                  {links.map((l) => {
                    const targetSpace = vaults.find((v) => v.id === l.vaultId);
                    return (
                      <div key={l.id} className="row">
                        <span className="row__body">
                          <span className="row__title">{l.title}</span>
                          <span className="row__preview">
                            {targetSpace ? `In ${targetSpace.name}` : 'Space removed'}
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
                          {targetSpace && (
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
