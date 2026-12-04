import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { diaryVault, quickNotesVault } from '../../domain/access';
import { canPinWithRole, canPostWithRole } from '../../domain/chatSettings';
import { isDateKey, relativeDay, relativeDayInSentence } from '../../domain/dates';
import { STATE_BOARD } from '../../domain/board';
import { isFiltered, parseFilter, sortGroup, STATUS_LABEL, streamItems, whenLabel, type StreamFilter, type StreamItem, type StreamSort } from '../../domain/stream';
import type { NoteCard, TodoCard } from '../../domain/types';
import { useCards, useCardsSelect, useToday } from '../../state/CardsContext';
import { useViewOnly } from '../viewOnly';
import { ScrollRail } from '../ScrollRail';
import { useShownItems } from '../useShownItems';
import { goToPlace, keepPlace, placeOf, useKeepOnLeave } from '../scrollPlace';
import { Empty, Page, useNewNote } from '../components';
import { FilterBar, FilterPanel, FilterSheetButton, shownTab, sidebarTabLabel, SortMenu, useJournalFilter, useSidebarTab } from '../FilterPanel';
import { useAccount } from '../../auth/AuthContext';
import { Avatar } from '../Avatar';
import { AccountTab } from './SettingsPage';
import { useBackToClose } from '../backStack';
import { PinnedBanner } from '../PinnedBanner';
import { VaultNotifyButton } from '../VaultNotifyPanel';
import { Icon } from '../Icon';
import { MOD } from '../Shortcuts';
import { usePageSearch } from '../PageSearch';
import { LockedVault } from '../LockedVault';
import { SetOwnPin } from './vaults';
import { cardPath, entryPath, journalPath, sheetState } from '../paths';
import { JournalBox } from '../JournalBox';
import { Attachments } from '../Attachments';
import { BatchBar } from '../BatchBar';
import { revealBubble, SelectionProvider, useBoxSelect, useSelection, useSelectionState } from '../selection';
import { entries } from '../entryActions';
import { useEntryShortcuts } from '../useEntryShortcuts';
import { DatesDialog } from '../DatesDialog';
import { Board, BoardSetup, lastBoard, useBoardKind } from './board';
import { foldStacks, stacksOf } from '../../domain/stacks';
import type { ShowState } from '../showInJournal';
import { EntryBubble, PickCircle, StreamChatProvider, ViewOnlyBar } from '../bubbles';
import { markVaultSeen } from '../vaultSeen';


/**
 * The one place for everything written: notes and todos, the diary's among them, in a stream like a chat. The sidebar's
 * filters narrow and order it, and a locked vault asks for its PIN right here.
 */
export function JournalPage() {
  const { pathname, search } = useLocation();
  // An older link to archived entries, from when they were a filter here, opens the Archive, their own page now.
  const params = new URLSearchParams(search);
  if (pathname === '/journal' && params.get('archived') === '1') return <Navigate to={journalPath(parseFilter(params))} replace />;
  return <SpaceOrSpaces />;
}

/** Where the space last opened on this device is kept, by account. */
const lastSpaceKey = (accountId: string) => `notes-app:last-space:${accountId}`;

/**
 * The journal is a space's (or a view across them: Today and the other todo statuses, a tag, a day, the templates);
 * no stream mixes every space. Asked for that, as the bare `/journal` does, a phone shows the list of spaces, as a
 * chat app opens on its chats, and a computer, whose sidebar lists them already, opens the one last open here, or
 * Quick notes. An entry opened by its address there opens over its own space.
 */
