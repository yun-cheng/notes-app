import { Fragment, memo, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useBackToClose } from './backStack';
import { useBackdropClose } from './useBackdrop';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  BUILTIN_ALL,
  computeVaultActivity,
  filterVaultsByFolder,
  sortVaultsByActivity,
  type VaultActivity,
} from '../domain/chatFolders';
import { quickNotesId } from '../domain/access';
import { sortVaults } from '../domain/locks';
import type { CardIndex } from '../domain/cardIndex';
import type { Card, TagCard, Vault } from '../domain/types';
import { deviceTimeZone, isMutedNow } from '../domain/notifications';
import { folderTabs, pickFolder, useFolder, useFolderScope } from './folderScope';
import {
  CONTAINS_LABEL,
  contains,
  datedFilter,
  effectiveType,
  entryMatcher,
  filterParts,
  parseFilter,
  SORT_LABEL,
  sortLabel,
  STATUS_LABEL,
  TYPE_LABEL,
  whenLabel,
  type BaseSort,
  type Contains,
  type FilterPart,
  type StreamFilter,
  type StreamSort,
  type TodoStatus,
  type When,
} from '../domain/stream';
import { useCards, useCardsSelect, useServices, useToday } from '../state/CardsContext';
import { unreadBySpace, useVaultSeen } from './vaultSeen';
import { DatesDialog } from './DatesDialog';
import { colorClass } from './EntryStyle';
import { Icon, type IconName } from './Icon';
import { ARCHIVE_PATH, datedPath, FILES_PATH, historyPath, isDatedPage, isLibraryPage, journalPath, libraryFilter, libraryPath, LINKS_PATH, PHOTOS_PATH, TRASH_PATH, trashFilter, trashPath, type DatedPage, type LibraryPage } from './paths';
import { usePopover } from './usePopover';

/**
 * The filter in the address, on the pages it narrows: the journal, the Archive (the journal's archived entries),
 * the Trash, the history of changes, and the calendar and the timeline, which take the parts of it that suit todos
 * with dates. Empty on any other page.
 */
export function useJournalFilter(): StreamFilter {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const scope = useFolderScope();
  // A view across spaces keeps to the folder picked above the list of spaces, unless one space is picked.
  const within = (f: StreamFilter): StreamFilter => (scope && !f.vaultId ? { ...f, vaultIds: scope.ids } : f);
  if (isDatedPage(pathname)) return within(datedFilter(parseFilter(params)) ?? {});
  if (pathname === ARCHIVE_PATH) return within({ ...parseFilter(params), archived: true });
  if (pathname === TRASH_PATH) return within(trashFilter(parseFilter(params)));
  if (isLibraryPage(pathname)) return within(libraryFilter(parseFilter(params)));
  return pathname === '/journal' || pathname === '/history' ? within(parseFilter(params)) : {};
}

/**
 * Where a filter leads from here: the history, the Trash, the calendar or the timeline while that's the page
 * showing, otherwise the journal (the Archive, with `archived`). A filter the calendar can't show (notes, say, or when written) leads to the journal.
 */
export function useFilterPath(): (filter: StreamFilter) => string {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  if (isDatedPage(pathname)) {
    return (filter) => {
      const dated = datedFilter(filter);
      return dated ? datedPath(pathname, dated, params) : journalPath(filter);
    };
  }
  if (pathname === TRASH_PATH) return trashPath;
  // On Photos, showing only photos or only videos stays as the filter changes.
  if (isLibraryPage(pathname)) return (filter) => libraryPath(pathname, filter, params);
  return pathname === '/history' ? historyPath : journalPath;
}

const STATUSES: TodoStatus[] = ['open', 'today', 'upcoming', 'undated', 'waiting', 'done'];

/** One choice in a filter chip's menu: picking the one in use takes it off. */
interface FilterOption {
  key: string;
  label: string;
  icon?: IconName;
  next: StreamFilter;
  checked: boolean;
  /** Set apart from the choices above it by a line. */
  apart?: boolean;
}

/** Each Contains choice as its menu names it, in the menu's order. */
const CONTAINS_CHOICE: Record<Contains, string> = {
  link: 'Links',
  photo: 'Photos',
  video: 'Videos',
  audio: 'Voice and sound',
  file: 'Files',
  checklist: 'Checklists',
  code: 'Code',
  entry: 'Links to entries',
  location: 'A place',
  hidden: 'Hidden text',
};
export const CONTAINS_ICON: Record<Contains, IconName> = {
  link: 'link',
  photo: 'image',
  video: 'video',
  audio: 'mic',
  file: 'attach',
  checklist: 'checklist',
  code: 'code',
  entry: 'notes',
  location: 'location',
  hidden: 'hide',
};
const TYPE_ICON: Record<'note' | 'todo' | 'stack', IconName> = { note: 'note', todo: 'todo', stack: 'stack' };

/**
 * The date picker for a page's filter: a day's heading opens it at that day, and the filter bar's dates chip at the
 * days picked. It shows what was written on the days picked, there or in one of its quick choices (today, the past
 * week or month), or every day again.
 */
export function useDatesPicker(filter: StreamFilter): { open: (when?: When) => void; dialog: ReactNode } {
  const [from, setFrom] = useState<When | null>(null);
  const navigate = useNavigate();
  const path = useFilterPath();
  const dialog =
    from !== null ? (
      <DatesDialog
        when={from || undefined}
        filtered={!!filter.when}
        onClose={() => setFrom(null)}
        onPick={(when) => {
          setFrom(null);
          void navigate(path({ ...filter, when }), { replace: true });
        }}
      />
    ) : null;
  return { open: (when) => setFrom(when ?? ''), dialog };
}

