import { useEffect, useMemo, useRef, useState } from 'react';
import { afterClosing, dismissOverlaysHere, useBackToClose } from './backStack';
import { isSpacesHomeLocation, switchToSpace } from './spaceHistory';
import { displayTitle } from '../domain/content';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { useLocation, useNavigate } from 'react-router';
import { formatTime, relativeDayInSentence } from '../domain/dates';
import { repeatLabel } from '../domain/repeat';
import { parseEntry } from '../domain/entry';
import { sortVaults } from '../domain/locks';
import { buildSearch } from '../domain/search';
import { usePhotoVision } from './photoVision';
import { CONTAINS_LABEL, SORT_LABEL, STATUS_LABEL, TYPE_LABEL, WHEN_LABEL, type Contains, type EntryType, type BaseSort, type StreamFilter, type TodoStatus } from '../domain/stream';
import type { Card } from '../domain/types';
import { isFeedCardSensitive, isFeedSpace } from '../domain/chatSettings';
import { useCards, useServices, useToday } from '../state/CardsContext';
import { useFeature } from '../state/features';
import { reportUnder } from './reportHere';
import { useNewNote } from './components';
import { LINK_STYLES, PHOTO_STYLES, RAIL_SPACINGS, setDisplayPrefs, type LinkStyle, type PhotoStyle } from './displayPrefs';
import type { RailSpacingChoice } from '../domain/rail';
import { CONTAINS_ICON, useFilterPath, useJournalFilter } from './FilterPanel';
import { Icon, type IconName } from './Icon';
import { ARCHIVE_PATH, cardPath, entryPath, FILES_PATH, historyPath, journalPath, libraryPath, LINKS_PATH, MAP_PATH, photosPath, sheetState, spacePath, TRASH_PATH } from './paths';
import { getRememberedFeedPost, isVaultJournalPath } from './feedSpaceSession';
import { MOD, REDO_KEYS } from './Shortcuts';
import { useToast } from './Toast';
import { useSaveEntries } from './useSaveEntry';
import { setViewOnly, useViewOnly } from './viewOnly';
import { setSidebarHidden, useSidebarHidden } from './sidebarState';
import { useUndo } from './useUndo';
import { useStartFromTemplate } from './useTemplates';
import { isTemplate } from '../domain/templates';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useMediaQuery, WIDE_QUERY } from './useMediaQuery';
import { composing } from './composing';

export interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon?: IconName;
  /** Extra words it matches, beyond its label and group. */
  keywords?: string;
  run: () => void;
}

const TYPE_ICON: Record<Card['type'], IconName> = { note: 'note', todo: 'todo', tag: 'tag' };
const TYPE_NAME: Record<Card['type'], string> = { note: 'Note', todo: 'Todo', tag: 'Tag' };

