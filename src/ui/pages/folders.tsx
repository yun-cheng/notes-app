import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import type { ChatFolder } from '../../domain/chatFolders';
import { isVaultAdmin } from '../../domain/chatSettings';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';
import { sortVaults } from '../../domain/locks';
import { useCards } from '../../state/CardsContext';
import { createFolderInviteLink, fetchFolderInviteLinks, revokeFolderInviteLink } from '../../sync/http';
import type { FolderInviteLink } from '../../sync/protocol';
import { Page, Section } from '../components';
import { Icon } from '../Icon';
import { NotHere } from '../NotHere';
import { useToast } from '../Toast';

/** Back to where a page was opened from, or to `fallback` when it was opened from outside the app. */
import { useLeave } from '../useLeave';
export { useLeave };

/**
 * The folders list body: New folder first, each to its own page (its name, its spaces, Delete), with arrows to move it
 * up or down the tabs. Shared between the segmented Spaces and folders hub and `/folders`.
 */
export function FoldersListContent() {
  const { vaults, locked, chatFolders, repo, engine } = useCards();
  // Count only spaces you can see, so a locked hidden space doesn't reveal itself through a folder's count.
  const visibleIds = new Set(vaults.filter((v) => !(v.hidden && locked.has(v.id))).map((v) => v.id));
  const toast = useToast();
  const move = (from: number, to: number) => {
    const next = [...chatFolders];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    void repo
      .setChatFoldersLocal(next)
      .then(() => void engine.sync())
      .catch(() => toast("Couldn't save folders."));
  };
  return (
    <>
      <div className="list">
        <Link className="row row--link row--add" to="/folders/new">
          <span className="row__icon">
            <Icon name="plus" size={18} />
          </span>
          <span className="row__body">
            <span className="row__title">New folder</span>
          </span>
        </Link>
        {chatFolders.map((f, i) => {
          const shownCount = f.vaultIds.filter((id) => visibleIds.has(id)).length;
          return (
          <div key={f.id} className="row folder-row">
            <Link className="folder-row__open" to={`/folders/${encodeURIComponent(f.id)}`}>
              <span className="row__icon">
                <Icon name="list" size={18} />
              </span>
              <span className="row__body">
                <span className="row__title">{f.name}</span>
                <span className="row__preview">
                  {shownCount} {shownCount === 1 ? 'space' : 'spaces'}
                </span>
              </span>
            </Link>
            <button type="button" className="icon-btn" aria-label={`Move ${f.name} up`} title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>
              <Icon name="up" size={16} />
            </button>
            <button type="button" className="icon-btn" aria-label={`Move ${f.name} down`} title="Move down" disabled={i === chatFolders.length - 1} onClick={() => move(i, i + 1)}>
              <Icon name="down" size={16} />
            </button>
          </div>
          );
        })}
      </div>
      <p className="prose-note">Group spaces into folder tabs shown above your spaces list. Synced across devices.</p>
    </>
  );
}

/** Standalone `/folders` page wrapper around `FoldersListContent`. */
export function FoldersPage() {
  return (
    <Page title="Folders" up="/vaults" viewOnly={false}>
      <FoldersListContent />
    </Page>
  );
}