/**
 * The filters, in the title bar's second row on the journal, the Archive and the history, each a chip naming what it
 * narrows by over a menu of its choices: the kind of entry (All entries, Notes, Todos, Stacks, or the Templates kept
 * apart from them), the todos' Status once Todos is picked, and what an entry Contains. A chip in use names its
 * choice, like "Due today", with an × that takes it off. On the history, Archived narrows it to archived entries'
 * changes (the journal's archived entries are the Archive, a page of their own). Dates are picked from a day's
 * heading (`useDatesPicker`); once picked they show here too, pressed to change them. A tag or space picked in the
 * sidebar shows here too, with its ×, and Clear all takes every filter off when there are several. The order is kept
 * throughout. On the calendar and the timeline, which show todos with dates, only Status is offered; on Photos, Links
 * and Files only what's picked elsewhere is (`libraryFilter`). `lead` goes first, a page's own switch, as Photos' All,
 * Photos and Videos.
 */
export function FilterBar({ filter, lead }: { filter: StreamFilter; lead?: ReactNode }) {
  const scope = useFolderScope();
  const { index, vaults, sharedInto, locked } = useCards();
  const today = useToday();
  const path = useFilterPath();
  const { pathname } = useLocation();
  const dates = useDatesPicker(filter);
  const dated = isDatedPage(pathname);
  const onHistory = pathname === '/history';
  // On the Archive, Archived is the page, not a filter on it.
  const onArchive = pathname === ARCHIVE_PATH;
  const onTrash = pathname === TRASH_PATH;
  // Every entry on the Photos, Links or Files page holds one, and templates aren't on it. Nor are the type and the
  // todo status: a photo, link or file isn't looked for by the kind of entry it's in.
  const onLibrary = isLibraryPage(pathname);
  const parts = filterParts(filter);
  const without = (part: FilterPart) => parts.find((p) => p.part === part)!.without;
  // A space's own journal is that space, not a filter on it: Clear all keeps to it.
  const inSpace = pathname === '/journal' && !!filter.vaultId;
  // The calendar's todos are all todos, so its status is no second chip.
  const chips = parts.filter((p) => !(dated && p.part === 'type') && !(onArchive && p.part === 'archived') && !(inSpace && p.part === 'vaultId'));
  const option = <K extends keyof StreamFilter>(key: K, value: NonNullable<StreamFilter[K]>, label: string, also: StreamFilter = {}, icon?: IconName): FilterOption => {
    const checked = filter[key] === value;
    return { key: String(value), label, icon, checked, next: { ...filter, ...also, [key]: checked ? undefined : value } };
  };

  // A todo status means todos, so the kind says Todos with it, and taking Todos off (or picking Notes) takes the status off too.
  const type = effectiveType(filter);
  // Templates are entries too, kept apart: the journal swaps to them, filtered by the rest as usual.
  const offerTemplates = !onArchive && !onTrash;
  const kinds: FilterOption[] = [
    { key: 'all', label: 'All entries', icon: 'notes', checked: !type && !filter.template, next: { ...filter, type: undefined, status: undefined, template: undefined } },
    ...(['note', 'todo', 'stack'] as const).map((t) => ({
      key: t,
      label: TYPE_LABEL[t],
      icon: TYPE_ICON[t],
      checked: type === t && !filter.template,
      next: type === t && !filter.template ? { ...filter, type: undefined, status: undefined } : { ...filter, type: t, status: t === 'todo' ? filter.status : undefined, template: undefined },
    })),
    ...(offerTemplates
      ? [{ key: 'template', label: 'Templates', icon: 'template' as const, checked: !!filter.template, apart: true, next: { ...filter, type: undefined, status: undefined, template: filter.template ? undefined : true } }]
      : []),
  ];
  const kind = filter.template ? 'Templates' : type ? TYPE_LABEL[type] : undefined;
  const tag = index.tags.find((t) => t.id === filter.tagId);
  const group = index.tagGroups.groupOf.get(filter.tagId ?? '');
  const tagTitle = group ? `${group.title}: ${tag?.title ?? 'tag'}` : (tag?.title ?? 'Tag');
  const vault = vaults.find((v) => v.id === filter.vaultId);
  // The tags on the entries the page would show with the rest of its filters (the space, the kind, Contains, the
  // dates…), worked out when the menu opens, so none of them leads to an empty page.
  const tagItems = (): PickItem[] => {
    const rest = entryMatcher({ ...filter, tagId: undefined }, today, sharedInto);
    const shownHere = (c: Card) => {
      if (c.type === 'tag' || !rest(c)) return false;
      // The history and the Trash have archived entries and templates among the rest.
      if (onHistory || onTrash) return true;
      if (!!c.archived !== !!filter.archived || !!c.template !== !!filter.template) return false;
      // The calendar and the timeline show todos with dates; Photos, Links and Files what entries hold.
      if (dated) return c.type === 'todo' && !!c.due;
      if (pathname === PHOTOS_PATH) return contains(c, 'photo') || contains(c, 'video');
      if (pathname === LINKS_PATH) return contains(c, 'link');
      if (pathname === FILES_PATH) return contains(c, 'file');
      return true;
    };
    // How many of the entries shown each tag is on: not shown, but it picks the few a section shows at first.
    const uses = new Map<string, number>();
    for (const c of onTrash ? index.trash : index.live) if (shownHere(c)) for (const t of c.tags) uses.set(t, (uses.get(t) ?? 0) + 1);
    const keep = (t: TagCard) => uses.has(t.id) || filter.tagId === t.id;
    /**
     * A section's tags, in their order, each with its place among the few shown before the section's opened: the
     * first few of an ordered group (Priority, in its order), else the most used, and the one picked whatever its use.
     */
    const section = (id: string, title: string, tags: TagCard[], ordered = false): PickItem[] => {
      const ranked = ordered ? tags : [...tags].sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0) || a.title.localeCompare(b.title));
      const top = new Map(ranked.slice(0, SECTION_SHOWS).map((t, i) => [t.id, i]));
      if (filter.tagId && !top.has(filter.tagId) && tags.some((t) => t.id === filter.tagId)) top.set(filter.tagId, SECTION_SHOWS);
      // In the same order whether the section is opened or not: the few shown first stay at its top.
      return ranked.map((t) => ({
        key: t.id,
        label: t.title,
        icon: 'tag',
        tint: colorClass(t),
        heading: { id, title },
        top: top.get(t.id),
        checked: filter.tagId === t.id,
        next: { ...filter, tagId: filter.tagId === t.id ? undefined : t.id },
      }));
    };
    const { groups, groupOf } = index.tagGroups;
    // Pinned tags first, then each group's in its order, then the rest by name.
    return [
      ...section('pinned', 'Pinned', index.pinnedTags.filter((t) => !groupOf.has(t.id) && keep(t))),
      ...groups.flatMap((g) => section(`group:${g.id}`, g.title, g.members.filter(keep), g.ordered)),
      ...section('tags', 'Tags', index.tags.filter((t) => !t.pinned && !groupOf.has(t.id) && keep(t))),
    ];
  };
  // The spaces to narrow a view across spaces to: those in the folder picked, as the list of spaces shows them.
  const spaceItems = (): PickItem[] =>
    sortVaults(vaults)
      .filter((v) => !(v.hidden && locked.has(v.id)) && (!scope || scope.ids.includes(v.id) || v.id === filter.vaultId))
      .map((v) => ({
        key: v.id,
        label: v.name,
        icon: locked.has(v.id) ? 'lock' : (v.members ?? 1) > 1 ? 'comment' : 'vault',
        checked: filter.vaultId === v.id,
        next: { ...filter, vaultId: filter.vaultId === v.id ? undefined : v.id },
      }));
  // A todo's status narrows Todos, so it's offered once Todos is picked (on the calendar, where everything is a todo, always).
  const showTodoStatus = !onLibrary && (dated || (type === 'todo' && !filter.template));

  return (
    <div className="filter-bar" role="group" aria-label="Filters">
      {lead}
      {!dated && !onLibrary && (
        <FilterMenu
          name="All entries"
          label="Kind of entry"
          value={kind}
          clear={kind ? path({ ...filter, type: undefined, status: undefined, template: undefined }) : undefined}
          options={kinds}
        />
      )}
      {showTodoStatus && (
        <FilterMenu
          name="Status"
          label="Todo status"
          value={filter.status && STATUS_LABEL[filter.status]}
          clear={filter.status ? path(without('status')) : undefined}
          // Every todo on the calendar has a date.
          options={STATUSES.filter((s) => !dated || s !== 'undated').map((s) => option('status', s, STATUS_LABEL[s], { type: 'todo' }))}
        />
      )}
      {!dated && !onLibrary && (
        <FilterMenu
          name="Contains"
          label="What it holds"
          value={filter.has && CONTAINS_LABEL[filter.has]}
          clear={filter.has ? path(without('has')) : undefined}
          options={(Object.keys(CONTAINS_CHOICE) as Contains[]).map((h) => option('has', h, CONTAINS_CHOICE[h], {}, CONTAINS_ICON[h]))}
        />
      )}
      {/* Dates are picked from a day's heading; once they are, they show here, pressed to change them. */}
      {!dated && filter.when && (
        <span className="chip filter-chip is-set">
          <button type="button" className="filter-chip__open" title="Change the dates" onClick={() => dates.open(filter.when)}>
            <Icon name="calendar" size={14} />
            <span className="filter-chip__value">{whenLabel(filter.when, today)}</span>
          </button>
          <Link replace className="filter-chip__clear" to={path(without('when'))} aria-label={`Remove filter: ${whenLabel(filter.when, today)}`} title="Show every day">
            ×
          </Link>
        </span>
      )}
      {onHistory &&
        (filter.archived ? (
          <span className="chip filter-chip is-set">
            <span className="filter-chip__value">Archived</span>
            <Link replace className="filter-chip__clear" to={path(without('archived'))} aria-label="Remove filter: Archived" title="Back to changes to entries not archived">
              ×
            </Link>
          </span>
        ) : (
          <Link replace className="chip filter-chip filter-chip--toggle" to={path({ ...filter, archived: true })} title="Show changes to archived entries instead">
            Archived
          </Link>
        ))}
      <PickMenu
        name="Tags"
        label="Tag"
        noun="tags"
        icon="tag"
        tint={tag ? colorClass(tag) : ''}
        value={filter.tagId ? tagTitle : undefined}
        clear={filter.tagId ? path(without('tagId')) : undefined}
        items={tagItems}
        empty="No entries shown here have tags."
      />
      {/* A view across spaces keeps to the folder picked above the list of spaces: said here, so nothing seems missing. */}
      {filter.vaultIds && scope && (
        <span className="chip filter-chip is-set">
          <span className="filter-chip__value">
            <Icon name="vault" size={13} />
            In {scope.folder.label}
          </span>
          <button type="button" className="filter-chip__clear" aria-label={`Show every space, not only ${scope.folder.label}`} title="Show every space" onClick={() => pickFolder(BUILTIN_ALL)}>
            ×
          </button>
        </span>
      )}
      {/* A space's own journal is that space, named in the title: only on the views across spaces is it a filter. */}
      {pathname !== '/journal' && (
        <PickMenu
          name="All spaces"
          label="Space"
          noun="spaces"
          icon={vault && (vault.members ?? 1) > 1 ? 'comment' : 'vault'}
          value={filter.vaultId ? (vault?.name ?? 'Space') : undefined}
          clear={filter.vaultId ? path(without('vaultId')) : undefined}
          items={spaceItems}
          empty="No spaces."
        />
      )}
      {chips.length > 1 && (
        <Link replace className="chip filter-chip filter-chip--clear-all" to={path({ sort: filter.sort, board: filter.board, archived: onArchive || undefined, vaultId: inSpace ? filter.vaultId : undefined })}>
          Clear all
        </Link>
      )}
      {dates.dialog}
    </div>
  );
}