/** Every query word appears somewhere in the command's words. */
function matches(command: Command, words: string[]): boolean {
  const hay = `${command.label} ${command.group} ${command.keywords ?? ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Filters and ranks commands by query words, putting label matches ahead of keyword-only matches. */
export function matchCommands(commands: readonly Command[], query: string): Command[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...commands];
  const inLabel = (c: Command) => words.every((w) => c.label.toLowerCase().includes(w));
  return commands.filter((c) => matches(c, words)).sort((a, b) => Number(inLabel(b)) - Number(inLabel(a)));
}

const EMPTY_COMMANDS: Command[] = [];

/** Builds the live list of app commands shared by the Cmd+K palette and `/search`. */
export function usePaletteCommands({ onShortcuts, enabled = true }: { onShortcuts?: () => void; enabled?: boolean } = {}): Command[] {
  const { index, vaults, locked, locks } = useCards();
  const { accountId } = useServices();
  const navigate = useNavigate();
  const newNote = useNewNote();
  const { undo, redo } = useUndo();
  const current = useJournalFilter();
  const filterPath = useFilterPath();
  const viewOnly = useViewOnly();
  const sidebarHidden = useSidebarHidden();
  const startFrom = useStartFromTemplate();
  const boardsOn = useFeature('boards');
  const planningOn = useFeature('planning');
  const templatesOn = useFeature('templates');
  const hasBoard = !!current.board;
  const hasShortcuts = !!onShortcuts;
  const wide = useMediaQuery(WIDE_QUERY);

  const actionsRef = useRef({ navigate, newNote, undo, redo, current, filterPath, startFrom, onShortcuts });
  actionsRef.current = { navigate, newNote, undo, redo, current, filterPath, startFrom, onShortcuts };

  return useMemo(() => {
    if (!enabled) return EMPTY_COMMANDS;
    const go = (to: string) => () => void actionsRef.current.navigate(to);
    // A filter narrows the page it's picked on: the history, the calendar or the timeline from there (one the calendar
    // can't show goes to the journal), the journal from anywhere else.
    const narrow = (next: StreamFilter) => () => void actionsRef.current.navigate(actionsRef.current.filterPath({ ...actionsRef.current.current, ...next }));
    // A sort shows in the list, so picking one leaves the board.
    const order = (sort: StreamFilter['sort']) => () => void actionsRef.current.navigate(journalPath({ ...actionsRef.current.current, sort, board: undefined }));
    const board = (b: string | undefined) => () => void actionsRef.current.navigate(journalPath({ ...actionsRef.current.current, board: b }));

    const all: Command[] = [
      { id: 'new-note', group: 'Write', label: 'New note', icon: 'plus', keywords: 'create add', run: () => void actionsRef.current.newNote() },
      { id: 'go-journal', group: 'Go to', label: 'Journal', icon: 'notes', keywords: 'home all everything', run: go('/journal') },
      { id: 'go-history', group: 'Go to', label: 'History', icon: 'history', keywords: 'changes recent activity log undo redo', run: () => void actionsRef.current.navigate(historyPath(actionsRef.current.current)) },
      ...(planningOn
        ? [
            { id: 'go-calendar', group: 'Go to', label: 'Calendar', icon: 'calendar' as const, keywords: 'month day date', run: go('/calendar') },
            { id: 'go-timeline', group: 'Go to', label: 'Timeline', icon: 'timeline' as const, keywords: 'gantt start due span weeks plan', run: go('/timeline') },
          ]
        : []),
      { id: 'go-map', group: 'Go to', label: 'Map', icon: 'map', keywords: 'places where location world travel trips heat', run: () => void actionsRef.current.navigate(libraryPath(MAP_PATH, actionsRef.current.current)) },
      { id: 'go-photos', group: 'Go to', label: 'Photos', icon: 'image', keywords: 'pictures images gallery library album', run: () => void actionsRef.current.navigate(photosPath(actionsRef.current.current)) },
      { id: 'go-links', group: 'Go to', label: 'Links', icon: 'link', keywords: 'web pages urls addresses bookmarks sites', run: () => void actionsRef.current.navigate(libraryPath(LINKS_PATH, actionsRef.current.current)) },
      { id: 'go-files', group: 'Go to', label: 'Files', icon: 'file', keywords: 'attachments documents pdf downloads', run: () => void actionsRef.current.navigate(libraryPath(FILES_PATH, actionsRef.current.current)) },
      { id: 'go-archive', group: 'Go to', label: 'Archive', icon: 'archive', keywords: 'archived put away hidden old', run: go(ARCHIVE_PATH) },
      { id: 'go-trash', group: 'Go to', label: 'Trash', icon: 'trash', keywords: 'deleted removed restore bin', run: go(TRASH_PATH) },
      ...(templatesOn
        ? [{ id: 'go-templates', group: 'Go to', label: 'Templates', icon: 'template' as const, keywords: 'template copy reuse checklist', run: go(journalPath({ template: true })) }]
        : []),
      { id: 'go-search', group: 'Go to', label: 'Search', icon: 'search', keywords: 'find', run: go('/search') },
      { id: 'go-tags', group: 'Go to', label: 'All tags', icon: 'tag', keywords: 'labels folders', run: go('/tags') },
      { id: 'go-vaults', group: 'Go to', label: 'Spaces and folders', icon: 'lock', keywords: 'private pin members folders edit', run: go('/vaults') },
      { id: 'go-settings', group: 'Go to', label: 'Settings', icon: 'settings', keywords: 'backup export import ai photos account sign out theme text size lock notifications', run: go('/settings') },
      { id: 'undo', group: 'Edit', label: 'Undo', hint: `${MOD}Z`, icon: 'undo', keywords: 'take back revert last change', run: () => void actionsRef.current.undo() },
      { id: 'redo', group: 'Edit', label: 'Redo', hint: REDO_KEYS, icon: 'redo', keywords: 'put back again', run: () => void actionsRef.current.redo() },
      { id: 'view-only', group: 'Edit', label: viewOnly ? 'Turn off view only' : 'Turn on view only', icon: 'eye', keywords: 'read only lock editing protect', run: () => setViewOnly(!viewOnly) },
      ...(hasShortcuts ? [{ id: 'shortcuts', group: 'Help', label: 'Keyboard shortcuts', hint: '?', icon: undefined, keywords: 'keys help copy paste select', run: () => actionsRef.current.onShortcuts?.() }] : []),
      { id: 'report-bug', group: 'Help', label: 'Report a problem', hint: '!', icon: 'alert', keywords: 'bug feedback broken error wrong screenshot contact support', run: () => reportUnder('bug') },
      { id: 'report-idea', group: 'Help', label: 'Suggest something', icon: 'star', keywords: 'feature idea request feedback suggestion', run: () => reportUnder('idea') },
      { id: 'feedback', group: 'Help', label: 'Help and feedback', icon: 'comment', keywords: 'reports answers sent', run: go('/feedback') },
      { id: 'show-all', group: 'Filter', label: 'Show everything', icon: 'notes', keywords: 'clear reset all', run: () => void actionsRef.current.navigate(actionsRef.current.filterPath({ sort: actionsRef.current.current.sort })) },
    ];
    for (const type of Object.keys(TYPE_LABEL) as EntryType[]) {
      all.push({ id: `type-${type}`, group: 'Filter', label: `Show ${TYPE_LABEL[type].toLowerCase()}`, icon: type === 'stack' ? 'stack' : TYPE_ICON[type], keywords: type === 'stack' ? 'type only deck group pile' : 'type only', run: narrow({ type, status: undefined }) });
    }
    for (const status of Object.keys(STATUS_LABEL) as TodoStatus[]) {
      all.push({ id: `status-${status}`, group: 'Filter', label: `Todos: ${STATUS_LABEL[status].toLowerCase()}`, icon: 'todo', keywords: 'todo task status due', run: narrow({ status, type: undefined }) });
    }
    for (const has of Object.keys(CONTAINS_LABEL) as Contains[]) {
      all.push({ id: `has-${has}`, group: 'Filter', label: `Show entries ${CONTAINS_LABEL[has].toLowerCase()}`, icon: CONTAINS_ICON[has], keywords: 'contains holds url web pictures images videos voice audio sound files attachments documents checklist code links place location hidden', run: narrow({ has }) });
    }
    if (templatesOn) {
      for (const t of index.live) {
        if (!isTemplate(t)) continue;
        all.push({ id: `template-${t.id}`, group: 'Write', label: `New from template: ${displayTitle(t)}`, icon: 'template', keywords: 'template copy start reuse', run: () => void actionsRef.current.startFrom(t) });
      }
    }
    for (const when of Object.keys(WHEN_LABEL)) {
      all.push({ id: `when-${when}`, group: 'Filter', label: `Date: ${WHEN_LABEL[when]}`, icon: 'calendar', keywords: 'written date when day', run: narrow({ when }) });
    }
    for (const tag of index.tags) {
      const g = index.tagGroups.groupOf.get(tag.id);
      all.push({ id: `tag-${tag.id}`, group: 'Filter', label: g ? `${g.title}: ${tag.title}` : `#${tag.title}`, icon: 'tag', keywords: `tag folder #${tag.title}`, run: narrow({ tagId: tag.id }) });
    }
    for (const vault of sortVaults(vaults).filter((v) => !(v.hidden && locked.has(v.id)))) {
      const isLocked = locked.has(vault.id);
      const display = resolveLockedDisplay(vault, isLocked);
      all.push({
        id: `vault-${vault.id}`,
        group: 'Filter',
        label: `Space: ${display.name}`,
        icon: isLocked && display.showLockIcon ? 'lock' : undefined,
        keywords: 'space vault private unlock',
        run: () => {
          const pushFromMobileHome = !wide && isSpacesHomeLocation(location);
          if (!isLocked && isFeedSpace(vault) && actionsRef.current.current.vaultId !== vault.id) {
            const saved = getRememberedFeedPost(accountId, vault.id);
            const savedCard = saved ? index.byId.get(saved.cardId) : undefined;
            const savedAllowsSensitive =
              !!saved && new URLSearchParams(saved.backgroundPath.split('?')[1] ?? '').get('sensitive') === '1';
            const savedIsSensitive =
              !!savedCard && savedCard.type !== 'tag' && isFeedCardSensitive(savedCard.feed, vault.chat?.feed);
            if (
              saved &&
              isVaultJournalPath(saved.backgroundPath, vault.id) &&
              savedCard &&
              !savedCard.deleted &&
              savedCard.vaultId === vault.id &&
              (!savedIsSensitive || savedAllowsSensitive)
            ) {
              switchToSpace(actionsRef.current.navigate, {
                targetSpaceId: vault.id,
                to: entryPath(saved.cardId),
                restorePost: { cardId: saved.cardId, backgroundPath: saved.backgroundPath },
                pushFromMobileHome,
                dismissOverlays: dismissOverlaysHere,
                afterOverlayClose: afterClosing,
              });
              return;
            }
          }
          const to = isLocked ? journalPath({ vaultId: vault.id }) : spacePath(vault, actionsRef.current.current.sort);
          switchToSpace(actionsRef.current.navigate, {
            targetSpaceId: vault.id,
            to,
            pushFromMobileHome,
            dismissOverlays: dismissOverlaysHere,
            afterOverlayClose: afterClosing,
          });
        },
      });
    }
    for (const links of Object.keys(LINK_STYLES) as LinkStyle[]) {
      all.push({ id: `links-${links}`, group: 'Display', label: `Link previews: ${LINK_STYLES[links].toLowerCase()}`, icon: 'link', keywords: 'url web card preview style', run: () => setDisplayPrefs({ links }) });
    }
    for (const photos of Object.keys(PHOTO_STYLES) as PhotoStyle[]) {
      all.push({ id: `photos-${photos}`, group: 'Display', label: `Photos: ${PHOTO_STYLES[photos].toLowerCase()}`, icon: 'image', keywords: 'pictures images preview style size', run: () => setDisplayPrefs({ photos }) });
    }
    for (const rail of Object.keys(RAIL_SPACINGS) as RailSpacingChoice[]) {
      all.push({ id: `rail-${rail}`, group: 'Display', label: `Rail years: ${RAIL_SPACINGS[rail].toLowerCase()}`, keywords: 'scroll rail years spacing size near', run: () => setDisplayPrefs({ rail }) });
    }
    for (const sort of Object.keys(SORT_LABEL) as BaseSort[]) {
      all.push({ id: `sort-${sort}`, group: 'Sort', label: `Sort: ${SORT_LABEL[sort].toLowerCase()}`, icon: 'upcoming', keywords: 'order', run: order(sort) });
    }
    for (const g of index.tagGroups.groups.filter((x) => x.ordered && x.members.length)) {
      all.push({ id: `sort-group-${g.id}`, group: 'Sort', label: `Sort: by ${g.title.toLowerCase()}`, icon: 'upcoming', keywords: 'order group rank', run: order(`group:${g.id}`) });
    }
    // A phone has no sidebar.
    if (wide) {
      all.push({ id: 'view-sidebar', group: 'View', label: sidebarHidden ? 'Show sidebar' : 'Hide sidebar', icon: 'sidebar', keywords: 'sidebar panel collapse expand toggle', run: () => setSidebarHidden(!sidebarHidden) });
    }
    if (hasBoard) all.push({ id: 'view-list', group: 'View', label: 'Show as a list', icon: 'list', keywords: 'stream journal chat board off', run: board(undefined) });
    if (boardsOn) {
      all.push({ id: 'view-board-state', group: 'View', label: 'Show as a board by todo state', icon: 'board', keywords: 'board kanban columns trello open waiting done', run: board('state') });
      const boardGroups = index.tagGroups.groups.filter((g) => g.members.length);
      for (const g of boardGroups) {
        all.push({ id: `view-board-${g.id}`, group: 'View', label: `Show as a board by ${g.title.toLowerCase()}`, icon: 'board', keywords: 'board kanban columns trello', run: board(g.id) });
      }
    }
    const unlocked = vaults.filter((v) => v.lock === 'pin' && !locked.has(v.id));
    if (unlocked.length) {
      all.push({ id: 'lock-all', group: 'Spaces', label: 'Lock private spaces', icon: 'lock', keywords: 'close hide pin', run: () => locks.lockAll() });
    }
    return all;
  }, [enabled, accountId, index, vaults, locked, locks, viewOnly, sidebarHidden, boardsOn, planningOn, templatesOn, hasBoard, hasShortcuts, wide]);
}