function SpaceOrSpaces() {
  const filter = useJournalFilter();
  const { pathname } = useLocation();
  const { vaults, locked, accountId, index } = useCards();
  const wide = useWide();
  const mixed = pathname.startsWith('/journal') && !filter.vaultId && !filter.tagId && !filter.status && !filter.template && !filter.when;
  if (!mixed) return <JournalStream />;
  const open = (id: string | null | undefined) => vaults.find((v) => v.id === id && !(v.hidden && locked.has(v.id)))?.id;
  const entryId = pathname.startsWith('/journal/') ? decodeURIComponent(pathname.slice('/journal/'.length)) : null;
  if (entryId) {
    const card = index.byId.get(entryId);
    const space = (card && card.type !== 'tag' && open(card.vaultId)) || quickNotesVault(vaults, accountId)?.id;
    const background = { pathname: '/journal', search: `?${new URLSearchParams(space ? { vault: space } : {})}`, hash: '', state: null, key: 'space' };
    return <Navigate to={entryPath(entryId)} state={{ background }} replace />;
  }
  if (!wide) return <SpacesHome />;
  let last: string | null = null;
  try {
    last = localStorage.getItem(lastSpaceKey(accountId));
  } catch {
    // None kept: Quick notes.
  }
  const space = open(last) ?? quickNotesVault(vaults, accountId)?.id;
  return <Navigate to={journalPath({ ...filter, vaultId: space })} replace />;
}

/**
 * A phone's first page: its spaces, in their folders, with the views and tags beside them, as the sidebar has them, and
 * the account and its settings, all as tabs at its foot. It's the phone's only way around, with Search in its title bar
 * and New note, into Quick notes, floating at its foot; the Account tab has neither.
 */
function SpacesHome() {
  const newNote = useNewNote();
  const { account } = useAccount();
  const [picked, pickTab] = useSidebarTab();
  // Counted as the panel counts them: a hidden space stays out until it's unlocked.
  const spaces = useCardsSelect((v) => v.vaults.filter((x) => !(x.hidden && v.locked.has(x.id))).length);
  const tab = shownTab(picked, spaces, true);
  // Back from another tab goes to the first one (Spaces, or Views with a single space) before it leaves the app, as a
  // phone's apps with tabs do.
  const first = shownTab(null, spaces, true);
  useBackToClose(() => pickTab(first), tab !== first);
  const onAccount = tab === 'account';
  return (
    <Page
      title={sidebarTabLabel(tab)}
      viewOnly={false}
      home
      className="page--spaces"
      actions={
        !onAccount && (
          <Link className="icon-btn" to="/search" aria-label="Search" title="Search">
            <Icon name="search" />
          </Link>
        )
      }
    >
      <FilterPanel account={{ icon: <Avatar account={account} size={20} />, panel: <AccountTab /> }} />
      {!onAccount && (
        <button type="button" className="fab" aria-label="New note" title="New note" onClick={() => void newNote()}>
          <Icon name="edit" size={22} />
        </button>
      )}
    </Page>
  );
}