let lastActivity: { args: unknown[]; activity: Map<string, VaultActivity> } | null = null;

/**
 * Each space's last message and its time, for the sidebar: a pass over every card, kept until the cards or spaces
 * change, since the sidebar asks on every redraw.
 */
function spaceActivity(
  vaults: readonly Vault[],
  index: CardIndex,
  sharedInto: ReadonlyMap<string, readonly string[]>,
  locked: ReadonlySet<string>,
  accountId: string,
): Map<string, VaultActivity> {
  const args = [vaults, index, sharedInto, locked, accountId];
  if (lastActivity && args.every((a, i) => a === lastActivity!.args[i])) return lastActivity.activity;
  const shown = sortVaults([...vaults]).filter((vault) => !(vault.hidden && locked.has(vault.id)));
  lastActivity = { args, activity: computeVaultActivity(shown, index.live, sharedInto, locked, accountId) };
  return lastActivity.activity;
}

/**
 * A filter chip: what it narrows by, or its choice once picked (with an × to take it off), over a menu of its
 * choices. The menu sits fixed, so the row's sideways scroll doesn't clip it.
 */
function FilterMenu({
  name,
  label,
  value,
  clear,
  options,
}: {
  /** What the chip says while it's not in use. */
  name: string;
  /** What it narrows by, for its menu and screen readers. */
  label: string;
  value: string | undefined;
  clear: string | undefined;
  options: FilterOption[];
}) {
  const { open, root, toggle, close, fixedStyle } = usePopover<HTMLSpanElement>();
  const navigate = useNavigate();
  const path = useFilterPath();
  return (
    <span ref={root} className={`chip filter-chip${value ? ' is-set' : ''}`}>
      <button
        type="button"
        className="filter-chip__open"
        aria-haspopup="menu"
        aria-expanded={!!open}
        aria-label={value ? `${label}: ${value}` : label}
        onClick={toggle}
        title={value ? `${label}: ${value}` : `Filter by ${label.toLowerCase()}`}
      >
        <span className="filter-chip__value">{value ?? name}</span>
        <Icon name="down" size={11} />
      </button>
      {clear && (
        <Link replace className="filter-chip__clear" to={clear} aria-label={`Remove filter: ${value}`} title="Remove this filter">
          ×
        </Link>
      )}
      {open && (
        <span className="style-menu filter-chip__menu" style={fixedStyle(220)} role="menu" aria-label={label}>
          <span className="style-menu__group">
            {options.map((o) => (
              <button
                key={o.key}
                type="button"
                role="menuitemradio"
                aria-checked={o.checked}
                className={o.apart ? 'is-apart' : undefined}
                onClick={() => {
                  close();
                  void navigate(path(o.next), { replace: true });
                }}
              >
                {o.icon && <Icon name={o.icon} size={14} />}
                {o.label}
              </button>
            ))}
          </span>
        </span>
      )}
    </span>
  );
}

