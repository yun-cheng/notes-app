import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  BUILTIN_ALL,
  BUILTIN_PERSONAL,
  BUILTIN_SHARED,
  filterVaultsByFolder,
  type ChatFolder,
} from '../domain/chatFolders';
import type { Vault } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import { SpaceAvatar } from './Avatar';
import { useBackToClose } from './backStack';
import { composing } from './composing';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { forwardSpaceIcon } from './forwardEntry';
import { Icon } from './Icon';

export interface SpacePickerFolderTab {
  id: string;
  label: string;
  count: number;
}

/** Builds visible folder tabs for a list of destination spaces, hiding built-in/custom folders with 0 matching spaces. */
export function buildSpacePickerFolders(
  destinations: readonly Vault[],
  folders: readonly ChatFolder[],
): SpacePickerFolderTab[] {
  const tabs: SpacePickerFolderTab[] = [{ id: BUILTIN_ALL, label: 'All', count: destinations.length }];
  const sharedCount = filterVaultsByFolder(destinations, BUILTIN_SHARED, folders).length;
  const personalCount = filterVaultsByFolder(destinations, BUILTIN_PERSONAL, folders).length;
  if (sharedCount > 0 && personalCount > 0) {
    tabs.push({ id: BUILTIN_SHARED, label: 'Shared', count: sharedCount });
    tabs.push({ id: BUILTIN_PERSONAL, label: 'Personal', count: personalCount });
  }
  for (const f of folders) {
    const count = filterVaultsByFolder(destinations, f.id, folders).length;
    if (count > 0) tabs.push({ id: f.id, label: f.name, count });
  }
  return tabs;
}

/** Filters destination spaces by active folder tab and search query, keeping pinned spaces first. */
export function filterSpacePickerDestinations(
  destinations: readonly Vault[],
  folderId: string,
  folders: readonly ChatFolder[],
  query: string,
): Vault[] {
  const inFolder = folderId === BUILTIN_ALL ? [...destinations] : filterVaultsByFolder(destinations, folderId, folders);
  const q = query.trim().toLowerCase();
  const matched = q ? inFolder.filter((v) => v.name.toLowerCase().includes(q)) : inFolder;
  return matched.sort((a, b) => {
    const aPin = a.pinned_at && a.pinned_at > 0 ? a.pinned_at : 0;
    const bPin = b.pinned_at && b.pinned_at > 0 ? b.pinned_at : 0;
    if (aPin !== bPin) return bPin - aPin;
    return 0;
  });
}

export function spaceMetaSummary(dest: Vault): string {
  const parts: string[] = [];
  if (dest.pinned_at && dest.pinned_at > 0) parts.push('Pinned');
  if ((dest.members ?? 1) > 1) parts.push(`Shared · ${dest.members} members`);
  else parts.push('Personal');
  if (dest.encryption) parts.push('Encrypted');
  return parts.join(' · ');
}

/**
 * Searchable, folder-filterable space picker dialog built for scaling to 100+ spaces
 * (used by "Save to Space" in Feed post detail).
 */