/** A folder: its name and its spaces, and Delete; at `/folders/new`, a new one. Synced across the account's devices. */
export function FolderPage() {
  const { id } = useParams();
  const { vaults, locked, chatFolders, repo, engine } = useCards();
  const toast = useToast();
  const leave = useLeave('/folders');
  const folder = id === 'new' ? null : chatFolders.find((f) => f.id === id);
  const [name, setName] = useState(folder?.name ?? '');
  const [picked, setPicked] = useState<Set<string>>(() => new Set(folder?.vaultIds ?? []));
  const [inAtOpen, setInAtOpen] = useState<Set<string>>(() => new Set(folder?.vaultIds ?? []));
  const [query, setQuery] = useState('');
  const [shareRole, setShareRole] = useState<'editor' | 'viewer'>('editor');
  const [folderLinks, setFolderLinks] = useState<FolderInviteLink[]>([]);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [revokingTokens, setRevokingTokens] = useState<Set<string>>(() => new Set());
  const syncedKeyRef = useRef<string | null>(folder ? folder.id : id === 'new' ? 'new' : null);

  // Sync local form fields when `chatFolders` hydrates asynchronously on reload or when navigating `/folders/f-1` -> `/folders/f-2`.
  useEffect(() => {
    const nextKey = id === 'new' ? 'new' : (folder?.id ?? null);
    if (nextKey === syncedKeyRef.current) return;
    syncedKeyRef.current = nextKey;
    setName(folder?.name ?? '');
    setPicked(new Set(folder?.vaultIds ?? []));
    setInAtOpen(new Set(folder?.vaultIds ?? []));
    setQuery('');
    setFolderLinks([]);
  }, [id, folder?.id, folder?.name, folder?.vaultIds]);

  useEffect(() => {
    if (!folder) return;
    let alive = true;
    fetchFolderInviteLinks()
      .then((links) => {
        if (alive) setFolderLinks(links);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [folder?.id]);
  const words = query.trim().toLowerCase();
  const visibleVaults = sortVaults(vaults)
    .filter((v) => !(v.hidden && locked.has(v.id)))
    .sort((a, b) => Number(inAtOpen.has(b.id)) - Number(inAtOpen.has(a.id)));
  const found = words
    ? visibleVaults.filter((v) => resolveLockedDisplay(v, locked.has(v.id)).name.toLowerCase().includes(words))
    : visibleVaults;

  if (id !== 'new' && !folder) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="folder" away={{ to: '/folders', label: 'See your folders' }} />
      </Page>
    );
  }

  const saveAll = (next: ChatFolder[], message: string) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    void repo
      .setChatFoldersLocal(next)
      .then(() => {
        void engine.sync();
        toast(message);
        leave();
      })
      .catch(() => {
        savingRef.current = false;
        setSaving(false);
        toast("Couldn't save folders.");
      });
  };

  const toggle = (vaultId: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(vaultId)) next.delete(vaultId);
      else next.add(vaultId);
      return next;
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean || !picked.size) return;
    const vaultIds = [...picked];
    if (folder) saveAll(chatFolders.map((f) => (f.id === folder.id ? { ...f, name: clean, vaultIds } : f)), `Updated “${clean}”`);
    else saveAll([...chatFolders, { id: `f-${crypto.randomUUID().slice(0, 8)}`, name: clean, vaultIds }], `Created folder “${clean}”`);
  };

  return (
    <Page title={folder ? folder.name : 'New folder'} up="/folders" viewOnly={false}>
      <form className="folder-dialog" onSubmit={submit}>
        <input
          className="text-input"
          value={name}
          placeholder="Folder name (e.g. Work, Family)…"
          aria-label="Folder name"
          maxLength={40}
          autoFocus={!folder}
          onChange={(e) => setName(e.target.value)}
        />
        <Section title={`Spaces in it (${visibleVaults.filter((v) => picked.has(v.id)).length})`}>
          <input className="text-input list-search" type="search" value={query} placeholder="Search spaces" aria-label="Search spaces" onChange={(e) => setQuery(e.target.value)} />
          <div className="folder-vaults">
            {words && !found.length && <p className="prose-note">No space is called that.</p>}
            {found.map((v) => {
              const display = resolveLockedDisplay(v, locked.has(v.id));
              return (
                <label key={v.id} className="check-row">
                  <input type="checkbox" checked={picked.has(v.id)} onChange={() => toggle(v.id)} />
                  <span>
                    {display.name}
                    {(v.members ?? 1) > 1 ? ` (${v.members} members)` : ''}
                  </span>
                </label>
              );
            })}
          </div>
        </Section>
        <div className="folder-form__actions">
          <button type="submit" className="btn btn--primary" disabled={saving || !name.trim() || picked.size === 0}>
            {folder ? 'Save' : 'Add folder'}
          </button>
          {folder && (
            <button type="button" className="btn btn--danger" disabled={saving} onClick={() => saveAll(chatFolders.filter((f) => f.id !== folder.id), `Deleted “${folder.name}”`)}>
              Delete folder
            </button>
          )}
        </div>
      </form>
      {folder && (() => {
        const shareableIds = [...picked]
          .filter((vid) => {
            const v = vaults.find((x) => x.id === vid);
            return (
              !!v &&
              !v.withheld &&
              isVaultAdmin(v.role) &&
              v.lock === 'none' &&
              !v.encryption &&
              !v.hidden &&
              !v.members_need_pin &&
              !v.id.startsWith('vault-') &&
              !v.id.startsWith('diary-') &&
              !v.id.startsWith('notes-') &&
              !v.id.startsWith('reports-')
            );
          })
          .slice(0, 30);
        const matchingLinks = folderLinks.filter(
          (l) => l.name.toLowerCase() === folder.name.toLowerCase() || l.vaultIds.some((id) => picked.has(id)),
        );
        const createLink = async () => {
          if (!shareableIds.length || sharingBusy) return;
          setSharingBusy(true);
          try {
            const res = await createFolderInviteLink({ name: name.trim() || folder.name, vaultIds: shareableIds, role: shareRole });
            setFolderLinks(res.links);
            const url = `${window.location.origin}/join-folder/${encodeURIComponent(res.link.token)}`;
            await navigator.clipboard.writeText(url).catch(() => undefined);
            toast('Shareable folder link copied');
          } catch (err) {
            toast(err instanceof Error ? err.message : 'Could not create folder link');
          } finally {
            setSharingBusy(false);
          }
        };
        const revokeLink = async (token: string) => {
          if (revokingTokens.has(token)) return;
          setRevokingTokens((prev) => new Set(prev).add(token));
          try {
            setFolderLinks(await revokeFolderInviteLink(token));
            toast('Folder link revoked');
          } catch {
            toast('Could not revoke folder link');
          } finally {
            setRevokingTokens((prev) => {
              const next = new Set(prev);
              next.delete(token);
              return next;
            });
          }
        };
        return (
          <Section title="Share folder">
            <p className="prose-note">
              Create one invite link that adds people to all {shareableIds.length} shareable {shareableIds.length === 1 ? 'space' : 'spaces'} in this folder and groups them into a matching sidebar folder tab.
              {shareableIds.length < picked.size ? ' Encrypted, hidden, or non-admin spaces are skipped.' : ''}
            </p>
            <div className="folder-share__controls">
              <select aria-label="Role for people joining" value={shareRole} onChange={(e) => setShareRole(e.target.value as 'editor' | 'viewer')}>
                <option value="editor">Can edit</option>
                <option value="viewer">Can view &amp; comment</option>
              </select>
              <button type="button" className="btn" disabled={!shareableIds.length || sharingBusy} onClick={() => void createLink()}>
                <Icon name="link" size={14} />
                <span>{sharingBusy ? 'Creating…' : 'Create & copy link'}</span>
              </button>
            </div>
            {matchingLinks.length > 0 && (
              <div className="list folder-share__links">
                {matchingLinks.map((l) => {
                  const url = `${window.location.origin}/join-folder/${encodeURIComponent(l.token)}`;
                  return (
                    <div key={l.token} className="row folder-share__link-row">
                      <span className="row__body">
                        <span className="row__title">
                          {l.vaultIds.length} {l.vaultIds.length === 1 ? 'space' : 'spaces'} · {l.role === 'editor' ? 'Can edit' : 'Can view'}
                        </span>
                        <span className="row__preview">
                          Used {l.uses}{l.maxUses ? `/${l.maxUses}` : ''} {l.uses === 1 ? 'time' : 'times'}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn--quiet"
                        onClick={() =>
                          void navigator.clipboard
                            .writeText(url)
                            .then(() => toast('Link copied'))
                            .catch(() => toast("Couldn't copy link."))
                        }
                      >
                        Copy
                      </button>
                      <button type="button" className="btn btn--quiet" disabled={revokingTokens.has(l.token)} onClick={() => void revokeLink(l.token)}>
                        Revoke
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </Section>
        );
      })()}
    </Page>
  );
}