/** One choice in a menu with a search (`PickMenu`): a tag or a space. */
interface PickItem {
  key: string;
  label: string;
  icon: IconName;
  tint?: string;
  /** The section it's listed under, when the choices come in groups: its ID and the title over it. */
  heading?: { id: string; title: string };
  /**
   * Its place among the few its section shows before it's opened (`SECTION_SHOWS`), most used first; unset for the
   * rest, which show once the section is opened or searched.
   */
  top?: number;
  checked: boolean;
  next: StreamFilter;
}

/** From this many choices, the menu has a search at its top. */
const SEARCH_FROM = 8;
/** How many of a section's choices the menu shows before the section is opened. */
const SECTION_SHOWS = 5;

/** Choices in a row with the same heading, as a section of the menu. */
function sections(items: PickItem[]): { id: string; title?: string; items: PickItem[] }[] {
  const out: { id: string; title?: string; items: PickItem[] }[] = [];
  for (const item of items) {
    const id = item.heading?.id ?? '';
    const last = out.at(-1);
    if (last && last.id === id) last.items.push(item);
    else out.push({ id, title: item.heading?.title, items: [item] });
  }
  return out;
}

/**
 * A filter chip over a long list, like the tags or the spaces: a search at the top once there are many, and the
 * choices under their headings (managing them is Settings' job, not a filter's). A section with many choices, like a tag group with
 * hundreds of tags, shows its few most used, and its heading opens it: the whole section, in the same
 * order, under the same search (now within it), with a way back. Escape or back leaves the section before the menu.
 * On a computer it's a menu under the chip; on a phone, a sheet from the foot of the screen, with room for a long
 * list. The choices are worked out only while it's open (`items`), as it reads every entry.
 */