/** Whether the screen is wide enough for the sidebar. */
const WIDE = '(min-width: 860px)';
function useWide() {
  return useSyncExternalStore(
    (on) => {
      const media = window.matchMedia(WIDE);
      media.addEventListener('change', on);
      return () => media.removeEventListener('change', on);
    },
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

/** The journal itself, or on the Archive (`filter.archived`), the entries put away out of it. */
function JournalStream() {
  const { index, vaults, locked, accountId, sharedInto } = useCards();
  const viewOnly = useViewOnly();
  const today = useToday();
  const filter = useJournalFilter();
  const diary = diaryVault(vaults, accountId);
  const tag = index.tags.find((t) => t.id === filter.tagId);
  const vault = vaults.find((v) => v.id === filter.vaultId);
  const filtered = isFiltered(filter);
  const vaultLocked = !!vault && locked.has(vault.id);
  const pinnedEntries = useMemo(() => {
    if (!vault || vaultLocked || vault.withheld || filter.archived || filter.template || filter.board) return [];
    return index.live
      .filter(
        (c): c is NoteCard | TodoCard =>
          c.type !== 'tag' && !c.archived && !c.template && !!c.pinnedAt && (c.vaultId === vault.id || !!sharedInto.get(c.id)?.includes(vault.id)),
      )
      .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  }, [vault, vaultLocked, filter.archived, filter.template, filter.board, index.live, sharedInto]);
  // The title bar's search narrows what the filter shows, as words are typed. The newest found are at the foot in written order.
  const search = usePageSearch({ placeholder: 'Search entries', fromFoot: (filter.sort ?? 'written') === 'written' && !filter.board, off: vaultLocked });
  const { words, found } = search;
  // Worked out again only when the cards, the filter, the day or what's found change: not on every redraw, a
  // keystroke in the search field that finds the same entries or a pick included.
  const filterKey = JSON.stringify(filter);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const listed = useMemo(() => streamItems(index, filter, today, sharedInto), [index, filterKey, today, sharedInto]);
  const all = useMemo(() => (found ? listed.filter((i) => found.has(i.card.id)) : listed), [listed, found]);
  // Shown as a board, by todo state or by a group that still has tags; otherwise the board asks which.
  const board = useBoardKind(filter, all);
  // In the list, a stack's entries are in it; the board shows each on its own.
  const items = useMemo(() => (filter.board ? all : foldStacks(all, stacksOf(index))), [all, filter.board, index]);
  const order = useMemo(() => (board ? board.columns.flatMap((c) => c.items.map((i) => i.card.id)) : items.map((i) => i.card.id)), [board, items]);
  const selection = useSelectionState(order);
  useEntryShortcuts(selection, filter, !vaultLocked);
  const navigate = useNavigate();
  const location = useLocation();
  const [replyingTo, setReplyingTo] = useState<NoteCard | TodoCard | null>(null);
  useEffect(() => setReplyingTo(null), [filterKey]);
  const chatRoom = !!vault && (vault.members ?? 1) > 1 && (filter.sort ?? 'written') === 'written' && !filter.board;
  const liveSharedVaultId = vault && (vault.members ?? 1) > 1 && !vaultLocked && !vault.withheld ? vault.id : null;
  // Mark a shared vault read up to its newest visible entry while it is open.
  useEffect(() => {
    if (!liveSharedVaultId) return;
    let latestAt = 0;
    for (const item of listed) if (item.card.createdAt > latestAt) latestAt = item.card.createdAt;
    if (latestAt > 0) markVaultSeen(accountId, liveSharedVaultId, latestAt);
  }, [liveSharedVaultId, listed, accountId]);
  // The space open here, for the journal to open at next time (`SpaceOrSpaces`).
  const openSpace = location.pathname === '/journal' ? vault?.id : undefined;
  useEffect(() => {
    if (!openSpace) return;
    try {
      localStorage.setItem(lastSpaceKey(accountId), openSpace);
    } catch {
      // Not kept: the journal opens at Quick notes.
    }
  }, [openSpace, accountId]);
  const [pendingJump, setPendingJump] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => setPendingJump(null), [filterKey]);
  // What a jump reads, kept current without changing `jumpToEntry`: the bubbles take it through `chatActions`, and a
  // new one on every edit or navigation would draw every bubble again past its `memo`.
  const jumpFrom = useRef({ index, items, location });
  jumpFrom.current = { index, items, location };
  const jumpToEntry = useCallback(
    (id: string) => {
      const { index, items, location } = jumpFrom.current;
      const el = document.querySelector<HTMLElement>(`[data-stack-entry="${CSS.escape(id)}"], [data-entry-id="${CSS.escape(id)}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const bubble = el.querySelector<HTMLElement>('[role="article"]');
        if (bubble) revealBubble(bubble);
        el.classList.remove('is-shown');
        void el.offsetWidth;
        el.classList.add('is-shown');
        setTimeout(() => el.classList.remove('is-shown'), 2400);
        return;
      }
      const holder = items.some((i) => i.card.id === id) ? id : stacksOf(index).get(id);
      if (holder && items.some((i) => i.card.id === holder)) {
        setPendingJump((prev) => ({ id, n: (prev?.n ?? 0) + 1 }));
        return;
      }
      const target = index.byId.get(id);
      if (target && target.type !== 'tag' && !target.deleted) void navigate(cardPath(target), { state: sheetState(location, target) });
    },
    [navigate],
  );
  const chatActions = useMemo(() => ({ reply: (card: NoteCard | TodoCard) => setReplyingTo(card), jump: jumpToEntry }), [jumpToEntry]);

  const selecting = selection.selecting;
  // The list of entries, which keeps its own place once it has any, rather than the board or a vault's lock.
  const streamShown = !(vault && vaultLocked) && !vault?.withheld && !filter.board && items.length > 0;
  // How many entries are on screen, beside the title; while picking, the title says how many are picked.
  const shown = vaultLocked ? 0 : order.length;
  const count = shown > 0 && (
    <span className="page__count" title={entries(shown)}>
      {selecting ? `of ${shown}` : shown}
    </span>
  );

  // One tree whether picking or not, so the stream stays put (and its photos loaded) when picking starts.
  const pickingActions = (
    <>
      <button type="button" className="btn btn--quiet" onClick={selection.selectAll} title={`Select all (${MOD}A)`}>
        Select all
      </button>
      <button type="button" className="btn" onClick={selection.clear}>
        Done
      </button>
    </>
  );
  const actions = (
    <>
      {search.button}
      {!vaultLocked && (filter.board ? <BoardMenu filter={filter} /> : <SortMenu filter={filter} />)}
      <ViewSwitch filter={filter} />
      {tag && (
        <Link className="icon-btn" to={`/card/${tag.id}`} aria-label={`About the ${tag.title} tag`} title="Rename, describe or pin this tag">
          <Icon name="tag" />
        </Link>
      )}
      {filter.when && isDateKey(filter.when) && diary && filter.vaultId !== diary.id && (
        <Link className="btn btn--quiet" to={journalPath({ when: filter.when, vaultId: diary.id })}>
          Diary for this day
        </Link>
      )}
      {vault && (vault.members ?? 1) > 1 && !vaultLocked && !vault.withheld && <VaultNotifyButton vault={vault} />}
      {/* In a space, its back arrow leads to the spaces, views and tags this sheet would show. */}
      {!vault && <FilterSheetButton filter={filter} />}
    </>
  );

  return (
    <SelectionProvider value={selection}>
      <Page
        ownPlace={streamShown}
        className={vault ? 'page--space' : undefined}
        title={
          <>
            {selecting
              ? `${selection.ids.length} selected`
              : filter.archived
                ? 'Archive'
                : filter.template
                  ? 'Templates'
                  : vault
                    ? vault.name
                    : tag
                      ? tag.title
                      : // A view across spaces is named by what it shows: Due today, Waiting, a day.
                        filter.status
                        ? STATUS_LABEL[filter.status]
                        : filter.when
                          ? whenLabel(filter.when, today)
                          : 'Journal'}
            {count}
            {!selecting && vault && (vault.members ?? 1) > 1 && (
              <Link className="page__members" to={`/vault/${encodeURIComponent(vault.id)}`} title="Shared space · Manage people & notifications">
                {vault.members} members
              </Link>
            )}
          </>
        }
        actions={selecting ? pickingActions : actions}
        below={
          <>
            {search.field}
            <FilterBar filter={filter} />
            {vault && !vaultLocked && !vault.withheld && vault.chat?.description && !filter.archived && !filter.template && (
              <div className="vault-topic">{vault.chat.description}</div>
            )}
            <PinnedBanner pinned={pinnedEntries} onJump={jumpToEntry} canUnpin={!viewOnly && (!vault || canPinWithRole(vault.role, vault.chat))} />
          </>
        }
      >
        {vault && vaultLocked ? (
          <LockedVault key={vault.id} vault={vault} />
        ) : vault?.withheld ? (
          <div className="stream">
            <SetOwnPin vault={vault} />
          </div>
        ) : filter.board ? (
          <>
            {board ? <Board kind={board} filter={filter} /> : <BoardSetup filter={filter} />}
            <FloatDock open={selecting}>
              <BatchBar selection={selection} />
            </FloatDock>
          </>
        ) : (
          <StreamChatProvider value={chatActions}>
            <Stream
              key={`stream:${journalPath(filter)}`}
              place={`stream:${journalPath(filter)}`}
              items={items}
              sort={filter.sort ?? 'written'}
              chatRoom={chatRoom}
              jumpTo={pendingJump}
              empty={
                words
                  ? `Nothing here has “${words}” in it.`
                  : filter.archived
                  ? 'Nothing archived here. Archive an entry from its menu to put it away without trashing it.'
                  : filter.type === 'stack'
                    ? 'No stacks here yet. Pick two or more entries and press Stack in the bar at the bottom to make one.'
                  : filter.template
                    ? 'No templates here yet. Write one below, like a packing list or a weekly review, or tick Template in any entry’s menu. {date} in one becomes the day it’s used.'
                    : filtered
                    ? 'Nothing here yet. Write below and it lands here.'
                    : 'Nothing written yet. Write a note below, or start with [] for a todo.'
              }
            />
            {/* The bars at the foot of the journal, on a ground of their own, so entries scroll away behind them, not under and past them. */}
            {filter.archived ? (
              // Archived entries are only put away, not written: no box, so the bars float.
              <FloatDock open={selecting || viewOnly}>
                {/* Hidden, the picked entries' bar keeps its room, so picking moves nothing. */}
                {viewOnly && !selecting ? <ViewOnlyBar to={(filter.sort ?? 'written') === 'written' ? 'bottom' : 'top'} /> : <BatchBar selection={selection} />}
              </FloatDock>
            ) : (
              <div className="journal-dock">
                {selecting && <BatchBar selection={selection} />}
                {viewOnly && !selecting && <ViewOnlyBar to={(filter.sort ?? 'written') === 'written' ? 'bottom' : 'top'} />}
                {!viewOnly && !selecting && vault && !canPostWithRole(vault.role, vault.chat) && (
                  <div className="readonly-bar" role="status">
                    {vault.chat?.onlyAdminsPost && vault.role !== 'viewer' ? 'Only admins can post in this space.' : 'You have view-only access to this space.'}
                  </div>
                )}
                {/* Hidden, not removed, while picking or viewing only, so a half-written entry survives. */}
                <div style={{ display: selecting || viewOnly || (vault && !canPostWithRole(vault.role, vault.chat)) ? 'none' : 'contents' }}>
                  <JournalBox
                    key={`composer:${journalPath({ ...filter, sort: undefined })}`}
                    filter={filter}
                    replyTo={replyingTo}
                    onClearReply={() => setReplyingTo(null)}
                  />
                </div>
              </div>
            )}
          </StreamChatProvider>
        )}
        <Outlet />
      </Page>
    </SelectionProvider>
  );
}

/**
 * The foot of a page with no writing box (the Archive, the Trash, the board), where the bar for picked entries
 * shows. It's always there, keeping the room the bar takes, and only hidden until it's `open`: a bar that took
 * room only when it showed would move every entry as the first one was picked. Its bar starts afresh each time.
 * The entries above start at the top, even in written order, so a bar that grows (picking a todo adds buttons) can
 * only take room below them.
 */
export function FloatDock({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={`journal-dock journal-dock--bare${open ? '' : ' is-idle'}`} aria-hidden={!open} inert={!open}>
      <Fragment key={open ? 'open' : 'idle'}>{children}</Fragment>
    </div>
  );
}

/**
 * Switches the journal between the list and the board, opening the board this device showed last. A phone has no
 * room for it in the title bar: the sort menu, and the board's column menu, switch there.
 */
function ViewSwitch({ filter }: { filter: StreamFilter }) {
  const { index } = useCards();
  const on = !!filter.board;
  return (
    <Link
      replace
      className={`icon-btn view-switch${on ? ' is-active' : ''}`}
      to={journalPath({ ...filter, board: on ? undefined : lastBoard(index.tagGroups.groups) })}
      aria-label={on ? 'Show as a list' : 'Show as a board'}
      title={on ? 'Show as a list' : 'Show as a board'}
    >
      <Icon name={on ? 'list' : 'board'} />
    </Link>
  );
}

/** On the board, in the sort's place: what the columns are, todo state or a tag group's tags. */
function BoardMenu({ filter }: { filter: StreamFilter }) {
  const { index } = useCards();
  const navigate = useNavigate();
  const groups = index.tagGroups.groups.filter((g) => g.members.length);
  const current = filter.board === STATE_BOARD ? { id: STATE_BOARD, title: 'Todo state' } : groups.find((g) => g.id === filter.board);
  if (!current) return null;
  return (
    <label className="sort-menu btn btn--quiet" title={`Columns: ${current.title}`}>
      <Icon name="board" size={16} />
      <span className="sort-menu__label">By {current.title.toLowerCase()}</span>
      <select aria-label="Columns" value={current.id} onChange={(e) => void navigate(journalPath({ ...filter, board: e.target.value === 'list' ? undefined : e.target.value }), { replace: true })}>
        <option value={STATE_BOARD}>By todo state</option>
        {groups.map((g) => (
          <option key={g.id} value={g.id}>
            By {g.title.toLowerCase()}
          </option>
        ))}
        <option value="pick">Other…</option>
        <option value="list">List</option>
      </select>
    </label>
  );
}

/**
 * Bubbles grouped by day. Written order opens at the newest, at the bottom, like a chat; other orders open at the top.
 * Left and come back to, it opens where it was (`scrollPlace`), kept by `place`, the view it shows.
 */
export function Stream({
  items,
  empty,
  sort,
  place: view,
  chatRoom = false,
  jumpTo = null,
}: {
  items: StreamItem[];
  empty: string;
  sort: StreamSort;
  place: string;
  chatRoom?: boolean;
  jumpTo?: { id: string; n: number } | null;
}) {
  const today = useToday();
  const chat = sort === 'written';
  const { index, accountId } = useCards();
  const place = `${accountId} ${view}`;
  const navigate = useNavigate();
  const location = useLocation();
  // An entry to go to (`useShowInJournal`): it, or the stack it's in, is drawn however far back it is.
  const show = (location.state as ShowState | null)?.show;
  const holder = show && (items.some((i) => i.card.id === show) ? show : stacksOf(index).get(show));
  const reach = holder ? items.findIndex((i) => i.card.id === holder) : -1;
  // Where it was left, unless going to an entry.
  const [back] = useState(() => {
    const kept = show ? undefined : placeOf(place);
    if (!kept) return null;
    const at = items.findIndex((i) => i.card.id === kept.id);
    return at < 0 ? null : { at, top: kept.top };
  });

  // Once, when the first entries show: they can arrive after the page does. The stream remounts when the filter changes.
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    if (scrolled.current || !items.length) return;
    scrolled.current = true;
    const el = show && root.current?.querySelector<HTMLElement>(`[data-stack-entry="${CSS.escape(show)}"], [data-entry-id="${CSS.escape(show)}"]`);
    if (!el) {
      if (back && root.current && goToPlace(root.current, back.at, back.top)) return;
      return void window.scrollTo(0, chat ? document.documentElement.scrollHeight : 0);
    }
    el.scrollIntoView({ block: 'center' });
    const bubble = el.querySelector<HTMLElement>('[role="article"]');
    // One too tall for the middle shows from its top, under the title bar.
    if (bubble) {
      revealBubble(bubble);
      bubble.focus({ preventScroll: true });
    }
    el.classList.add('is-shown');
    setTimeout(() => el.classList.remove('is-shown'), 2400);
    // Shown once: not again on a reload or coming back to the page.
    void navigate(location.pathname + location.search, { replace: true, state: null });
  }, [items.length, chat]);

  const group = sortGroup(sort, index.tagGroups.groups);
  const label = (day: string) => {
    // Sorted by a tag group, a heading is one of its tags.
    if (group) return day ? (index.byId.get(day)?.title ?? '') : `No ${group.title.toLowerCase()}`;
    if (sort !== 'due') return relativeDay(day, today);
    return day ? `Due ${relativeDayInSentence(day, today)}` : 'No due date';
  };
  const selection = useSelection();
  const root = useRef<HTMLDivElement>(null);
  const box = useBoxSelect(root, selection);
  const { shown, first, before, after, reveal } = useShownItems(items, chat, reach, 'entries', back?.at);
  const jumpedRef = useRef<number>(0);
  useLayoutEffect(() => {
    if (!jumpTo || jumpTo.n === jumpedRef.current) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-stack-entry="${CSS.escape(jumpTo.id)}"], [data-entry-id="${CSS.escape(jumpTo.id)}"]`);
    if (el) {
      jumpedRef.current = jumpTo.n;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const bubble = el.querySelector<HTMLElement>('[role="article"]');
      if (bubble) revealBubble(bubble);
      el.classList.remove('is-shown');
      void el.offsetWidth;
      el.classList.add('is-shown');
      setTimeout(() => el.classList.remove('is-shown'), 2400);
      return;
    }
    const targetHolder = items.some((i) => i.card.id === jumpTo.id) ? jumpTo.id : stacksOf(index).get(jumpTo.id);
    const idx = targetHolder ? items.findIndex((i) => i.card.id === targetHolder) : -1;
    if (idx >= 0) reveal(idx);
  }, [jumpTo, shown, items, index, reveal]);
  useKeepOnLeave(() => {
    if (scrolled.current && root.current) keepPlace(place, root.current, (at) => items[at]?.card.id, chat);
  });
  const prevKeys = useRef<string[]>([]);
  const keys = useMemo(() => {
    const prev = prevKeys.current;
    if (prev.length === items.length) {
      let same = true;
      for (let i = 0; i < items.length; i++) {
        if (prev[i] !== items[i].day) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    const next = items.map((i) => i.day);
    prevKeys.current = next;
    return next;
  }, [items]);
  // In the orders grouped by the day written, a day's badge opens the date picker at that day.
  const pickable = sort === 'written' || sort === 'newest';
  const [pickFrom, setPickFrom] = useState<string | null>(null);
  const filter = useJournalFilter();

  // Each day's entries sit together under its badge, which stays pinned under the title bar while they scroll past.
  const days: { day: string; items: StreamItem[] }[] = [];
  // Each entry's place in the whole stream, for the rail.
  let at = first;
  for (const item of shown) {
    const last = days.at(-1);
    if (last && last.day === item.day) last.items.push(item);
    else days.push({ day: item.day, items: [item] });
  }
  return (
    <div ref={root} className={`stream${chat ? '' : ' stream--top'}${chatRoom ? ' stream--chat' : ''}${selection?.selecting ? ' stream--selecting' : ''}`}>
      {items.length === 0 && <Empty>{empty}</Empty>}
      {before}
      {days.map(({ day, items: dayItems }) => (
        <section key={`day:${day}`} className="stream__group" aria-label={label(day)}>
          {pickable ? (
            <button type="button" className="stream__day stream__day--pick" title="Pick dates" onClick={() => setPickFrom(day)}>
              {label(day)}
            </button>
          ) : (
            <p className="stream__day">{label(day)}</p>
          )}
          {dayItems.map((item, i) => {
            const prev = i > 0 ? dayItems[i - 1] : undefined;
            const mine = chatRoom && item.card.author?.id === accountId;
            const grouped =
              !!item.card.author &&
              prev?.card.author?.id === item.card.author.id &&
              Math.abs(item.at - prev.at) <= 5 * 60_000;
            return (
              <div key={item.card.id} className={`stream__item${mine ? ' stream__item--mine' : ''}${grouped ? ' stream__item--grouped' : ''}`}>
                <div className={`stream__entry${mine ? ' stream__entry--mine' : ''}`} data-entry-id={item.card.id} data-rail-at={at++}>
                  {selection && <PickCircle id={item.card.id} />}
                  <EntryBubble card={item.card} at={item.at} mine={mine} grouped={grouped} />
                  <Attachments card={item.card} />
                </div>
              </div>
            );
          })}
        </section>
      ))}
      {after}
      {box}
      <ScrollRail keys={keys} name={label} root={root} reveal={reveal} />
      {pickFrom && (
        <DatesDialog
          when={pickFrom}
          onClose={() => setPickFrom(null)}
          onPick={(when) => {
            setPickFrom(null);
            void navigate(journalPath({ ...filter, when }), { replace: true });
          }}
        />
      )}
    </div>
  );
}

/** `/notes/:id` from before the journal, and old bookmarks to it. */
export function OldNoteRedirect() {
  const { id } = useParams();
  const navigate = useNavigate();
  useEffect(() => void navigate(id ? entryPath(id) : '/journal', { replace: true }), [id, navigate]);
  return null;
}
