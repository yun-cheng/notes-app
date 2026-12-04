import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import type { ChatFolder } from '../../domain/chatFolders';
import { sortVaults } from '../../domain/locks';
import { useCards } from '../../state/CardsContext';
import { Page, Section } from '../components';
import { Icon } from '../Icon';
import { NotHere } from '../NotHere';
import { useToast } from '../Toast';

/** Back to where a page was opened from, or to `fallback` when it was opened from outside the app. */
export function useLeave(fallback: string) {
  const navigate = useNavigate();
  const { key } = useLocation();
  return () => void (key === 'default' ? navigate(fallback, { replace: true }) : navigate(-1));
}

/**
 * The folders the list of spaces has as tabs, on Spaces and folders: New folder first, then each, opening its own page
 * to rename it, pick its spaces or delete it.
 */
export function FoldersList() {
  const { chatFolders } = useCards();
  return (
    <Section title="Folders">
      <div className="list">
        <Link className="row row--link row--add" to="/folders/new">
          <span className="row__icon">
            <Icon name="plus" size={18} />
          </span>
          <span className="row__body">
            <span className="row__title">New folder</span>
          </span>
        </Link>
        {chatFolders.map((f) => (
          <Link key={f.id} className="row row--link" to={`/folders/${encodeURIComponent(f.id)}`}>
            <span className="row__icon">
              <Icon name="vault" size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">{f.name}</span>
              <span className="row__preview">
                {f.vaultIds.length} {f.vaultIds.length === 1 ? 'space' : 'spaces'}
              </span>
            </span>
          </Link>
        ))}
      </div>
      <p className="prose-note">Group spaces into folders, shown as tabs above the list of spaces. Synced across all your devices.</p>
    </Section>
  );
}

/** A folder: its name and its spaces, and Delete; at `/folders/new`, a new one. Synced across the account's devices. */
export function FolderPage() {
  const { id } = useParams();
  const { vaults, locked, chatFolders, repo, engine } = useCards();
  const toast = useToast();
  const leave = useLeave('/vaults');
  const folder = id === 'new' ? null : chatFolders.find((f) => f.id === id);
  const [name, setName] = useState(folder?.name ?? '');
  const [picked, setPicked] = useState<Set<string>>(() => new Set(folder?.vaultIds ?? []));
  const visibleVaults = sortVaults(vaults).filter((v) => !(v.hidden && locked.has(v.id)));

  if (id !== 'new' && !folder) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="folder" away={{ to: '/vaults', label: 'See your spaces and folders' }} />
      </Page>
    );
  }

  const saveAll = (next: ChatFolder[], message: string) => {
    void repo
      .setChatFoldersLocal(next)
      .then(() => {
        void engine.sync();
        toast(message);
        leave();
      })
      .catch(() => toast("Couldn't save folders."));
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
    <Page title={folder ? folder.name : 'New folder'} viewOnly={false}>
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
        <Section title="Spaces in it">
          <div className="folder-vaults">
            {visibleVaults.map((v) => (
              <label key={v.id} className="check-row">
                <input type="checkbox" checked={picked.has(v.id)} onChange={() => toggle(v.id)} />
                <span>
                  {v.name}
                  {(v.members ?? 1) > 1 ? ` (${v.members} members)` : ''}
                </span>
              </label>
            ))}
          </div>
        </Section>
        <div className="folder-form__actions">
          <button type="submit" className="btn btn--primary" disabled={!name.trim() || picked.size === 0}>
            {folder ? 'Save' : 'Add folder'}
          </button>
          {folder && (
            <button type="button" className="btn btn--danger" onClick={() => saveAll(chatFolders.filter((f) => f.id !== folder.id), `Deleted “${folder.name}”`)}>
              Delete folder
            </button>
          )}
        </div>
      </form>
    </Page>
  );
}