/**
 * Cmd+K (Ctrl+K): one box for doing anything. With nothing typed it lists every action; typing narrows them,
 * offers to save the text to the journal (markers like `[]` and `#tag` work), and finds notes by their text.
 */
export function CommandPalette({ onClose, onShortcuts }: { onClose: () => void; onShortcuts: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(onClose);
  useBackToClose(onClose, true, { global: true });
  useDialogFocus(dialogRef);
  useEscapeToClose(onClose);
  const { index, vaults } = useCards();
  const vision = usePhotoVision();
  const today = useToday();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const { saveText } = useSaveEntries();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  // Built once something is typed that could find entries: opening the box for a command needn't wait for it.
  const searching = !!query.trim() && !query.trimStart().startsWith('/');
  const engine = useMemo(() => (searching ? buildSearch(index, vision) : null), [index, vision, searching]);

  const go = (to: string) => () => void navigate(to);
  const commands = usePaletteCommands({ onShortcuts });

  // A leading `/` asks for commands only: no notes, and nothing to save.
  const onlyCommands = query.trimStart().startsWith('/');
  const text = (onlyCommands ? query.trimStart().slice(1) : query).trim();
  // Text with markers (`[]`, `#tag`, `@friday`) is clearly something to write, so saving it comes first.
  // Otherwise commands come first, then notes that match, and saving the text comes last.
  const writes: Command[] = [];
  let writing = false;
  const entry = text && !onlyCommands ? parseEntry(text, today) : null;
  if (entry) {
    writing = entry.kind !== 'note' || entry.tags.length > 0 || !!entry.diary;
    const where = `${entry.kind === 'todo' ? 'as a todo' : 'as a note'}${entry.diary ? ' in the diary' : ''}`;
    const tags = entry.tags.length ? `, tagged ${entry.tags.map((t) => `#${t}`).join(' ')}` : '';
    const at = entry.dueTime ? ` at ${formatTime(entry.dueTime)}` : '';
    const repeats = entry.repeat ? `, ${repeatLabel(entry.repeat).toLowerCase()}` : '';
    const due = entry.due ? `, due ${relativeDayInSentence(entry.due, today)}${at}${repeats}` : '';
    const write = (todo: boolean) => () =>
      void saveText(text, { todo }).then((result) => {
        if (result.saved) toast(result.saved === 1 ? 'Saved to the journal' : `Saved ${result.saved} entries to the journal`, { action: { label: 'Show', run: () => void navigate('/journal') } });
        else if (result.unlock) {
          toast('Unlock the space first, then save it again.', { action: { label: 'Unlock', run: () => void navigate(journalPath({ vaultId: result.unlock })) } });
        }
      }, (err: unknown) => {
        console.error('Saving failed', err);
        toast("Couldn't save all of it. Check the journal before saving again.");
      });
    const icon: IconName = entry.kind === 'todo' ? 'todo' : entry.diary ? 'diary' : 'note';
    writes.push({ id: 'save', group: 'Write', label: `Save “${text}”`, hint: `${where}${due}${tags}`, icon, run: write(false) });
    if (entry.kind === 'note') writes.push({ id: 'save-todo', group: 'Write', label: `Add todo “${text}”`, icon: 'todo', run: write(true) });
  }

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const vaultChats = useMemo(() => new Map(vaults.map((v) => [v.id, v.chat])), [vaults]);
  const allFound = useMemo(
    () => (text && !onlyCommands ? (engine?.search(text, { vaultChats }) ?? []).filter((h) => h.card.type === 'tag' || !h.card.archived) : []),
    [engine, text, onlyCommands, vaultChats],
  );
  const found: Command[] = allFound.slice(0, 8).map((hit) => {
    const spaceName = vaultById.get(hit.card.vaultId)?.name;
    return {
      id: `card-${hit.card.id}`,
      group: 'Notes',
      label: displayTitle(hit.card),
      hint: [spaceName, TYPE_NAME[hit.card.type]].filter(Boolean).join(' · '),
      icon: TYPE_ICON[hit.card.type],
      run: () => void navigate(cardPath(hit.card), { state: sheetState(location, hit.card) }),
    };
  });
  if (text && !onlyCommands && allFound.length > 0) {
    found.push({
      id: 'search-all-results',
      group: 'Notes',
      label: `Search all results for “${text}”`,
      hint: String(allFound.length),
      icon: 'search',
      run: go(`/search?q=${encodeURIComponent(text)}`),
    });
  }
  // Commands whose name has every word come before those that match only by group or keyword.
  const matched = matchCommands(commands, text);
  const items = writing ? [...writes, ...matched, ...found] : [...matched, ...found, ...writes];

  const pick = Math.min(active, Math.max(items.length - 1, 0));
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${pick}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [pick]);

  const runItem = (item: Command | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  let lastGroup = '';
  return (
    <div className="dialog-backdrop palette-backdrop" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} className="palette" role="dialog" aria-modal="true" aria-label="Commands">
        <input
          className="palette__input"
          role="combobox"
          aria-expanded={true}
          aria-autocomplete="list"
          autoFocus
          value={query}
          placeholder="Search, write a note, or type / for commands"
          aria-label="Command"
          aria-controls="palette-list"
          aria-activedescendant={items[pick] ? `palette-${items[pick].id}` : undefined}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (composing(e)) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const step = e.key === 'ArrowDown' ? 1 : -1;
              setActive((pick + step + items.length) % Math.max(items.length, 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              runItem(items[pick]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <div className="palette__list" id="palette-list" role="listbox" ref={list}>
          {items.length === 0 && <p className="palette__empty">Nothing matches.</p>}
          {items.map((item, i) => {
            const heading = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {heading && <p className="palette__group">{heading}</p>}
                <button
                  type="button"
                  id={`palette-${item.id}`}
                  role="option"
                  aria-selected={i === pick}
                  data-index={i}
                  className={`palette__item${i === pick ? ' is-active' : ''}`}
                  onMouseMove={() => i !== pick && setActive(i)}
                  onClick={() => runItem(item)}
                >
                  {item.icon ? <Icon name={item.icon} size={18} /> : <span className="palette__pad" />}
                  <span className="palette__label">{item.label}</span>
                  {item.hint && <span className="palette__hint">{item.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <p className="palette__keys">
          <kbd>↑</kbd>
          <kbd>↓</kbd> to move, <kbd>↵</kbd> to run, <kbd>esc</kbd> to close
        </p>
      </div>
    </div>
  );
}