function PickMenu({
  name,
  label,
  noun,
  icon,
  tint = '',
  value,
  clear,
  items,
  empty,
}: {
  /** What the chip says while it's not in use. */
  name: string;
  /** What it narrows by, for its menu and screen readers. */
  label: string;
  /** What the search looks for, plural. */
  noun: string;
  icon: IconName;
  tint?: string;
  value: string | undefined;
  clear: string | undefined;
  items: () => PickItem[];
  empty: string;
}) {
  const [query, setQuery] = useState('');
  // The section opened from its See all, or none for the whole menu.
  const [opened, setOpened] = useState<{ id: string; title: string } | null>(null);
  const leaveSection = () => {
    setOpened(null);
    setQuery('');
  };
  // A computer's menu under the chip, whose Escape leaves an opened section first.
  const popover = usePopover<HTMLSpanElement>(() => {
    if (!openedRef.current) return false;
    leaveSection();
    return true;
  });
  const openedRef = useRef(opened);
  openedRef.current = opened;
  // A phone's sheet.
  const [sheet, setSheet] = useState(false);
  const shown = !!popover.open || sheet;
  const close = () => {
    popover.close();
    setSheet(false);
    leaveSection();
  };
  // On a phone, back leaves an opened section before it closes the sheet or menu.
  useBackToClose(leaveSection, shown && !!opened);
  const navigate = useNavigate();
  const path = useFilterPath();

  const all = shown ? items() : [];
  const among = opened ? all.filter((i) => i.heading?.id === opened.id) : all;
  const words = query.trim().toLowerCase();
  const found = words ? among.filter((i) => i.label.toLowerCase().includes(words)) : among;
  // The whole menu shows each section's few most used; a search or an opened section shows them all.
  const brief = !words && !opened;
  const groups = sections(found).map((g) => ({
    ...g,
    total: g.items.length,
    items: brief && g.items.some((i) => i.top !== undefined) ? g.items.filter((i) => i.top !== undefined) : g.items,
  }));

  const pick = (o: PickItem) => (
    <button
      key={o.key}
      type="button"
      role="menuitemradio"
      aria-checked={o.checked}
      className={o.tint || undefined}
      onClick={() => {
        close();
        void navigate(path(o.next), { replace: true });
      }}
    >
      <Icon name={o.icon} size={14} />
      <span className="pick-menu__name">{o.label}</span>
    </button>
  );

  const body = (
    <>
      {/* At the top, in the whole menu and in a section opened from it alike. */}
      {all.length >= SEARCH_FROM && (
        <input
          // A fresh field for each section, so the one opened takes the typing.
          key={opened?.id ?? ''}
          className="pick-menu__search"
          type="search"
          placeholder={opened ? `Search ${opened.title}` : `Search ${noun}`}
          aria-label={opened ? `Search ${opened.title}` : `Search ${noun}`}
          value={query}
          // With a mouse, typing goes straight to it; on a phone the keyboard waits for a tap.
          autoFocus={window.matchMedia('(pointer: fine)').matches}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {opened && (
        <button type="button" className="pick-menu__back" onClick={leaveSection}>
          <Icon name="left" size={14} />
          <span>{opened.title}</span>
        </button>
      )}
      <span className="style-menu__group pick-menu__list">
        {groups.map((g) => (
          <Fragment key={g.id}>
            {!opened &&
              g.title &&
              (brief && g.total > g.items.length ? (
                // A section with more than it shows: its whole heading opens it, saying how many it holds.
                <span className="style-menu__label pick-menu__head">
                  <button
                    type="button"
                    className="pick-menu__open"
                    aria-label={`See all ${g.total} in ${g.title}`}
                    title={`See all ${g.total}`}
                    onClick={() => {
                      setOpened({ id: g.id, title: g.title! });
                      setQuery('');
                    }}
                  >
                    <span>{g.title}</span>
                    <span className="pick-menu__total">
                      {g.total}
                      <Icon name="right" size={12} />
                    </span>
                  </button>
                </span>
              ) : (
                <span className="style-menu__label pick-menu__head">{g.title}</span>
              ))}
            {g.items.map(pick)}
          </Fragment>
        ))}
        {!found.length && <span className="style-menu__note">{words ? `No ${noun} match “${query.trim()}”.` : empty}</span>}
      </span>
    </>
  );

  return (
    <span ref={popover.root} className={`chip filter-chip${value ? ` is-set${tint}` : ''}`}>
      <button
        type="button"
        className="filter-chip__open"
        aria-haspopup="menu"
        aria-expanded={shown}
        aria-label={value ? `${label}: ${value}` : label}
        onClick={(e) => {
          leaveSection();
          if (window.matchMedia(PHONE).matches) setSheet(true);
          else popover.toggle(e);
        }}
        title={value ? `${label}: ${value}` : `Filter by ${label.toLowerCase()}`}
      >
        {value && <Icon name={icon} size={13} />}
        <span className="filter-chip__value">{value ?? name}</span>
        <Icon name="down" size={11} />
      </button>
      {clear && (
        <Link replace className="filter-chip__clear" to={clear} aria-label={`Remove filter: ${value}`} title="Remove this filter">
          ×
        </Link>
      )}
      {popover.open && (
        <span className="style-menu filter-chip__menu pick-menu" style={popover.fixedStyle(260)} role="menu" aria-label={label}>
          {body}
        </span>
      )}
      {sheet && (
        <PickSheet title={noun[0].toUpperCase() + noun.slice(1)} label={label} onClose={close} onEscape={() => (openedRef.current ? leaveSection() : close())}>
          {body}
        </PickSheet>
      )}
    </span>
  );
}

/** Where a filter's long menu opens as a sheet instead: a phone's width, as the app lays out for one. */
const PHONE = '(max-width: 859px)';

/** A phone's sheet for `PickMenu`, from the foot of the screen: back, Escape or a press outside closes it. */
function PickSheet({ title, label, onClose, onEscape, children }: { title: string; label: string; onClose: () => void; onEscape: () => void; children: ReactNode }) {
  useBackToClose(onClose);
  const backdrop = useBackdropClose(onClose);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      escape.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog filter-chip__menu pick-menu pick-sheet" role="menu" aria-label={label}>
        <h2 className="pick-sheet__title">{title}</h2>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The journal's order, in its top bar: the order in use, named, over a native menu of the others, so a phone
 * shows its own picker. On a narrow screen only the icon shows.
 */
export const SortMenu = memo(function SortMenu({ filter }: { filter: StreamFilter }) {
  const groups = useCardsSelect((v) => v.index.tagGroups.groups);
  const navigate = useNavigate();
  const sort = filter.sort ?? 'written';
  const label = sortLabel(sort, groups);
  const boards = groups.filter((g) => g.members.length);
  return (
    <label className="sort-menu btn btn--quiet" title={`Sort: ${label}`}>
      <Icon name="sort" size={16} />
      <span className="sort-menu__label">{label}</span>
      <select
        aria-label="Sort"
        value={sort}
        onChange={(e) => {
          const value = e.target.value;
          // The board is picked here too, where a phone has no room for its own button.
          if (value.startsWith('board:')) void navigate(journalPath({ ...filter, board: value.slice(6) }), { replace: true });
          else void navigate(journalPath({ ...filter, sort: value as StreamSort }), { replace: true });
        }}
      >
        {(Object.keys(SORT_LABEL) as BaseSort[]).map((s) => (
          <option key={s} value={s}>
            {SORT_LABEL[s]}
          </option>
        ))}
        {groups
          // A group with no tags would sort everything under "No priority": it isn't offered until it has some.
          .filter((g) => g.ordered && g.members.length)
          .map((g) => (
            <option key={g.id} value={`group:${g.id}`}>
              {sortLabel(`group:${g.id}`, groups)}
            </option>
          ))}
        <optgroup label="Board">
          <option value="board:state">Board by todo state</option>
          {boards.map((g) => (
            <option key={g.id} value={`board:${g.id}`}>
              Board by {g.title.toLowerCase()}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  );
});

/**
 * The places to narrow the journal to, in the sidebar on a computer and in a sheet on a phone: its tags, by group,
 * and its vaults. The other filters (type, todos, when written, what an entry holds) are `FilterBar`, in the title
 * bar, and the order is `SortMenu`. Each choice toggles: picking the chosen one again turns it off, and choices
 * combine with each other and with the title bar's. On the history page the same choices narrow the history, and on
 * the calendar and the timeline their todos, and on Photos its photos; Journal, History, Calendar, Timeline and Photos
 * switch between them.
 */
export const FilterPanel = memo(function FilterPanel({
  onPick,
  account,
}: {
  onPick?: () => void;
  /** The phone's list of spaces: a fourth tab, the account, with its photo for an icon and its page (`AccountTab`). */
  account?: { icon: ReactNode; panel: ReactNode };
}) {
  const filter = useJournalFilter();
  const { accountId, repo, engine } = useServices();
  const seen = useVaultSeen(accountId);
  const { archivedCount, trashCount, vaults, chatFolders, activity, locked, unread } = useCardsSelect(
    (v) => ({
      archivedCount: v.index.archivedCount,
      trashCount: v.index.trash.length,
      vaults: v.vaults,
      chatFolders: v.chatFolders,
      activity: spaceActivity(v.vaults, v.index, v.sharedInto, v.locked, v.accountId),
      locked: v.locked,
      unread: unreadBySpace({ index: v.index, sharedInto: v.sharedInto, vaults: v.vaults, locked: v.locked, accountId: v.accountId, seen }),
    }),
    (a, b) => {
      if (
        a.archivedCount !== b.archivedCount ||
        a.trashCount !== b.trashCount ||
        a.vaults !== b.vaults ||
        a.chatFolders !== b.chatFolders ||
        a.locked !== b.locked ||
        a.unread.size !== b.unread.size ||
        a.activity.size !== b.activity.size
      ) {
        return false;
      }
      for (const [id, n] of a.unread) if (b.unread.get(id) !== n) return false;
      for (const [id, act] of a.activity) {
        const other = b.activity.get(id);
        if (!other || act.lastAt !== other.lastAt || act.preview !== other.preview || act.timeLabel !== other.timeLabel) return false;
      }
      return true;
    },
  );
  const { pathname } = useLocation();
  const onJournal = pathname === '/journal';
  const onArchive = pathname === ARCHIVE_PATH;
  const onHistory = pathname === '/history';
  const onDated = isDatedPage(pathname);
  const onLibrary = isLibraryPage(pathname);
  const path = useFilterPath();
  // From another page it keeps the filter; on the page, its own link takes the filter off.
  const libraryLink = (page: LibraryPage) => libraryPath(page, pathname === page ? {} : filter);
  const libraryActive = (page: LibraryPage) => pathname === page && !filter.tagId && !filter.vaultId;
  // Going to the calendar or the timeline keeps what of the filter suits them; on it, its link takes the filter off,
  // as Journal's does, and keeps the month or weeks in sight.
  const [params] = useSearchParams();
  const datedLink = (page: DatedPage) => (page === pathname ? datedPath(page, {}, params) : datedPath(page, datedFilter(filter) ?? {}));
  const datedActive = (page: DatedPage) => pathname === page && !filter.tagId && !filter.vaultId;

  // In the sheet over a page (`onPick`), a tag narrows the page in its place, so it's no step back of its own; a view
  // is another page.
  const link = (key: string, label: ReactNode, to: string, active: boolean, icon?: IconName, count?: number, tint = '', badge?: number, narrows = false) => (
    <Link key={key} to={to} replace={narrows && !!onPick} className={`nav-item${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined} onClick={onPick}>
      {icon ? (
        <i className={`nav-item__icon${tint}`}>
          <Icon name={icon} />
        </i>
      ) : (
        <span className="nav-item__pad" />
      )}
      <span>{label}</span>
      {badge !== undefined && badge > 0 ? <span className="nav-item__badge">{badge}</span> : count !== undefined && <span className="nav-item__count">{count}</span>}
    </Link>
  );

  // A hidden vault stays out of sight until it's unlocked from Vaults.
  const shownVaults = sortVaultsByActivity(
    vaults.filter((v) => !(v.hidden && locked.has(v.id))),
    activity,
  );
  const [savedTab, pickSavedTab] = useSidebarTab();
  // The sheet over a page (`onPick`) starts on the tab picked last but keeps its own, so the list of spaces under the
  // page is as it was left, back from it.
  const [sheetTab, setSheetTab] = useState<SidebarTab | null>(savedTab);
  const pickTab = onPick ? setSheetTab : pickSavedTab;
  const activeTab = shownTab(onPick ? sheetTab : savedTab, shownVaults.length, !!account);
  let totalUnread = 0;
  for (const n of unread.values()) totalUnread += n;
  // The folder picked here also scopes the views across spaces (`useJournalFilter`).
  const validFolder = useFolder(shownVaults, chatFolders).id;
  const filteredVaults = filterVaultsByFolder(shownVaults, validFolder, chatFolders);
  const tabsOfFolders = folderTabs(shownVaults, chatFolders);
  const swipe = useFolderSwipe(tabsOfFolders, validFolder);
  const now = Date.now();
  const tz = deviceTimeZone();

  return (
    <div className="filters">
      <div className="filters__body">
        {activeTab === 'views' && (
          <nav aria-label="Views">
            {/* Open todos due by today, across the spaces in the folder picked: the most used view, so first. */}
            {link('today', 'Today', journalPath({ sort: filter.sort, status: 'today' }), onJournal && filter.status === 'today' && !filter.tagId && !filter.vaultId, 'today')}
            {link('history', 'History', historyPath(onJournal || onDated || onArchive || onLibrary ? filter : { sort: filter.sort }), onHistory, 'history')}
            {link('calendar', 'Calendar', datedLink('/calendar'), datedActive('/calendar'), 'calendar')}
            {link('timeline', 'Timeline', datedLink('/timeline'), datedActive('/timeline'), 'timeline')}
            {/* From the journal, the history or the calendar, it keeps the filter; on it, its link takes the filter off. */}
            {link('photos', 'Photos', libraryLink(PHOTOS_PATH), libraryActive(PHOTOS_PATH), 'image')}
            {link('links', 'Links', libraryLink(LINKS_PATH), libraryActive(LINKS_PATH), 'link')}
            {link('files', 'Files', libraryLink(FILES_PATH), libraryActive(FILES_PATH), 'file')}
            {/* Put away, and thrown away: each a page of its own, out of the journal. */}
            {link('archive', 'Archive', journalPath({ sort: filter.sort, archived: true }), onArchive && !filter.tagId && !filter.vaultId, 'archive', archivedCount || undefined)}
            {link('trash', 'Trash', TRASH_PATH, pathname === TRASH_PATH && !filter.tagId && !filter.vaultId, 'trash', trashCount || undefined)}
          </nav>
        )}

        {activeTab === 'account' && account?.panel}

        {activeTab === 'vaults' && (
          <nav aria-label="Spaces" className="sidebar__vaults" onPointerDown={swipe.start} onPointerUp={swipe.end} onPointerCancel={swipe.cancel}>
            {/* The folders as tabs, with more than one space, and Edit, to the page that edits spaces and folders. */}
            <div className="folder-tabs" role="tablist" aria-label="Folders">
                {shownVaults.length > 1 && tabsOfFolders.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={validFolder === tab.id}
                    className={`folder-tab${validFolder === tab.id ? ' is-active' : ''}`}
                    data-folder={tab.id}
                    onClick={() => swipe.pick(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
                <Link
                  to="/vaults"
                  className={`folder-tab folder-tab--edit${/^\/(vault|folders)/.test(pathname) ? ' is-active' : ''}`}
                  title="Edit spaces and folders"
                  onClick={onPick}
                >
                  Edit
                </Link>
              </div>
            <div key={validFolder} className={`folder-pane${swipe.from ? ` folder-pane--${swipe.from}` : ''}`}>
            {filteredVaults.map((v) => {
              const shared = (v.members ?? 1) > 1;
              const icon: IconName = locked.has(v.id) ? 'lock' : shared ? 'comment' : v.id === quickNotesId(accountId) ? 'notes' : 'vault';
              const active = filter.vaultId === v.id;
              const badge = unread.get(v.id) ?? 0;
              const muted = shared && isMutedNow(v.notify, now, tz);
              const pinned = !!v.pinned_at;
              const act: VaultActivity | undefined = activity.get(v.id);
              const togglePin = () => {
                void repo.updateVaultLocal(v.id, { pinned_at: pinned ? null : Date.now() }).then(() => void engine.sync());
              };
              return (
                <div key={v.id} className={`nav-chat__row${active ? ' is-active' : ''}${pinned ? ' is-pinned' : ''}`}>
                  {/* On the journal it opens the space as it is; elsewhere (Photos, the calendar) it narrows the page to it. */}
                  <Link
                    to={onJournal ? journalPath({ vaultId: v.id, sort: filter.sort }) : path({ ...filter, vaultId: v.id })}
                    // In the sheet over a page, a space narrows it in its place; on the journal it opens the space.
                    replace={!!onPick && !onJournal}
                    className={`nav-item nav-chat${active ? ' active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={onPick}
                  >
                    <i className="nav-item__icon">
                      <Icon name={icon} />
                    </i>
                    <span className="nav-chat__body">
                      <span className="nav-chat__top">
                        <span className={`nav-chat__name${badge > 0 ? ' has-unread' : ''}`}>{v.name}</span>
                        {muted && (
                          <span className="nav-chat__muted" title="Muted">
                            <Icon name="bellOff" size={12} />
                          </span>
                        )}
                        {act?.timeLabel && <span className="nav-chat__time">{act.timeLabel}</span>}
                      </span>
                      <span className="nav-chat__bottom">
                        <span className="nav-chat__preview">{act?.preview || '\u00a0'}</span>
                        {badge > 0 && <span className="nav-item__badge">{badge}</span>}
                      </span>
                    </span>
                  </Link>
                  <button
                    type="button"
                    className={`nav-chat__pin${pinned ? ' is-pinned' : ''}`}
                    aria-pressed={pinned}
                    aria-label={pinned ? `Unpin ${v.name}` : `Pin ${v.name}`}
                    title={pinned ? 'Unpin space' : 'Pin space to top'}
                    onClick={togglePin}
                  >
                    <Icon name="pin" size={13} />
                  </button>
                </div>
              );
            })}
            {filteredVaults.length === 0 && <div className="nav-chat__empty">No spaces in this folder.</div>}
            </div>
          </nav>
        )}
      </div>

      <div className="sidebar-tabs" role="tablist" aria-label="Sidebar sections">
        {SIDEBAR_TABS.filter((t) => t.id !== 'account' || account).map((t) => {
          const selected = activeTab === t.id;
          const badge = t.id === 'vaults' ? totalUnread : 0;
          const dot =
            !selected &&
            badge === 0 &&
            t.id === 'vaults' && !!filter.vaultId;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`sidebar-tab${selected ? ' is-active' : ''}`}
              onClick={() => pickTab(t.id)}
            >
              <span className="sidebar-tab__icon">
                {t.id === 'account' && account ? account.icon : <Icon name={t.icon} size={18} />}
                {badge > 0 && <span className="sidebar-tab__badge">{badge > 99 ? '99+' : badge}</span>}
                {dot && <span className="sidebar-tab__dot" aria-hidden="true" />}
              </span>
              <span className="sidebar-tab__label">{t.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

/**
 * A swipe across the list of spaces, as across a chat app's folders: to the left, the next folder; to the right, the one
 * before. Only a clear sideways swipe counts, so scrolling the list never changes the folder; `from` says which side the
 * list slides in from.
 */
function useFolderSwipe(tabs: readonly { id: string }[], current: string) {
  const at = useRef<{ x: number; y: number; id: number } | null>(null);
  const [from, setFrom] = useState<'next' | 'prev' | null>(null);
  // Picked by its tab too, the list slides in from the side the folder is on.
  const pick = (id: string) => {
    if (id === current) return;
    const i = tabs.findIndex((x) => x.id === current);
    setFrom(tabs.findIndex((x) => x.id === id) > i ? 'next' : 'prev');
    pickFolder(id);
    document.querySelector(`.folder-tab[data-folder="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  // A finger's, not the mouse's; and not on the folder tabs, which scroll sideways themselves. The list lets the
  // browser have only up and down (`touch-action: pan-y`), so a sideways swipe ends here rather than being cancelled.
  return {
    from,
    pick,
    start: (e: PointerEvent) => {
      const off = e.pointerType !== 'touch' || !e.isPrimary || (e.target instanceof Element && e.target.closest('.folder-tabs'));
      at.current = off ? null : { x: e.clientX, y: e.clientY, id: e.pointerId };
    },
    cancel: () => {
      at.current = null;
    },
    end: (e: PointerEvent) => {
      const s = at.current;
      at.current = null;
      if (!s || s.id !== e.pointerId || tabs.length < 2) return;
      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < 2 * Math.abs(dy)) return;
      const i = tabs.findIndex((x) => x.id === current);
      const next = tabs[i + (dx < 0 ? 1 : -1)];
      if (next) pick(next.id);
    },
  };
}

export type SidebarTab = 'vaults' | 'views' | 'account';
const SIDEBAR_TAB_KEY = 'notes-app:sidebar-tab';
const SIDEBAR_TABS: readonly { id: SidebarTab; label: string; icon: IconName }[] = [
  { id: 'vaults', label: 'Spaces', icon: 'vault' },
  { id: 'views', label: 'Views', icon: 'notes' },
  { id: 'account', label: 'Account', icon: 'settings' },
];
/** A tab's name, as a phone's list of spaces titles itself by the tab shown. */
export const sidebarTabLabel = (tab: SidebarTab) => SIDEBAR_TABS.find((t) => t.id === tab)?.label ?? 'Spaces';

/**
 * The tab picked last on this device, kept as the sidebar and the phone's list of spaces share it. Storage can be off;
 * then it lasts until a reload.
 */
let sidebarTab: SidebarTab | null = (() => {
  try {
    const raw = localStorage.getItem(SIDEBAR_TAB_KEY);
    return SIDEBAR_TABS.some((t) => t.id === raw) ? (raw as SidebarTab) : null;
  } catch {
    return null;
  }
})();
const tabListeners = new Set<() => void>();
function pickSidebarTab(next: SidebarTab) {
  sidebarTab = next;
  try {
    localStorage.setItem(SIDEBAR_TAB_KEY, next);
  } catch {
    // Ignore storage errors.
  }
  for (const on of tabListeners) on();
}
export function useSidebarTab(): [SidebarTab | null, (next: SidebarTab) => void] {
  const tab = useSyncExternalStore(
    (on) => {
      tabListeners.add(on);
      return () => tabListeners.delete(on);
    },
    () => sidebarTab,
  );
  return [tab, pickSidebarTab];
}
/**
 * The tab to show: the one picked, or Spaces when there's more than one space and Views when not. Account is the phone's
 * list of spaces' only: a computer's sidebar has the account at its foot, so there it shows Spaces.
 */
export function shownTab(picked: SidebarTab | null, spaces: number, withAccount: boolean): SidebarTab {
  if (picked && (picked !== 'account' || withAccount)) return picked;
  return spaces > 1 || picked === 'account' ? 'vaults' : 'views';
}
