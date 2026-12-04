import { useEffect, useState, type FormEvent } from 'react';
import { useBackToClose } from './backStack';
import { createPortal } from 'react-dom';
import type { ChatFolder } from '../domain/chatFolders';
import { sortVaults } from '../domain/locks';
import { useCards } from '../state/CardsContext';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';

/**
 * Dialog for creating, editing, and deleting custom chat folders (tabs of vaults/chats).
 * Synced offline-first across all of the user's devices.
 */
export function ChatFoldersDialog({ onClose }: { onClose: () => void }) {
  const { vaults, locked, chatFolders, repo, engine } = useCards();
  const toast = useToast();
  const backdrop = useBackdropClose(onClose);
  useBackToClose(onClose);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());

  const visibleVaults = sortVaults(vaults).filter((v) => !(v.hidden && locked.has(v.id)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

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

  // Drawn on the page itself, not inside the sidebar that opens it, whose own layer would keep it under the journal.
  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog folder-dialog" role="dialog" aria-modal="true" aria-label="Folders">
        <div className="dialog__head">
          <h2>Folders</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <p className="prose-note">Group spaces into folders, shown as tabs above the list of spaces. Synced across all your devices.</p>

        {chatFolders.length > 0 && (
          <div className="folder-list">
            {chatFolders.map((f) => (
              <div key={f.id} className={`folder-list__row${editingId === f.id ? ' is-editing' : ''}`}>
                <span className="folder-list__info">
                  <span className="folder-list__name">{f.name}</span>
                  <span className="folder-list__count">
                    {f.vaultIds.length} {f.vaultIds.length === 1 ? 'vault' : 'vaults'}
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
    </div>,
    document.body,
  );
}
