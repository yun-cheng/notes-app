import { useState, type FormEvent } from 'react';
import type { ChatFolder } from '../domain/chatFolders';
import { sortVaults } from '../domain/locks';
import { useCards } from '../state/CardsContext';
import { Section } from './components';
import { useToast } from './Toast';

/**
 * The folders the list of spaces has as tabs, on the page that edits the spaces: each with Edit and Delete, and a form
 * to add one or change it. Synced offline-first across all of the account's devices.
 */
export function ChatFoldersSection() {
  const { vaults, locked, chatFolders, repo, engine } = useCards();
  const toast = useToast();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());

  const visibleVaults = sortVaults(vaults).filter((v) => !(v.hidden && locked.has(v.id)));

  const startEdit = (folder: ChatFolder) => {
    setEditingId(folder.id);
    setName(folder.name);
    setPicked(new Set(folder.vaultIds));
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setPicked(new Set());
  };

  const toggleVault = (id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const saveAll = (next: ChatFolder[], message: string) => {
    void repo
      .setChatFoldersLocal(next)
      .then(() => {
        void engine.sync();
        toast(message);
      })
      .catch(() => toast("Couldn't save folders."));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;
    const vaultIds = [...picked];
    if (editingId) {
      const next = chatFolders.map((f) => (f.id === editingId ? { ...f, name: cleanName, vaultIds } : f));
      saveAll(next, `Updated “${cleanName}”`);
    } else {
      const id = `f-${crypto.randomUUID().slice(0, 8)}`;
      saveAll([...chatFolders, { id, name: cleanName, vaultIds }], `Created folder “${cleanName}”`);
    }
    resetForm();
  };

  const remove = (folder: ChatFolder) => {
    const next = chatFolders.filter((f) => f.id !== folder.id);
    saveAll(next, `Removed “${folder.name}”`);
    if (editingId === folder.id) resetForm();
  };

  return (
    <Section title="Folders">
      <div className="folder-dialog">
        <p className="prose-note">Group spaces into folders, shown as tabs above the list of spaces. Synced across all your devices.</p>

        {chatFolders.length > 0 && (
          <div className="folder-list">
            {chatFolders.map((f) => (
              <div key={f.id} className={`folder-list__row${editingId === f.id ? ' is-editing' : ''}`}>
                <span className="folder-list__info">
                  <span className="folder-list__name">{f.name}</span>
                  <span className="folder-list__count">
                    {f.vaultIds.length} {f.vaultIds.length === 1 ? 'space' : 'spaces'}
                  </span>
                </span>
                <button type="button" className="btn btn--quiet" onClick={() => startEdit(f)}>
                  Edit
                </button>
                <button type="button" className="btn btn--quiet" onClick={() => remove(f)}>
                  Delete
                </button>
              </div>
            ))}
          </div>
        )}

        <form className="folder-form" onSubmit={submit}>
          <div className="notify-group__label">{editingId ? 'Edit folder' : 'New folder'}</div>
          <input
            className="text-input"
            value={name}
            placeholder="Folder name (e.g. Work, Family)…"
            aria-label="Folder name"
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="folder-vaults">
            {visibleVaults.map((v) => (
              <label key={v.id} className="check-row">
                <input type="checkbox" checked={picked.has(v.id)} onChange={() => toggleVault(v.id)} />
                <span>
                  {v.name}
                  {(v.members ?? 1) > 1 ? ` (${v.members} members)` : ''}
                </span>
              </label>
            ))}
          </div>
          <div className="folder-form__actions">
            <button type="submit" className="btn btn--primary" disabled={!name.trim() || picked.size === 0}>
              {editingId ? 'Save folder' : 'Add folder'}
            </button>
            {editingId && (
              <button type="button" className="btn" onClick={resetForm}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>
    </Section>
  );
}