export function SpacePickerDialog({
  title = 'Save to Space',
  subtitle = 'Save an editable copy of this feed post into one of your spaces.',
  destinations,
  onPick,
  onClose,
}: {
  title?: string;
  subtitle?: string;
  destinations: readonly Vault[];
  onPick: (dest: Vault) => void;
  onClose: () => void;
}) {
  const folders = useCardsSelect((v) => v.chatFolders);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [folderId, setFolderId] = useState<string>(BUILTIN_ALL);
  const [activeIndex, setActiveIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const folderTabs = useMemo(() => buildSpacePickerFolders(destinations, folders), [destinations, folders]);
  const effectiveFolderId = folderTabs.some((t) => t.id === folderId) ? folderId : BUILTIN_ALL;
  const shown = useMemo(
    () => filterSpacePickerDestinations(destinations, effectiveFolderId, folders, query),
    [destinations, effectiveFolderId, folders, query],
  );
  const safeActiveIndex = shown.length ? Math.min(activeIndex, shown.length - 1) : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [query, effectiveFolderId]);

  useEffect(() => {
    // Auto-focus search on desktop pointers; skip on coarse touch screens so the virtual keyboard doesn't obscure the list.
    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-space-idx="${safeActiveIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [safeActiveIndex]);

  const backdrop = useBackdropClose(() => closeRef.current());
  useDialogFocus(ref, true, { initialFocus: 'container' });
  useBackToClose(() => closeRef.current());
  useEscapeToClose(() => {
    if (query) setQuery('');
    else closeRef.current();
  });

  const moveActive = (next: number) => {
    setActiveIndex(next);
    if (listRef.current && document.activeElement && listRef.current.contains(document.activeElement)) {
      listRef.current.querySelector<HTMLElement>(`[data-space-idx="${next}"]`)?.focus({ preventScroll: true });
    }
  };

  const handleKeyDown = (e: ReactKeyboardEvent) => {
    if (composing(e) || !shown.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveActive((safeActiveIndex + 1) % shown.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveActive((safeActiveIndex - 1 + shown.length) % shown.length);
    } else if (e.key === 'Home') {
      if (document.activeElement === searchRef.current && query.length > 0) return;
      e.preventDefault();
      moveActive(0);
    } else if (e.key === 'End') {
      if (document.activeElement === searchRef.current && query.length > 0) return;
      e.preventDefault();
      moveActive(shown.length - 1);
    } else if (
      e.key === 'Enter' &&
      (document.activeElement === searchRef.current || document.activeElement === ref.current)
    ) {
      const target = shown[safeActiveIndex];
      if (target) {
        e.preventDefault();
        onPick(target);
      }
    }
  };

  const countLabel =
    shown.length === destinations.length
      ? `${destinations.length}`
      : `${shown.length} / ${destinations.length}`;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div
        ref={ref}
        tabIndex={-1}
        className="dialog space-picker"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={handleKeyDown}
      >
        <div className="dialog__head space-picker__head">
          <div className="space-picker__title-group">
            <h2>{title}</h2>
            <span className="space-picker__count" aria-live="polite">
              {countLabel}
            </span>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>

        {subtitle && <p className="prose-note space-picker__sub">{subtitle}</p>}

        <div className="space-picker__search-wrap">
          <span className="space-picker__search-icon" aria-hidden="true">
            <Icon name="search" size={15} />
          </span>
          <input
            ref={searchRef}
            type="search"
            className="text-input space-picker__search"
            placeholder="Search spaces…"
            aria-label="Search spaces"
            aria-controls={listId}
            aria-activedescendant={shown[safeActiveIndex] ? `${listId}-opt-${safeActiveIndex}` : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="icon-btn space-picker__clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>

        {folderTabs.length > 1 && (
          <div className="space-picker__folders" role="tablist" aria-label="Filter spaces by folder">
            {folderTabs.map((tab) => {
              const active = tab.id === effectiveFolderId;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`space-picker__folder${active ? ' is-active' : ''}`}
                  onClick={() => {
                    setFolderId(tab.id);
                    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
                      searchRef.current?.focus({ preventScroll: true });
                    }
                  }}
                >
                  <span>{tab.label}</span>
                  <span className="space-picker__folder-count">{tab.count}</span>
                </button>
              );
            })}
          </div>
        )}

        <div ref={listRef} id={listId} className="space-picker__list" role="listbox" aria-label="Spaces">
          {shown.map((dest, idx) => {
            const isHighlighted = idx === safeActiveIndex;
            return (
              <button
                key={dest.id}
                id={`${listId}-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={isHighlighted}
                data-space-idx={idx}
                className={`space-picker__row${isHighlighted ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onFocus={() => setActiveIndex(idx)}
                onClick={() => onPick(dest)}
              >
                <span className="space-picker__avatar" aria-hidden="true">
                  <SpaceAvatar vault={dest} fallbackIcon={forwardSpaceIcon(dest)} size={30} />
                </span>
                <span className="space-picker__info">
                  <span className="space-picker__name">{dest.name}</span>
                  <span className="space-picker__meta">{spaceMetaSummary(dest)}</span>
                </span>
                <span className="space-picker__go" aria-hidden="true">
                  <Icon name="forward" size={14} />
                </span>
              </button>
            );
          })}
          {shown.length === 0 && (
            <div className="space-picker__empty">
              <p className="prose-note">
                {query.trim() ? `No spaces match “${query.trim()}”.` : 'No spaces in this folder.'}
              </p>
              {(query.trim() || effectiveFolderId !== BUILTIN_ALL) && (
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => {
                    setQuery('');
                    setFolderId(BUILTIN_ALL);
                    searchRef.current?.focus();
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
