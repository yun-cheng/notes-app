import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { canWriteIn, diaryVault, quickNotesVault } from '../../domain/access';
import { resolveSpaceChromeVisibility } from '../../domain/uiVisibility';
import { canPinWithRole, canPostWithRole, formatCountdown, isChatSpace, isFeedCardSensitive, isFeedSourceKeySensitive, isFeedSpace, isOneOnOne, isSavedMessages, isVaultAdmin } from '../../domain/chatSettings';
import { computePostVelocity, computeRawEngagement, feedSourceKey, formatFeedSourceKeyLabel } from '../../domain/feedAdaptive';
import { feedTimeRangeMs, parseFeedTimeRange, parseFeedTitle, type FeedTimeRange } from '../../domain/feedDisplay';
import { isDateKey, relativeDay, relativeDayInSentence, toDateKey } from '../../domain/dates';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';
import { vaultAllowsCloudTranslate } from '../../domain/privacyTiers';
import { AiSessionBadge, useEndAiSessionOnLock } from '../AiSession';
import { effectiveType, entryMatcher, isFiltered, isNarrowed, parseFilter, sortGroup, STATUS_LABEL, streamItems, whenLabel, type StreamFilter, type StreamItem, type StreamSort } from '../../domain/stream';
import { FEED_PLATFORMS, feedPlatformLabel, isFeedPlatform } from '../../domain/feedParser';
import type { FeedPlatform, NoteCard, TodoCard, Vault } from '../../domain/types';
import { useCardsSelect, useServices, useSyncStatus, useToday } from '../../state/CardsContext';
import { useCalls } from '../../state/CallContext';
import { useFeature } from '../../state/features';
import { plainText } from '../../domain/content';
import { cardPayloadTitle, scheduledToCard, whenRangeForScheduled } from '../../domain/entryReminders';
import { parsePayload } from '../../domain/payload';
import { useEntryRemindersState } from '../../state/entryReminders';
import { stopLiveLocationTracking, useActiveLiveShares } from '../../state/chatWave';
import { useViewOnly } from '../viewOnly';
import { ScrollJump, toEnd } from '../ScrollJump';
import { ACTIVE_DOCK, PAGE_HEAD, ScrollRail } from '../ScrollRail';
import { useMediaQuery } from '../useMediaQuery';
import { useShownItems } from '../useShownItems';
import { TelegramEarlier } from '../TelegramEarlier';
import { useHoldPlace } from '../useHoldPlace';
import { useTelegramOnScreen } from '../useTelegramOnScreen';
import { goToPlace, keepPlace, placeOf, useKeepOnLeave } from '../scrollPlace';
import {
  consumePendingFeedScrollRestore,
  getRememberedFeedScroll,
  rememberSpaceViewPath,
  restoreFeedListScroll,
  subscribeFeedScrollRestore,
} from '../feedSpaceSession';
import { Empty, Page, useNewNote } from '../components';
import { BoardMenu, FilterBar, FilterPanel, LayoutMenu, SpaceMenuFor, useSpaceBack, useSpacePlaceTitle, shownTab, sidebarTabLabel, SortMenu, useDatesPicker, useJournalFilter, useSidebarTab } from '../FilterPanel';
import { canShowVoiceRoom } from '../../domain/calls';
import { AccountIcon } from '../AccountBadge';
import { useBackToClose } from '../backStack';
import { PinnedBanner } from '../PinnedBanner';
import { VaultNotifyButton } from '../VaultNotifyPanel';
import { Icon } from '../Icon';
import { MOD } from '../Shortcuts';
import { usePageSearch } from '../PageSearch';
import { LockedVault } from '../LockedVault';
import { cardPath, entryPath, journalPath, lastSpaceKey, rememberSpace, sheetState, spacePath } from '../paths';
import type { ReplyTarget } from '../JournalBox';
import { BatchBar } from '../BatchBar';
import { revealBubble, SelectionProvider, useBoxSelect, useSelection, useSelectionState } from '../selection';
import { entries } from '../entryActions';
import { useEntryShortcuts } from '../useEntryShortcuts';
import { Board, BoardSetup, useBoardKind } from './board';
import {
  FeedQuickFilterContext,
  matchesFeedCategoryFilter,
  matchesFeedGenderFilter,
  matchesFeedTopicFilter,
  normalizeFeedGenderFilter,
  normalizeFeedTopic,
  type FeedCategoryFilter,
  type FeedGenderFilter,
  type FeedQuickFilterActions,
} from '../feedQuickFilter';
import { getReadFeedIdsSnapshot, subscribeRemoteFeedReads, useReadFeedIds, useReadFeedTimes } from '../feedReadState';
import { DcardTopicFeedSection } from '../DcardTopicFeedSection';

function resolveJournalTitle({
  selecting,
  selectedCount,
  vault,
  vaultLocked,
  lockedDisplayName,
  filter,
  archiveTitle,
  tagTitle,
  today,
}: {
  selecting: boolean;
  selectedCount: number;
  vault?: Vault;
  vaultLocked: boolean;
  lockedDisplayName?: string;
  filter: StreamFilter;
  archiveTitle: string;
  tagTitle?: string;
  today: string;
}): string {
  if (selecting) return `${selectedCount} selected`;
  if (vault && vaultLocked) return lockedDisplayName ?? '';
  if (filter.archived) return archiveTitle;
  if (filter.template) return 'Templates';
  if (vault) return vault.name;
  if (filter.reminder) return 'Reminders';
  if (filter.feeds) return 'Feeds';
  if (tagTitle) return tagTitle;
  // A view across spaces is named by what it shows: Due today, Waiting, a day.
  if (filter.status) return STATUS_LABEL[filter.status];
  if (filter.when) return whenLabel(filter.when, today);
  return 'Journal';
}

const AccountTab = lazy(() => import('./SettingsPage').then((m) => ({ default: m.AccountTab })));
const SetOwnPin = lazy(() => import('./vaults').then((m) => ({ default: m.SetOwnPin })));
const ScheduledStreamGroup = lazy(() => import('../ScheduledDrawer').then((m) => ({ default: m.ScheduledStreamGroup })));
const JournalBox = lazy(() => import('../JournalBox').then((m) => ({ default: m.JournalBox })));
const RoomInfoPopover = lazy(() => import('../RoomInfoPopover').then((m) => ({ default: m.RoomInfoPopover })));

function normalizeReplyQuote(quote?: string): string | undefined {
  const clean = quote?.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 240) : undefined;
}

/** Keeps the previous object reference across 4s presence polls when payload fields are unchanged. */
function useStablePresence<T>(value: T | null): T | null {
  const ref = useRef<{ json: string; value: T } | null>(null);
  if (!value) {
    ref.current = null;
    return null;
  }
  const json = JSON.stringify(value);
  if (ref.current && ref.current.json === json) return ref.current.value;
  ref.current = { json, value };
  return value;
}

/** Self-contained 15s live-location countdown banner so ticks never re-render `JournalStream`. */
function LiveLocationBanner({ vaultId }: { vaultId: string }) {
  const activeLiveShares = useActiveLiveShares();
  const activeVaultLiveShare = activeLiveShares.find((s) => s.vaultId === vaultId);
  const [liveClock, setLiveClock] = useState(() => Date.now());
  useEffect(() => {
    if (!activeVaultLiveShare) return;
    setLiveClock(Date.now());
    const id = window.setInterval(() => setLiveClock(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [activeVaultLiveShare?.cardId]);
  if (!activeVaultLiveShare) return null;
  return (
    <div className="live-loc-banner" role="status">
      <span className="live-loc-banner__dot" aria-hidden="true" />
      <span className="live-loc-banner__text">
        Sharing live location · {formatCountdown(activeVaultLiveShare.expiresAt - liveClock)} left
      </span>
      <button
        type="button"
        className="btn btn--quiet live-loc-banner__stop"
        onClick={() => stopLiveLocationTracking(activeVaultLiveShare.cardId)}
      >
        Stop
      </button>
    </div>
  );
}
import { foldStacks, stacksOf } from '../../domain/stacks';
import { groupMediaBatches } from '../../domain/mediaEntry';
import type { ShowState } from '../showInJournal';
import { EntryBubble, MediaBatchBubble, OneOnOneProvider, PickCircle, StreamChatProvider, TemplateCard, ViewOnlyBar } from '../bubbles';
import { getSeenEntry, isNewSince, isVaultManuallyUnread, markVaultSeen, revisitedAt } from '../vaultSeen';
import { isOwnAuthor, SpaceMembersProvider, useSpaceMembers } from '../spaceMembers';
import { resolveSpaceAvatar, SpaceAvatar } from '../Avatar';
import { SpaceTranslateBar, SpaceTranslateProvider } from '../spaceTranslate';
import { listSpaceFeeds, reportVaultRead, syncSpaceFeedNow } from '../../sync/http';
import {
  dismissDcardVerificationAlert,
  isDcardExtensionLinkedToVault,
  pingDcardExtension,
  recheckDcardVerificationOnFocus,
  syncDcardBoardsViaExtension,
  syncDcardConfigToExtension,
  useDcardVerification,
} from '../dcardExtensionBridge';
import { useToast } from '../Toast';
import { useFeedInteractions } from '../feedInteractions';
import { formatLastSeen, formatTyping, SpacePresenceProvider, useSpacePresence } from '../spacePresence';
import {
  formatTelegramStatus,
  formatTelegramTyping,
  markTelegramChatRead,
  refreshTelegramChatPresence,
  useTelegramChatPresence,
} from '../../telegram/presence';
import { isEventLine, withEvents } from '../../domain/spaceEvents';
import { useSpaceEvents } from '../useSpaceEvents';
import type { NewsroomMode } from '../FeedNewsroom';

const FeedNewsroom = lazy(() => import('../FeedNewsroom'));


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

/**
 * The journal is a space's (or a view across them: Today and the other todo statuses, a tag, a day, the templates);
 * no stream mixes every space. Asked for that, as the bare `/journal` does, a phone shows the list of spaces, as a
 * chat app opens on its chats, and a computer, whose sidebar lists them already, opens the one last open here, or
 * Quick notes. An entry opened by its address there opens over its own space.
 */
function SpaceOrSpaces() {
  const filter = useJournalFilter();
  const { pathname } = useLocation();
  const entryId = pathname.startsWith('/journal/') ? decodeURIComponent(pathname.slice('/journal/'.length)) : null;
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const entryCard = useCardsSelect((v) => (entryId ? v.index.byId.get(entryId) : undefined));
  const { accountId } = useServices();
  const sync = useSyncStatus();
  const wide = useWide();
  const mixed = pathname.startsWith('/journal') && !filter.vaultId && !filter.tagId && !filter.status && !filter.template && !filter.reminder && !filter.feeds && !filter.when;
  if (!mixed) return <JournalStream />;
  const open = (id: string | null | undefined) => vaults.find((v) => v.id === id && !(v.hidden && locked.has(v.id)));
  if (entryId) {
    const space = (entryCard && entryCard.type !== 'tag' && open(entryCard.vaultId)?.id) || quickNotesVault(vaults, accountId)?.id;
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
  const spaceVault = open(last) ?? quickNotesVault(vaults, accountId);
  // On a fresh sign-in, wait for the first sync's real spaces instead of redirecting to the temporary `owner_id: 'local'`
  // placeholder created by `repo.init()`, which vanishes once `/api/vaults` returns and strands the page on "Not found".
  if (!spaceVault || (spaceVault.owner_id === 'local' && sync.state !== 'offline')) return null;
  const to = !locked.has(spaceVault.id)
    ? spacePath(spaceVault, filter.sort)
    : journalPath({ ...filter, vaultId: spaceVault.id });
  return <Navigate to={to} replace />;
}

/**
 * A phone's first page: its spaces, in their folders, with the views and tags beside them, as the sidebar has them, and
 * the account and its settings, all as tabs at its foot. It's the phone's only way around, with Search in its title bar
 * and New note, into Quick notes, floating at its foot; the Account tab has neither.
 */
function SpacesHome() {
  const newNote = useNewNote();
  const [picked, pickTab] = useSidebarTab();
  // Counted as the panel counts them: a hidden space stays out until it's unlocked.
  const spaces = useCardsSelect((v) => v.vaults.filter((x) => !(x.hidden && v.locked.has(x.id))).length);
  const tab = shownTab(picked, spaces, true);
  // Back from another tab goes to the first one (Spaces, or More with a single space) before it leaves the app, as a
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
      <FilterPanel account={{ icon: <AccountIcon />, panel: <Suspense fallback={null}><AccountTab /></Suspense> }} />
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
/** How long after a feed is opened, clicked again or refreshed what arrives still belongs to that visit: opening the app shows this device's copy first, and the sync brings the rest a moment later. */
const FEED_VISIT_SETTLES_MS = 15_000;
function useWide() {
  return useMediaQuery(WIDE, true);
}

const NEWSROOM_MODE_MAP: Record<NewsroomMode, true> = {
  'for-you': true,
  briefing: true,
  'high-signal': true,
  visual: true,
  explore: true,
  stream: true,
};

function parseNewsroomModeParam(search: string): NewsroomMode | null {
  const raw = new URLSearchParams(search).get('mode');
  return raw && raw in NEWSROOM_MODE_MAP ? (raw as NewsroomMode) : null;
}

function parseFeedTopicParam(search: string): string {
  return normalizeFeedTopic(new URLSearchParams(search).get('topic'));
}

function parseFeedGenderParam(search: string): FeedGenderFilter {
  return normalizeFeedGenderFilter(new URLSearchParams(search).get('gender'));
}

function parseFeedUrlFilters(search: string): {
  source: string;
  category: FeedCategoryFilter | null;
  read: 'unread' | 'read' | 'all';
  readSort: 'read-time' | 'rank';
  time: FeedTimeRange;
  pinned: boolean;
  saved: boolean;
  sensitive: boolean;
  streamSort: 'newest' | 'hot' | 'oldest';
} {
  const p = new URLSearchParams(search);
  const source = (p.get('source') ?? '').trim();
  const cat = (p.get('cat') ?? '').trim();
  const catSrc = (p.get('catSrc') ?? '').trim() || undefined;
  const rawRead = p.get('read');
  const read = rawRead === 'read' || rawRead === 'all' ? rawRead : 'unread';
  const readSort = p.get('rsort') === 'rank' ? 'rank' : 'read-time';
  const time = parseFeedTimeRange(p.get('time'));
  const pinned = p.get('pinned') === '1';
  const saved = p.get('saved') === '1';
  const sensitive = p.get('sensitive') === '1';
  const rawSort = p.get('fsort');
  const streamSort = rawSort === 'hot' || rawSort === 'oldest' ? rawSort : 'newest';
  return {
    source,
    category: cat ? { category: cat, ...(catSrc ? { sourceKey: catSrc } : {}) } : null,
    read,
    readSort,
    time,
    pinned,
    saved,
    sensitive,
    streamSort,
  };
}

/** The journal itself, or on the Archive (`filter.archived`), the entries put away out of it. */
function JournalStream() {
  const index = useCardsSelect((v) => v.index);
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const sharedInto = useCardsSelect((v) => v.sharedInto);
  const { locks, accountId, keyring, engine, repo } = useServices();
  const toast = useToast();
  const endAiSessionOnLock = useEndAiSessionOnLock();
  const viewOnly = useViewOnly();
  const today = useToday();
  const filter = useJournalFilter();
  const diary = diaryVault(vaults, accountId);
  const tag = index.tags.find((t) => t.id === filter.tagId);
  const vault = vaults.find((v) => v.id === filter.vaultId);
  const filtered = isFiltered(filter);
  const vaultLocked = !!vault && locked.has(vault.id);
  const lockedDisplay = vault ? resolveLockedDisplay(vault, vaultLocked) : null;
  const scheduleView = !!filter.reminder;
  const pinnedEntries = useMemo(() => {
    if (!vault || vaultLocked || vault.withheld || filter.archived || filter.template || scheduleView || filter.board) return [];
    return index.live
      .filter(
        (c): c is NoteCard | TodoCard =>
          c.type !== 'tag' && !c.archived && !c.template && !!c.pinnedAt && (c.vaultId === vault.id || !!sharedInto.get(c.id)?.includes(vault.id)),
      )
      .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  }, [vault, vaultLocked, filter.archived, filter.template, scheduleView, filter.board, index.live, sharedInto]);
  const openReadableVaultId = vault && !vaultLocked && !vault.withheld ? vault.id : null;
  const feedSpace = !!vault && isFeedSpace(vault);
  const inFeedSpace = feedSpace && !!openReadableVaultId && !filter.archived && !filter.template && !scheduleView;
  const spaceHasFeeds = useMemo(() => {
    if (!openReadableVaultId) return false;
    if (feedSpace) return true;
    return index.live.some((c) => c.type !== 'tag' && !c.archived && !c.template && c.vaultId === openReadableVaultId && !!c.feed);
  }, [openReadableVaultId, feedSpace, index.live]);
  // Feed-linked spaces and the unified Feeds view scroll top-to-bottom (newest at the top) like normal news/social feeds.
  const isFeedStream = !!filter.feeds || feedSpace || (!!openReadableVaultId && spaceHasFeeds && !isChatSpace(vault!));
  const defaultSort: StreamSort = isFeedStream ? 'newest' : filter.status === 'upcoming' ? 'due' : 'written';
  const effectiveSort: StreamSort = filter.sort ?? defaultSort;

  const navigate = useNavigate();
  const location = useLocation();

  // Lightweight feed-native filters inside a dedicated Feed Space & unified Feeds view.
  // Stored in URL query params (via replace: true) so Back from a post, Space Settings, or browser Back never wipes filters or sort.
  const [feedFilterHost, setFeedFilterHost] = useState<HTMLDivElement | null>(null);
  const urlFeedFilters = useMemo(() => parseFeedUrlFilters(location.search), [location.search]);
  const feedSourceFilter = urlFeedFilters.source;
  const feedCategoryFilter = urlFeedFilters.category;
  const feedReadFilter = urlFeedFilters.read;
  const feedReadSort = urlFeedFilters.readSort;
  const feedTimeRange = urlFeedFilters.time;
  const feedPinnedOnly = urlFeedFilters.pinned;
  const feedSavedOnly = urlFeedFilters.saved;
  const feedShowSensitive = urlFeedFilters.sensitive;
  const feedStreamSort = urlFeedFilters.streamSort;
  const { saved: savedFeedMap } = useFeedInteractions(accountId);

  const readLiveSearch = useCallback(
    () => (typeof window !== 'undefined' && window.location.pathname === location.pathname ? window.location.search : location.search),
    [location.pathname, location.search],
  );

  const updateFeedQueryParams = useCallback(
    (patch: Record<string, string | null | undefined>) => {
      const currentSearch = readLiveSearch();
      const nextParams = new URLSearchParams(currentSearch);
      for (const [k, v] of Object.entries(patch)) {
        if (v) nextParams.set(k, v);
        else nextParams.delete(k);
      }
      const nextSearch = nextParams.toString();
      const target = nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname;
      if (`${location.pathname}${currentSearch}` !== target) {
        void navigate(target, { replace: true });
      }
    },
    [location.pathname, readLiveSearch, navigate],
  );

  const setFeedCategoryFilter = useCallback(
    (next: FeedCategoryFilter | null | ((cur: FeedCategoryFilter | null) => FeedCategoryFilter | null)) => {
      const val = typeof next === 'function' ? next(urlFeedFilters.category) : next;
      updateFeedQueryParams({ cat: val?.category || null, catSrc: val?.sourceKey || null });
    },
    [urlFeedFilters.category, updateFeedQueryParams],
  );
  const setFeedReadSort = useCallback(
    (next: 'read-time' | 'rank') => updateFeedQueryParams({ rsort: next === 'rank' ? 'rank' : null }),
    [updateFeedQueryParams],
  );
  const setFeedTimeRange = useCallback(
    (next: FeedTimeRange) => updateFeedQueryParams({ time: next === 'all' ? null : next }),
    [updateFeedQueryParams],
  );
  const setFeedPinnedOnly = useCallback(
    (next: boolean) => updateFeedQueryParams({ pinned: next ? '1' : null }),
    [updateFeedQueryParams],
  );
  const setFeedSavedOnly = useCallback(
    (next: boolean) => updateFeedQueryParams({ saved: next ? '1' : null }),
    [updateFeedQueryParams],
  );
  const setFeedShowSensitive = useCallback(
    (next: boolean) => updateFeedQueryParams({ sensitive: next ? '1' : null }),
    [updateFeedQueryParams],
  );
  const setFeedStreamSort = useCallback(
    (next: 'newest' | 'hot' | 'oldest') => updateFeedQueryParams({ fsort: next === 'newest' ? null : next }),
    [updateFeedQueryParams],
  );

  const [sessionReadSnapshot, setSessionReadSnapshot] = useState<ReadonlySet<string>>(() => getReadFeedIdsSnapshot());
  const readFeedIds = useReadFeedIds();
  const readFeedTimes = useReadFeedTimes();
  const [syncingFeeds, setSyncingFeeds] = useState(false);
  const [refreshingFeed, setRefreshingFeed] = useState(false);
  const [feedRefreshSeq, setFeedRefreshSeq] = useState(0);
  const feedSyncMountedRef = useRef(true);
  const feedSyncGenRef = useRef(0);
  const feedRefreshGenRef = useRef(0);
  useEffect(() => {
    feedSyncMountedRef.current = true;
    return () => {
      feedSyncMountedRef.current = false;
      feedSyncGenRef.current++;
      feedRefreshGenRef.current++;
    };
  }, []);
  useEffect(() => {
    feedSyncGenRef.current++;
    feedRefreshGenRef.current++;
    setSessionReadSnapshot(getReadFeedIdsSnapshot());
    setSyncingFeeds(false);
    setRefreshingFeed(false);
  }, [openReadableVaultId, filter.feeds, accountId]);

  // Posts read on another device leave Unread as the app is opened or come back to, while nothing is being read yet;
  // after that they're only marked, and move at the next refresh, as those read here do.
  useEffect(() => {
    let backAt = Date.now();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') backAt = Date.now();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const stop = subscribeRemoteFeedReads(({ read, unread }) => {
      if (Date.now() - backAt >= FEED_VISIT_SETTLES_MS || window.scrollY >= 40) return;
      // Only those: one just opened here stays where it is.
      setSessionReadSnapshot((was) => {
        const next = new Set(was);
        for (const id of read) next.add(id);
        for (const id of unread) next.delete(id);
        return next;
      });
    });
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const handleFeedReadFilterChange = useCallback(
    (next: 'unread' | 'read' | 'all') => {
      setSessionReadSnapshot(getReadFeedIdsSnapshot());
      updateFeedQueryParams({ read: next === 'unread' ? null : next });
    },
    [updateFeedQueryParams],
  );

  // The title bar's search narrows what the filter shows, as words are typed. The newest found are at the foot in written order.
  // The field takes the title's place, so it names the space it searches.
  const search = usePageSearch({ placeholder: vault && !filter.archived && !filter.template ? `Search ${vault.name}` : 'Search entries', fromFoot: effectiveSort === 'written' && !filter.board, off: vaultLocked });
  const { words, found } = search;
  const { reminders: activeReminders, scheduled: activeScheduled } = useEntryRemindersState(scheduleView);
  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const remindedCardIds = useMemo(() => {
    if (!scheduleView) return null;
    const allowedVaults = filter.vaultIds ? new Set(filter.vaultIds) : null;
    const set = new Set<string>();
    for (const r of activeReminders) {
      if (filter.vaultId && r.vaultId !== filter.vaultId) continue;
      if (!filter.vaultId && allowedVaults && !allowedVaults.has(r.vaultId)) continue;
      const rv = vaultById.get(r.vaultId);
      if (rv?.hidden && locked.has(rv.id)) continue;
      set.add(r.cardId);
    }
    return set;
  }, [scheduleView, activeReminders, filter.vaultId, filter.vaultIds, vaultById, locked]);

  // Decode unlocked E2EE scheduled payloads only for items in vault scope when filtering/searching inside `Type: Reminders`.
  const [decodedSchedCards, setDecodedSchedCards] = useState<ReadonlyMap<string, NoteCard | TodoCard | null>>(() => new Map());
  const needle = words.trim().toLowerCase();
  const needsSchedFilter = !!(filter.has || filter.when || filter.tagId || needle);
  const scopedScheduled = useMemo(() => {
    if (!scheduleView) return [];
    const allowedVaults = filter.vaultIds ? new Set(filter.vaultIds) : null;
    return activeScheduled.filter((s) => {
      if (filter.vaultId && s.vaultId !== filter.vaultId) return false;
      if (!filter.vaultId && allowedVaults && !allowedVaults.has(s.vaultId)) return false;
      const sv = vaultById.get(s.vaultId);
      if (sv?.hidden && locked.has(sv.id)) return false;
      return true;
    });
  }, [scheduleView, activeScheduled, filter.vaultId, filter.vaultIds, vaultById, locked]);

  // Parse plaintext scheduled cards once per scopedScheduled change (not on every search keystroke).
  const parsedPlainSched = useMemo(() => {
    if (!scheduleView || !needsSchedFilter) return new Map<string, NoteCard | TodoCard | null>();
    const map = new Map<string, NoteCard | TodoCard | null>();
    for (const s of scopedScheduled) {
      if (locked.has(s.vaultId) || s.payload.startsWith('e1:')) continue;
      try {
        map.set(`${s.id}:${s.payload}`, scheduledToCard(s, parsePayload(s.payload)));
      } catch {
        map.set(`${s.id}:${s.payload}`, null);
      }
    }
    return map;
  }, [scheduleView, needsSchedFilter, scopedScheduled, locked]);

  useEffect(() => {
    if (!scheduleView || !needsSchedFilter) {
      setDecodedSchedCards((prev) => (prev.size ? new Map() : prev));
      return;
    }
    const cipherItems = scopedScheduled.filter((s) => s.payload.startsWith('e1:') && !locked.has(s.vaultId));
    if (!cipherItems.length) {
      setDecodedSchedCards((prev) => (prev.size ? new Map() : prev));
      return;
    }
    let live = true;
    void Promise.all(
      cipherItems.map(async (s) => {
        const decoded = await keyring.decode(s.payload, { id: s.id, vaultId: s.vaultId }).catch(() => null);
        return [`${s.id}:${s.payload}`, scheduledToCard(s, decoded)] as const;
      }),
    ).then((entries) => {
      if (live) setDecodedSchedCards(new Map(entries));
    });
    return () => {
      live = false;
    };
  }, [scheduleView, needsSchedFilter, scopedScheduled, locked, keyring]);

  const visibleScheduled = useMemo(() => {
    if (!scheduleView) return [];
    const matchCard = needsSchedFilter
      ? entryMatcher(
          {
            vaultId: filter.vaultId,
            vaultIds: filter.vaultIds,
            has: filter.has,
            tagId: filter.tagId,
          },
          today,
          sharedInto,
        )
      : null;
    const schedRange = filter.when ? whenRangeForScheduled(filter.when, today) : null;
    const out = scopedScheduled.filter((s) => {
      if (needsSchedFilter) {
        if (locked.has(s.vaultId)) return false;
        const key = `${s.id}:${s.payload}`;
        const card = s.payload.startsWith('e1:') ? (decodedSchedCards.get(key) ?? null) : (parsedPlainSched.get(key) ?? null);
        if (!card) return false;
        if (matchCard && !matchCard(card)) return false;
        if (schedRange) {
          const day = toDateKey(new Date(s.sendAt));
          if (day < schedRange[0] || day > schedRange[1]) return false;
        }
        if (needle) {
          const hay = `${cardPayloadTitle(card)} ${plainText(card.content)}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
      }
      return true;
    });
    return effectiveSort === 'newest' ? [...out].reverse() : out;
  }, [scheduleView, scopedScheduled, filter.vaultId, filter.vaultIds, filter.has, filter.when, filter.tagId, effectiveSort, locked, needsSchedFilter, needle, decodedSchedCards, parsedPlainSched, today, sharedInto]);
  // Worked out again only when the cards, the filter, the day or what's found change: not on every redraw, a
  // keystroke in the search field that finds the same entries or a pick included.
  const filterKey = `${JSON.stringify(filter)}|${effectiveSort}`;
  const vaultChats = useMemo(() => new Map(vaults.map((v) => [v.id, v.chat])), [vaults]);
  const showFeedNewsroom = !!filter.feeds || inFeedSpace;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const listed = useMemo(() => {
    if (scheduleView && remindedCardIds) {
      const remFilter = {
        vaultId: filter.vaultId,
        vaultIds: filter.vaultIds,
        sort: effectiveSort,
        has: filter.has,
        when: filter.when,
        tagId: filter.tagId,
      };
      const base = streamItems(index, remFilter, today, sharedInto, vaultChats).filter((i) => remindedCardIds.has(i.card.id));
      const seen = new Set(base.map((i) => i.card.id));
      const matchExtra = entryMatcher(remFilter, today, sharedInto);
      for (const id of remindedCardIds) {
        if (seen.has(id)) continue;
        const c = index.byId.get(id);
        if (!c || c.type === 'tag' || c.deleted || !matchExtra(c)) continue;
        if (
          c.feed &&
          (isFeedCardSensitive(c.feed, vaultChats.get(c.vaultId)?.feed) ||
            (filter.vaultId && isFeedCardSensitive(c.feed, vaultChats.get(filter.vaultId)?.feed)))
        ) {
          continue;
        }
        const at = c.createdAt;
        base.push({ card: c, day: toDateKey(new Date(at)), at });
      }
      return base;
    }
    return streamItems(index, { ...filter, sort: effectiveSort }, today, sharedInto, vaultChats, undefined, {
      includeSensitive: showFeedNewsroom,
    });
  }, [index, filterKey, today, sharedInto, scheduleView, remindedCardIds, vaultChats, showFeedNewsroom]);
  // A shared space's comings and goings, as lines among its entries, as a chat shows them: only in the whole space
  // in the order written, not narrowed or searched.
  const eventsShown = !!vault && (vault.members ?? 1) > 1 && !vaultLocked && !vault.withheld && !isNarrowed(filter) && effectiveSort === 'written' && !filter.board && !found;
  const events = useSpaceEvents(eventsShown ? vault.id : null, vault?.members, vault?.name);
  const all = useMemo(() => (found ? listed.filter((i) => found.has(i.card.id)) : events.length ? withEvents(listed, events, accountId) : listed), [listed, found, events, accountId]);
  // Shown as a board, by todo state or by a group that still has tags; otherwise the board asks which.
  const board = useBoardKind(filter, all);
  // In the list, a stack's entries are in it; the board shows each on its own.
  const items = useMemo(() => (filter.board && !inFeedSpace ? all : foldStacks(all, stacksOf(index))), [all, filter.board, inFeedSpace, index]);
  const feedTopicFilter = showFeedNewsroom ? parseFeedTopicParam(location.search) : '';
  const feedGenderFilter = showFeedNewsroom ? parseFeedGenderParam(location.search) : '';
  const clearFeedScopeFlag = Boolean((location.state as { clearFeedScope?: boolean } | null)?.clearFeedScope);
  useEffect(() => {
    if (!clearFeedScopeFlag || !feedTopicFilter) return;
    // Strip source/category scope and one-shot `clearFeedScope` marker atomically so Back/reload preserves the topic view.
    const currentSearch = readLiveSearch();
    const nextParams = new URLSearchParams(currentSearch);
    nextParams.delete('source');
    nextParams.delete('cat');
    nextParams.delete('catSrc');
    const nextSearch = nextParams.toString();
    const rest =
      location.state && typeof location.state === 'object'
        ? Object.fromEntries(Object.entries(location.state as Record<string, unknown>).filter(([k]) => k !== 'clearFeedScope'))
        : null;
    void navigate(nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname, {
      replace: true,
      state: rest && Object.keys(rest).length ? rest : null,
    });
  }, [clearFeedScopeFlag, feedTopicFilter, location.key, location.pathname, readLiveSearch, location.state, navigate]);
  const handleFeedTopicFilterChange = useCallback(
    (nextTopic: string) => {
      const clean = normalizeFeedTopic(nextTopic);
      const currentSearch = readLiveSearch();
      const nextParams = new URLSearchParams(currentSearch);
      if (clean) nextParams.set('topic', clean);
      else nextParams.delete('topic');
      const nextSearch = nextParams.toString();
      const target = nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname;
      if (`${location.pathname}${currentSearch}` !== target) {
        void navigate(target, { replace: true });
      }
    },
    [location.pathname, readLiveSearch, navigate],
  );
  const handleFeedGenderFilterChange = useCallback(
    (nextGender: FeedGenderFilter) => {
      const clean = normalizeFeedGenderFilter(nextGender);
      const currentSearch = readLiveSearch();
      const nextParams = new URLSearchParams(currentSearch);
      if (clean) nextParams.set('gender', clean);
      else nextParams.delete('gender');
      const nextSearch = nextParams.toString();
      const target = nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname;
      if (`${location.pathname}${currentSearch}` !== target) {
        void navigate(target, { replace: true });
      }
    },
    [location.pathname, readLiveSearch, navigate],
  );
  const showDcardGenderFilter = useMemo(() => {
    if (!showFeedNewsroom) return false;
    if (feedGenderFilter) return true;
    if (filter.feedPlatform === 'dcard') return true;
    if (inFeedSpace && (vault?.chat?.feed?.dcardBoards?.length ?? 0) > 0) return true;
    return items.some((it) => it.card.feed?.platform === 'dcard');
  }, [showFeedNewsroom, feedGenderFilter, filter.feedPlatform, inFeedSpace, vault?.chat?.feed?.dcardBoards, items]);
  const defaultNewsroomMode: NewsroomMode = inFeedSpace && vault?.chat?.feed?.defaultMode === 'latest' ? 'stream' : 'for-you';
  const [newsroomMode, setNewsroomMode] = useState<NewsroomMode>(() => parseNewsroomModeParam(location.search) ?? defaultNewsroomMode);
  useEffect(() => {
    const paramMode = parseNewsroomModeParam(location.search);
    setNewsroomMode(paramMode ?? defaultNewsroomMode);
  }, [location.search, filter.vaultId, defaultNewsroomMode]);
  const handleNewsroomModeChange = useCallback(
    (next: NewsroomMode) => {
      setNewsroomMode(next);
      // Read live search only when window matches this route (avoid reading empty search while backgrounded under EntrySheet).
      const currentSearch = readLiveSearch();
      const nextParams = new URLSearchParams(currentSearch);
      if (next === defaultNewsroomMode) nextParams.delete('mode');
      else nextParams.set('mode', next);
      if (next !== 'briefing') nextParams.delete('window');
      const nextSearch = nextParams.toString();
      const target = nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname;
      if (`${location.pathname}${currentSearch}` !== target) {
        void navigate(target, { replace: true });
      }
    },
    [location.pathname, readLiveSearch, navigate, defaultNewsroomMode],
  );
  const inNewsroomPanel = showFeedNewsroom && newsroomMode !== 'stream';
  const feedSpaceSources = useMemo(() => {
    if (!inFeedSpace) return [] as Array<{ key: string; label: string; count: number }>;
    const counts = new Map<string, number>();
    for (const item of items) {
      const k = feedSourceKey(item.card.feed);
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const vaultNameLow = vault?.name.trim().toLowerCase() ?? '';
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 50)
      .map(([key, count]) => {
        let label = formatFeedSourceKeyLabel(key) || key;
        if (label.toLowerCase().startsWith('ptt ') && vaultNameLow.startsWith('ptt')) {
          label = label.slice(4);
        } else if (label.toLowerCase().startsWith('dcard ') && vaultNameLow.startsWith('dcard')) {
          label = label.slice(6);
        }
        if (isFeedSourceKeySensitive(key, vault?.chat?.feed)) label = `${label} · Sensitive`;
        return { key, label, count };
      });
  }, [inFeedSpace, items, vault?.name, vault?.chat?.feed]);
  const hasSensitiveBoards = useMemo(() => {
    if (!showFeedNewsroom) return false;
    if (inFeedSpace) return (vault?.chat?.feed?.sensitiveSources?.length ?? 0) > 0;
    return vaults.some((v) => !v.withheld && !locked.has(v.id) && isFeedSpace(v) && (v.chat?.feed?.sensitiveSources?.length ?? 0) > 0);
  }, [showFeedNewsroom, inFeedSpace, vault?.chat?.feed?.sensitiveSources, vaults, locked]);
  const isSelectedSourceSensitive = useMemo(() => {
    if (!inFeedSpace || !feedSourceFilter) return false;
    return isFeedSourceKeySensitive(feedSourceFilter, vault?.chat?.feed);
  }, [inFeedSpace, feedSourceFilter, vault?.chat?.feed]);
  const effectiveFeedShowSensitive = feedShowSensitive || isSelectedSourceSensitive;
  const hasSavedFeeds = useMemo(() => {
    if (!showFeedNewsroom || savedFeedMap.size === 0) return false;
    return items.some((item) => {
      if (!savedFeedMap.has(item.card.id)) return false;
      if (
        !effectiveFeedShowSensitive &&
        (isFeedCardSensitive(item.card.feed, vaultById.get(item.card.vaultId)?.chat?.feed) ||
          (inFeedSpace && isFeedCardSensitive(item.card.feed, vault?.chat?.feed)))
      ) {
        return false;
      }
      return true;
    });
  }, [showFeedNewsroom, items, savedFeedMap, effectiveFeedShowSensitive, vaultById, inFeedSpace, vault?.chat?.feed]);
  const visiblePinnedEntries = useMemo(() => {
    if (effectiveFeedShowSensitive) return pinnedEntries;
    return pinnedEntries.filter(
      (c) =>
        !isFeedCardSensitive(c.feed, vaultById.get(c.vaultId)?.chat?.feed) &&
        !(inFeedSpace && isFeedCardSensitive(c.feed, vault?.chat?.feed)),
    );
  }, [inFeedSpace, effectiveFeedShowSensitive, pinnedEntries, vaultById, vault?.chat?.feed]);

  const [feedTimeTick, setFeedTimeTick] = useState(0);
  useEffect(() => {
    if (!inFeedSpace || feedTimeRange === 'all') return;
    const timer = window.setInterval(() => setFeedTimeTick((t) => t + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [inFeedSpace, feedTimeRange]);

  const { feedFilteredItems, feedReadCount, feedReadHiddenCount, feedPendingReadSweepCount, feedSensitiveHiddenCount } = useMemo(() => {
    if (!showFeedNewsroom) {
      return {
        feedFilteredItems: items,
        feedReadCount: 0,
        feedReadHiddenCount: 0,
        feedPendingReadSweepCount: 0,
        feedSensitiveHiddenCount: 0,
      };
    }
    const timeMs = inFeedSpace ? feedTimeRangeMs(feedTimeRange) : 0;
    const cutoff = timeMs > 0 ? Date.now() - timeMs : 0;
    let sensitiveHidden = 0;
    let preRead = items;
    if (
      !effectiveFeedShowSensitive ||
      (inFeedSpace && (feedSourceFilter || cutoff > 0 || feedPinnedOnly)) ||
      feedSavedOnly ||
      feedCategoryFilter ||
      feedTopicFilter ||
      feedGenderFilter
    ) {
      preRead = items.filter((item) => {
        const c = item.card;
        const srcKey = feedSourceKey(c.feed);
        if (inFeedSpace && feedSourceFilter && srcKey !== feedSourceFilter) return false;
        if (feedCategoryFilter && !matchesFeedCategoryFilter(feedCategoryFilter, parseFeedTitle(c.feed, c.title).category, srcKey)) return false;
        if (feedTopicFilter && !matchesFeedTopicFilter(feedTopicFilter, c)) return false;
        if (feedGenderFilter && !matchesFeedGenderFilter(feedGenderFilter, c)) return false;
        if (cutoff > 0 && c.createdAt < cutoff) return false;
        if (inFeedSpace && feedPinnedOnly && !(c.pinnedAt && c.pinnedAt > 0)) return false;
        if (feedSavedOnly && !savedFeedMap.has(c.id)) return false;
        if (
          !effectiveFeedShowSensitive &&
          (isFeedCardSensitive(c.feed, vaultById.get(c.vaultId)?.chat?.feed) ||
            (inFeedSpace && isFeedCardSensitive(c.feed, vault?.chat?.feed)))
        ) {
          const matchesReadFilter =
            feedReadFilter === 'all' ||
            (feedSavedOnly && feedReadFilter === 'unread') ||
            (feedReadFilter === 'unread'
              ? !(sessionReadSnapshot.has(c.id) && readFeedIds.has(c.id))
              : readFeedIds.has(c.id));
          if (matchesReadFilter) sensitiveHidden++;
          return false;
        }
        return true;
      });
    }
    let readCount = 0;
    let hiddenReadCount = 0;
    for (const item of preRead) {
      const isRead = readFeedIds.has(item.card.id);
      if (isRead) {
        readCount++;
        if (!feedSavedOnly && sessionReadSnapshot.has(item.card.id)) hiddenReadCount++;
      }
    }
    let out = preRead;
    // When viewing Saved posts, bypass only the default 'unread' auto-hide so saved read posts stay visible,
    // while still honoring an explicit 'read' selection.
    if (!feedSavedOnly && feedReadFilter === 'unread' && hiddenReadCount > 0) {
      // Only hide posts already read BEFORE the current session/refresh (and still read now) so reading never yanks a post mid-scroll,
      // while marking a post unread immediately brings it back.
      out = preRead.filter((item) => !(sessionReadSnapshot.has(item.card.id) && readFeedIds.has(item.card.id)));
    } else if (feedReadFilter === 'read') {
      out = preRead.filter((item) => readFeedIds.has(item.card.id));
    }
    if (feedSavedOnly && newsroomMode === 'stream' && feedReadSort === 'read-time') {
      const savedAt = (item: (typeof out)[number]) => savedFeedMap.get(item.card.id) ?? 0;
      out = [...out].sort((a, b) => savedAt(b) - savedAt(a) || b.card.createdAt - a.card.createdAt);
    } else if ((feedReadFilter === 'read' || feedSavedOnly) && newsroomMode === 'stream') {
      const nowMs = Date.now();
      out = [...out].sort((a, b) => {
        if (feedReadSort === 'read-time') {
          const ra = readFeedTimes.get(a.card.id) ?? 0;
          const rb = readFeedTimes.get(b.card.id) ?? 0;
          if (rb !== ra) return rb - ra;
          return b.card.createdAt - a.card.createdAt;
        }
        const engA = computeRawEngagement(a.card.feed);
        const engB = computeRawEngagement(b.card.feed);
        const va = engA !== null ? computePostVelocity(engA, Math.max(0, nowMs - a.card.createdAt)) : 0;
        const vb = engB !== null ? computePostVelocity(engB, Math.max(0, nowMs - b.card.createdAt)) : 0;
        if (vb !== va) return vb - va;
        const pa = a.card.feed?.pttPushScore ?? a.card.feed?.dcardLikeCount ?? 0;
        const pb = b.card.feed?.pttPushScore ?? b.card.feed?.dcardLikeCount ?? 0;
        if (pb !== pa) return pb - pa;
        return b.card.createdAt - a.card.createdAt;
      });
    } else if (inFeedSpace && newsroomMode === 'stream' && feedStreamSort !== 'newest') {
      const nowMs = Date.now();
      out = [...out].sort((a, b) => {
        if (feedStreamSort === 'oldest') return a.card.createdAt - b.card.createdAt;
        const engA = computeRawEngagement(a.card.feed);
        const engB = computeRawEngagement(b.card.feed);
        const va = engA !== null ? computePostVelocity(engA, Math.max(0, nowMs - a.card.createdAt)) : 0;
        const vb = engB !== null ? computePostVelocity(engB, Math.max(0, nowMs - b.card.createdAt)) : 0;
        if (vb !== va) return vb - va;
        const pa = a.card.feed?.pttPushScore ?? a.card.feed?.dcardLikeCount ?? 0;
        const pb = b.card.feed?.pttPushScore ?? b.card.feed?.dcardLikeCount ?? 0;
        if (pb !== pa) return pb - pa;
        return b.card.createdAt - a.card.createdAt;
      });
    }
    const pendingReadSweepCount = !feedSavedOnly && feedReadFilter === 'unread' ? Math.max(0, readCount - hiddenReadCount) : 0;
    return {
      feedFilteredItems: out,
      feedReadCount: readCount,
      feedReadHiddenCount: hiddenReadCount,
      feedPendingReadSweepCount: pendingReadSweepCount,
      feedSensitiveHiddenCount: sensitiveHidden,
    };
  }, [
    showFeedNewsroom,
    inFeedSpace,
    items,
    feedSourceFilter,
    feedCategoryFilter,
    feedTopicFilter,
    feedGenderFilter,
    feedTimeRange,
    feedTimeTick,
    feedRefreshSeq,
    feedPinnedOnly,
    feedSavedOnly,
    savedFeedMap,
    effectiveFeedShowSensitive,
    vaultById,
    vault?.chat?.feed,
    feedReadFilter,
    feedReadSort,
    readFeedIds,
    readFeedTimes,
    sessionReadSnapshot,
    newsroomMode,
    feedStreamSort,
  ]);
  const [latestTopicCardIds, setLatestTopicCardIds] = useState<ReadonlySet<string> | null>(null);
  const visibleStreamItems = useMemo(() => {
    if (!showFeedNewsroom) return items;
    return latestTopicCardIds ? feedFilteredItems.filter((item) => latestTopicCardIds.has(item.card.id)) : feedFilteredItems;
  }, [showFeedNewsroom, items, feedFilteredItems, latestTopicCardIds]);
  const order = useMemo(
    () => (board && !inFeedSpace ? board.columns.flatMap((c) => c.items.map((i) => i.card.id)) : visibleStreamItems.flatMap((i) => (isEventLine(i.card.id) ? [] : [i.card.id]))),
    [board, inFeedSpace, visibleStreamItems],
  );
  const selection = useSelectionState(order);
  useEffect(() => {
    if (inNewsroomPanel && selection.selecting) selection.clear();
  }, [inNewsroomPanel, selection]);
  useEntryShortcuts(selection, filter, !vaultLocked && !inNewsroomPanel);
  const [replyingTo, setReplyingTo] = useState<ReplyTarget | null>(null);
  const replyStateId = (location.state as ShowState | null)?.replyTo;
  useEffect(() => {
    if (vaultLocked || (replyingTo && locked.has(replyingTo.card.vaultId))) setReplyingTo(null);
  }, [vaultLocked, replyingTo, locked]);
  useEffect(() => {
    if (!replyStateId) setReplyingTo(null);
    // Only reset reply target when navigating to a different filter/space without a new replyTo target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);
  useEffect(() => {
    if (!replyStateId) return;
    const target = index.byId.get(replyStateId);
    if (!target || target.type === 'tag' || target.deleted || target.archived) return;
    setReplyingTo({ card: target });
    const showId = (location.state as ShowState | null)?.show;
    void navigate(`${location.pathname}${location.search}`, { replace: true, state: showId ? ({ show: showId } satisfies ShowState) : null });
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.composer__prose')?.focus();
    });
  }, [replyStateId, index, location.pathname, location.search, location.state, navigate]);
  // Saved Messages is one's own alone: a feed down one side, as Telegram shows it, not a chat of two sides.
  const chatRoom = !!vault && isChatSpace(vault) && !isSavedMessages(vault) && effectiveSort === 'written' && !filter.board;
  // A chat with one other person: its entries don't say who wrote them. Who else wrote in it is counted (up to two)
  // only for a chat that doesn't say, a Telegram chat linked before that was kept.
  const oneOnOne = useMemo(() => {
    if (!vault || !isChatSpace(vault)) return false;
    const others = new Set<string>();
    if (vault.chat?.telegram?.personal === undefined)
      for (const card of index.byId.values()) {
        if (card.vaultId === vault.id && !card.deleted && card.author && card.author.id !== accountId) others.add(card.author.id);
        if (others.size > 1) break;
      }
    return isOneOnOne(vault, others.size);
  }, [vault, index, accountId]);
  const isSharedOpen = !!openReadableVaultId && (vault!.members ?? 1) > 1;
  const isTelegramOpen = !!openReadableVaultId && !!vault?.chat?.telegram && !isSavedMessages(vault!);
  const spaceMembers = useSpaceMembers(openReadableVaultId, vault?.members, accountId, vault?.my_alias);
  const spacePresence = useStablePresence(useSpacePresence(openReadableVaultId, isSharedOpen));
  const [roomInfoAnchor, setRoomInfoAnchor] = useState<DOMRect | null>(null);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const titleRef = useRef<HTMLSpanElement>(null);
  const tgPresence = useStablePresence(useTelegramChatPresence(accountId, isTelegramOpen ? openReadableVaultId : null));
  useEffect(() => {
    if (isTelegramOpen && openReadableVaultId) refreshTelegramChatPresence(accountId, openReadableVaultId);
  }, [accountId, isTelegramOpen, openReadableVaultId]);
  // Always show sender aliases when any member in the space is anonymous (even in a 2-member space) so people know who to @mention.
  const hasAnonymousMember = spaceMembers.some((m) => m.anonymous);
  const effectiveOneOnOne = oneOnOne && !hasAnonymousMember;
  const trackRead =
    !!openReadableVaultId &&
    ((vault!.members ?? 1) > 1 || (isChatSpace(vault!) && !isSavedMessages(vault!)) || spaceHasFeeds);
  const feedPlatformsPresent = useMemo(() => {
    if (!filter.feeds) return [] as FeedPlatform[];
    const present = new Set<FeedPlatform>();
    const scopeIds = filter.vaultIds?.length ? new Set(filter.vaultIds) : null;
    for (const card of index.live) {
      if (card.type !== 'tag' && !card.archived && !card.template && card.feed) {
        if (filter.vaultId) {
          const shared = sharedInto.get(card.id);
          if (card.vaultId !== filter.vaultId && !shared?.includes(filter.vaultId)) continue;
        } else if (scopeIds) {
          const shared = sharedInto.get(card.id);
          if (!scopeIds.has(card.vaultId) && !shared?.some((v) => scopeIds.has(v))) continue;
        }
        present.add(card.feed.platform);
      }
    }
    if (filter.feedPlatform) present.add(filter.feedPlatform);
    return FEED_PLATFORMS.map((p) => p.id).filter((id) => present.has(id));
  }, [filter.feeds, filter.vaultId, filter.vaultIds, filter.feedPlatform, index.live, sharedInto]);
  // Snapshot unread boundary once upon entering an unfiltered written-order chat/feed space, before `markVaultSeen` advances it.
  const unreadScopeKey =
    trackRead && !vault?.chat?.feed?.calmMode && !isNarrowed(filter) && effectiveSort === 'written' && !filter.board && !words
      ? `${accountId}:${vault!.id}`
      : null;
  const unreadSnap = useRef<{
    key: string | null;
    visit: number;
    divider: { beforeId: string; count: number } | null;
    ids: ReadonlySet<string>;
  }>({
    key: null,
    visit: 0,
    divider: null,
    ids: new Set(),
  });
  const [unreadDismissed, setUnreadDismissed] = useState(0);
  if (unreadSnap.current.key !== unreadScopeKey) {
    if (!unreadScopeKey) {
      unreadSnap.current = { key: null, visit: unreadSnap.current.visit + 1, divider: null, ids: new Set() };
    } else if (items.length > 0 && vault) {
      const prevSeen = getSeenEntry(accountId, vault.id);
      const isShared = (vault.members ?? 1) > 1;
      let divider: { beforeId: string; count: number } | null = null;
      const ids = new Set<string>();
      if (isShared || (prevSeen?.at ?? 0) > 0) {
        let beforeId: string | null = null;
        let count = 0;
        for (const item of items) {
          if (isEventLine(item.card.id) || item.card.service) continue;
          if (!item.card.feed && (!item.card.author || isOwnAuthor(item.card.author.id, accountId, vault))) continue;
          if (isNewSince(item.card, prevSeen)) {
            if (!beforeId) beforeId = item.card.id;
            count++;
            if (ids.size < 30) ids.add(item.card.id);
          }
        }
        if (beforeId && count > 0) divider = { beforeId, count };
      }
      unreadSnap.current = { key: unreadScopeKey, visit: unreadSnap.current.visit + 1, divider, ids };
    }
  }
  const activeUnreadDivider =
    unreadScopeKey && unreadSnap.current.key === unreadScopeKey && unreadDismissed !== unreadSnap.current.visit
      ? unreadSnap.current.divider
      : null;
  const unreadTranslateIds = unreadScopeKey && unreadSnap.current.key === unreadScopeKey ? unreadSnap.current.ids : undefined;
  // Mark a shared/Telegram chat space (or any space manually marked unread) read on open, and advance as new messages arrive
  // without wiping a manual "Mark as unread" flag set while the space is already open.
  const seenSpaceRef = useRef({ vaultId: '', latestAt: 0, refreshSeq: feedRefreshSeq, visitedAt: 0 });
  const reportedReadRef = useRef<{ vaultId: string; at: number }>({ vaultId: '', at: 0 });
  useEffect(() => {
    if (!openReadableVaultId) {
      seenSpaceRef.current = { vaultId: '', latestAt: 0, refreshSeq: feedRefreshSeq, visitedAt: 0 };
      return;
    }
    // For E2EE vaults, locked cards only expose `updatedAt` (createdAt is encrypted), so advance `seen` to `max(createdAt, updatedAt)`
    // while open so locking an E2EE space with edited entries never triggers a phantom unread badge.
    const isEncryptedOpen = !!vault?.encryption;
    let latestAt = 0;
    let latestFeedAt = 0;
    // The newest entry that isn't a feed post.
    let latestWrittenAt = 0;
    for (const item of listed) {
      const at = isEncryptedOpen ? Math.max(item.card.createdAt, item.card.updatedAt) : item.card.createdAt;
      if (at > latestAt) latestAt = at;
      if (item.card.feed) latestFeedAt = Math.max(latestFeedAt, item.card.feed.importedAt ?? 0);
      else if (at > latestWrittenAt) latestWrittenAt = at;
    }
    const was = seenSpaceRef.current;
    const justOpened = was.vaultId !== openReadableVaultId;
    const refreshed = !justOpened && was.refreshSeq !== feedRefreshSeq;
    const visitedAt = justOpened || refreshed ? Date.now() : Math.max(was.visitedAt, revisitedAt(openReadableVaultId));
    seenSpaceRef.current = { vaultId: openReadableVaultId, latestAt: latestWrittenAt, refreshSeq: feedRefreshSeq, visitedAt };

    const manual = isVaultManuallyUnread(accountId, openReadableVaultId);
    if (justOpened || refreshed) {
      if ((trackRead && latestAt > 0) || manual) {
        markVaultSeen(accountId, openReadableVaultId, latestAt || Date.now(), latestFeedAt);
      }
    } else if (trackRead && !manual) {
      // Messages are read as they come in while the space is open, as in a chat. Feed posts aren't: a feed left open on
      // one screen would keep marking hundreds as seen on every device. They count from the last visit, which is opening
      // the space, clicking it again or refreshing it, and what the sync that comes with it brings in.
      if (Date.now() - visitedAt < FEED_VISIT_SETTLES_MS) markVaultSeen(accountId, openReadableVaultId, latestAt, latestFeedAt);
      else if (latestWrittenAt > was.latestAt) markVaultSeen(accountId, openReadableVaultId, latestWrittenAt);
    }
    if (isSharedOpen && latestAt > 0) {
      if (reportedReadRef.current.vaultId !== openReadableVaultId || latestAt > reportedReadRef.current.at) {
        reportedReadRef.current = { vaultId: openReadableVaultId, at: latestAt };
        void reportVaultRead(openReadableVaultId, latestAt).catch(() => undefined);
      }
    }
    if (isTelegramOpen) {
      let maxTgId = 0;
      for (const item of listed) {
        const tid = item.card.telegram?.id;
        if (tid && tid > maxTgId) maxTgId = tid;
      }
      if (maxTgId > 0) markTelegramChatRead(accountId, openReadableVaultId, maxTgId);
    }
  }, [openReadableVaultId, isSharedOpen, isTelegramOpen, trackRead, listed, accountId, feedRefreshSeq]);
  // The space open here, for the journal to open at next time (`SpaceOrSpaces`). Never persist hidden spaces.
  const openSpace = location.pathname === '/journal' && vault && !vault.hidden ? vault.id : undefined;
  useEffect(() => {
    if (openSpace) rememberSpace(accountId, openSpace);
  }, [openSpace, accountId]);
  // Remember each list/feed space's full view URL (excluding transient search `q` and non-list default layouts)
  // so switching spaces or clicking Back from Space Settings restores applied filters and sort.
  const isJournalDefaultSpace = !!vault && (isFeedSpace(vault) || !vault.chat?.defaultLayout || vault.chat.defaultLayout === 'list');
  useEffect(() => {
    if (openReadableVaultId && isJournalDefaultSpace && location.pathname === '/journal' && !filter.archived && !filter.template) {
      const cleanParams = new URLSearchParams(location.search);
      cleanParams.delete('q');
      cleanParams.delete('sensitive');
      const qs = cleanParams.toString();
      rememberSpaceViewPath(accountId, openReadableVaultId, qs ? `${location.pathname}?${qs}` : location.pathname);
    }
  }, [accountId, openReadableVaultId, isJournalDefaultSpace, location.pathname, location.search, filter.archived, filter.template]);
  const [pendingJump, setPendingJump] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => setPendingJump(null), [filterKey]);
  // What a jump reads, kept current without changing `jumpToEntry`: the bubbles take it through `chatActions`, and a
  // new one on every edit or navigation would draw every bubble again past its `memo`.
  const jumpFrom = useRef({ index, items: visibleStreamItems, inNewsroomPanel, location });
  jumpFrom.current = { index, items: visibleStreamItems, inNewsroomPanel, location };
  const jumpToEntry = useCallback(
    (id: string) => {
      const { index, items, inNewsroomPanel, location } = jumpFrom.current;
      if (!inNewsroomPanel) {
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
      }
      const target = index.byId.get(id);
      if (target && target.type !== 'tag' && !target.deleted) void navigate(cardPath(target), { state: sheetState(location, target) });
    },
    [navigate],
  );
  const composerFilter = useMemo(() => ({ ...filter, sort: effectiveSort }), [filterKey]);
  const handleClearReply = useCallback(() => setReplyingTo(null), []);
  const handleSent = useCallback(() => setUnreadDismissed(unreadSnap.current.visit), []);
  const scheduledTail = useMemo(
    () =>
      scheduleView && visibleScheduled.length > 0 ? (
        <Suspense fallback={null}>
          <ScheduledStreamGroup items={visibleScheduled} chatRoom={chatRoom} showSpace={!filter.vaultId} />
        </Suspense>
      ) : undefined,
    [scheduleView, visibleScheduled, chatRoom, filter.vaultId],
  );
  const hideComposer = !!filter.archived || !!filter.feeds || feedSpace || !!filter.template;
  const chatActions = useMemo(
    () => ({
      reply: hideComposer ? undefined : (card: NoteCard | TodoCard, quote?: string) => setReplyingTo({ card, quote: normalizeReplyQuote(quote) }),
      jump: jumpToEntry,
    }),
    [hideComposer, jumpToEntry],
  );

  const selecting = selection.selecting;
  // The room-info popover is anchored to the title and the notifications dialog to the bell, which these replace.
  useEffect(() => {
    setRoomInfoAnchor(null);
    setNotifyOpen(false);
  }, [openReadableVaultId, selecting, filter.archived, filter.template]);
  // The list of entries, which keeps its own place once it has any, rather than the board or a vault's lock.
  const streamShown = !(vault && vaultLocked) && !vault?.withheld && !filter.board && !filter.template && !inNewsroomPanel && (items.length > 0 || visibleScheduled.length > 0);
  // How many entries are on screen, beside the title; while picking, the title says how many are picked.
  const shown = vaultLocked ? 0 : selecting ? order.length : order.length + visibleScheduled.length;
  const count = shown > 0 && (
    <span className="page__count" title={entries(shown)}>
      {selecting ? `of ${shown.toLocaleString()}` : shown.toLocaleString()}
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
  const archiveTitle = useSpacePlaceTitle(filter, 'Archive');
  const spaceBack = useSpaceBack(filter);
  const chrome = resolveSpaceChromeVisibility({
    hasSpace: !!vault,
    isFeedSpace: feedSpace,
    isAllFeedsView: !!filter.feeds,
    isLocked: vaultLocked,
    isWithheld: !!vault?.withheld,
    isArchivedView: !!filter.archived,
    isTemplatesView: !!filter.template,
    isScheduleView: scheduleView,
    isBoardView: !!filter.board,
    viewOnly,
    canPost: !vault || canPostWithRole(vault.role, vault.chat),
    isAdmin: !!vault && isVaultAdmin(vault.role),
    isSharedSpace: (vault?.members ?? 1) > 1,
    hasPinLock: vault?.lock === 'pin',
    feedDefaultMode: vault?.chat?.feed?.defaultMode === 'latest' ? 'latest' : 'for-you',
    newsroomMode,
  });
  const openRoomInfoFromMenu = () => {
    const rect = titleRef.current?.getBoundingClientRect();
    if (rect) setRoomInfoAnchor(rect);
  };
  // Keep the paired Chrome extension in sync with this Dcard Space's app-managed boards/schedule
  // (purely local extension config sync — zero network calls to Dcard on Space open).
  const dcardAutoConfigKeyRef = useRef<string>('');
  const dcardBoardsKey = (vault?.chat?.feed?.dcardBoards ?? []).join(',');
  const dcardPostsPerBoardCfg = vault?.chat?.feed?.dcardPostsPerBoard ?? 20;
  const dcardAutoSyncCfg = vault?.chat?.feed?.dcardAutoSyncMinutes ?? 0;
  const dcardHotPrefetchCfg = vault?.chat?.feed?.dcardHotPrefetchLimit ?? 0;
  const hasDcardPostsInSpace = useMemo(() => {
    if (!openReadableVaultId || !inFeedSpace) return false;
    for (const c of index.byId.values()) {
      if (c.type !== 'tag' && c.vaultId === openReadableVaultId && !c.deleted && c.feed?.platform === 'dcard') {
        return true;
      }
    }
    return false;
  }, [index, openReadableVaultId, inFeedSpace]);
  const isDcardManagedSpace =
    !!openReadableVaultId &&
    inFeedSpace &&
    !viewOnly &&
    !!vault &&
    !vault.encryption &&
    isVaultAdmin(vault.role) &&
    (dcardBoardsKey.length > 0 || hasDcardPostsInSpace);
  const dcardSpaceVerify = useDcardVerification(isDcardManagedSpace ? openReadableVaultId : undefined);
  const showDcardSpaceVerifyBanner = isDcardManagedSpace && !!dcardSpaceVerify && !dcardSpaceVerify.dismissed;

  useEffect(() => {
    if (!isDcardManagedSpace || !openReadableVaultId || !vault) return;
    const boards = dcardBoardsKey ? dcardBoardsKey.split(',') : [];
    const configKey = `${openReadableVaultId}|${vault.name}|${dcardBoardsKey}|${dcardPostsPerBoardCfg}|${dcardAutoSyncCfg}|${dcardHotPrefetchCfg}`;
    if (dcardAutoConfigKeyRef.current === configKey) return;
    let cancelled = false;
    const targetVaultId = openReadableVaultId;
    const spaceName = vault.name;
    void pingDcardExtension().then(async (ext) => {
      if (cancelled) return;
      // Record dedupe key only after surviving StrictMode unmount/remount.
      dcardAutoConfigKeyRef.current = configKey;
      if (!isDcardExtensionLinkedToVault(ext, targetVaultId)) return;
      if (boards.length) {
        await syncDcardConfigToExtension({
          vaultId: targetVaultId,
          spaceName,
          boards,
          postsPerBoard: dcardPostsPerBoardCfg,
          autoSyncMinutes: dcardAutoSyncCfg,
          hotPrefetchLimit: dcardHotPrefetchCfg,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    isDcardManagedSpace,
    openReadableVaultId,
    vault?.id,
    vault?.name,
    dcardBoardsKey,
    dcardPostsPerBoardCfg,
    dcardAutoSyncCfg,
    dcardHotPrefetchCfg,
  ]);

  // Re-check extension verification state when returning from the Dcard tab so the Space banner clears automatically.
  useEffect(() => {
    if (!isDcardManagedSpace || !dcardSpaceVerify) return;
    const recheck = () => {
      if (document.visibilityState === 'hidden') return;
      void recheckDcardVerificationOnFocus();
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [isDcardManagedSpace, dcardSpaceVerify]);

  const handleSyncFeedSpace = useCallback(async () => {
    if (!openReadableVaultId || syncingFeeds || viewOnly) return;
    const targetVaultId = openReadableVaultId;
    const gen = ++feedSyncGenRef.current;
    const isStale = () => !feedSyncMountedRef.current || gen !== feedSyncGenRef.current;
    setSyncingFeeds(true);
    try {
      const feeds = await listSpaceFeeds(targetVaultId);
      if (isStale()) return;
      const activeRss = feeds.filter((f) => f.kind === 'rss' && !f.paused);
      const hasActiveDcardPush = feeds.some((f) => f.kind === 'push' && !f.paused && f.platform === 'dcard');

      // When a Dcard push bridge is active and our Chrome extension is connected, trigger background board sync directly.
      let dcardExtSynced = false;
      let dcardBoardsCount = 0;
      let dcardImported = 0;
      let dcardUpdated = 0;
      let dcardError: string | null = null;
      if (hasActiveDcardPush) {
        const ext = await pingDcardExtension();
        if (isStale()) return;
        if (isDcardExtensionLinkedToVault(ext, targetVaultId)) {
          dcardExtSynced = true;
          const configuredBoards = vault?.chat?.feed?.dcardBoards ?? [];
          const observedBoards = configuredBoards.length
            ? configuredBoards
            : [
                ...new Set(
                  [...index.byId.values()]
                    .filter(
                      (c) =>
                        c.type !== 'tag' &&
                        c.vaultId === targetVaultId &&
                        !c.deleted &&
                        c.feed?.platform === 'dcard' &&
                        !!c.feed.dcardForum,
                    )
                    .map((c) => (c.type !== 'tag' ? c.feed?.dcardForum ?? '' : ''))
                    .filter(Boolean),
                ),
              ].slice(0, 8);
          const boards = observedBoards.length ? observedBoards : (ext?.dcardBoards ?? []);
          const postsPerBoard = vault?.chat?.feed?.dcardPostsPerBoard ?? 20;
          const autoSyncMinutes = vault?.chat?.feed?.dcardAutoSyncMinutes ?? 0;
          const hotPrefetchLimit = vault?.chat?.feed?.dcardHotPrefetchLimit ?? 0;
          if (configuredBoards.length) {
            void syncDcardConfigToExtension({
              vaultId: targetVaultId,
              spaceName: vault?.name,
              boards: configuredBoards,
              postsPerBoard,
              autoSyncMinutes,
              hotPrefetchLimit,
            });
          }
          const res = await syncDcardBoardsViaExtension({ vaultId: targetVaultId, boards, postsPerBoard });
          if (isStale()) return;
          if (res.ok) {
            dcardBoardsCount = res.boardsSynced ?? boards.length;
            dcardImported = res.imported ?? 0;
            dcardUpdated = res.updated ?? 0;
          } else {
            dcardError = res.needsVerification
              ? 'Dcard needs browser verification — open www.dcard.tw in a tab once and retry.'
              : res.error || 'Could not sync Dcard boards via Chrome extension.';
          }
        }
      }

      if (!activeRss.length) {
        let syncFailed = false;
        await engine.sync().catch(() => {
          syncFailed = true;
        });
        if (isStale()) return;
        if (syncFailed) {
          toast('Could not refresh space — check your connection and try again.');
          return;
        }
        setSessionReadSnapshot(getReadFeedIdsSnapshot());
        setFeedRefreshSeq((n) => n + 1);
        if (window.scrollY > 0) toEnd('top');
        if (dcardExtSynced) {
          if (dcardError) {
            toast(dcardError);
          } else if (dcardImported > 0) {
            toast(
              `Synced ${dcardBoardsCount || 1} Dcard ${dcardBoardsCount === 1 ? 'board' : 'boards'} · ${dcardImported} new ${dcardImported === 1 ? 'post' : 'posts'}`,
            );
          } else if (dcardUpdated > 0) {
            toast(
              `Synced ${dcardBoardsCount || 1} Dcard ${dcardBoardsCount === 1 ? 'board' : 'boards'} · ${dcardUpdated} updated`,
            );
          } else {
            toast('Dcard boards are up to date');
          }
          return;
        }
        const hasActivePush = feeds.some((f) => f.kind === 'push' && !f.paused);
        toast(
          hasActivePush
            ? 'Refreshed space · connect the Chrome extension for 1-click background sync'
            : 'No active feed sources in this space.',
        );
        return;
      }
      let imported = dcardImported;
      let failed = dcardError ? 1 : 0;
      for (const feed of activeRss) {
        if (isStale()) return;
        try {
          const res = await syncSpaceFeedNow(targetVaultId, feed.id);
          imported += res.imported ?? 0;
        } catch {
          failed++;
        }
      }
      if (isStale()) return;
      await engine.sync().catch(() => undefined);
      if (isStale()) return;
      setSessionReadSnapshot(getReadFeedIdsSnapshot());
      setFeedRefreshSeq((n) => n + 1);
      if (window.scrollY > 0) toEnd('top');
      if (failed > 0 && imported === 0) {
        toast(dcardError || `Could not sync ${failed === activeRss.length ? 'feeds' : `${failed} of ${activeRss.length} feeds`}.`);
      } else if (imported > 0) {
        const totalSources = activeRss.length + (dcardExtSynced && !dcardError ? 1 : 0);
        const partialNote = dcardError ? ` · Dcard sync failed` : '';
        toast(
          `Synced ${totalSources} ${totalSources === 1 ? 'feed' : 'feeds'} · ${imported} new ${imported === 1 ? 'post' : 'posts'}${partialNote}`,
        );
      } else {
        toast('Feeds are up to date');
      }
    } catch (err) {
      if (!isStale()) {
        toast(err instanceof Error ? err.message : 'Could not sync feeds.');
      }
    } finally {
      if (!isStale()) {
        setSyncingFeeds(false);
      }
    }
  }, [openReadableVaultId, syncingFeeds, viewOnly, engine, toast, vault, index]);

  const handleRefreshFeedView = useCallback(async () => {
    if (refreshingFeed) return;
    const gen = ++feedRefreshGenRef.current;
    const isStale = () => !feedSyncMountedRef.current || gen !== feedRefreshGenRef.current;
    setRefreshingFeed(true);
    const pullsBefore = engine.pulls;
    try {
      await engine.sync().catch(() => undefined);
      if (isStale()) return;
      setSessionReadSnapshot(getReadFeedIdsSnapshot());
      setFeedRefreshSeq((n) => n + 1);
      if (window.scrollY > 0) toEnd('top');
      toast(
        engine.pulls === pullsBefore
          ? "Couldn't check for new posts. Showing what's on this device."
          : feedPendingReadSweepCount > 0
            ? `Refreshed feed · cleared ${feedPendingReadSweepCount} read`
            : 'Feed refreshed',
      );
    } finally {
      if (!isStale()) setRefreshingFeed(false);
    }
  }, [refreshingFeed, engine, toast, feedPendingReadSweepCount]);

  const newTemplate = useCallback(async () => {
    if (viewOnly) return;
    const space = vault && canWriteIn(vault, locked) ? vault.id : quickNotesVault(vaults, accountId)?.id;
    const tags = filter.tagId ? [filter.tagId] : [];
    const card =
      effectiveType(filter) === 'todo'
        ? await repo.createTodo({ title: '', template: true, vaultId: space, tags })
        : await repo.createNote({ template: true, vaultId: space, tags });
    void navigate(entryPath(card.id), { state: sheetState(location, card, { fresh: true }) });
  }, [viewOnly, vault, locked, vaults, accountId, filter, repo, navigate, location]);

  const actions = (
    <>
      {filter.template && !viewOnly && !selecting && !vaultLocked && (!vault || canWriteIn(vault, locked)) && (
        <button type="button" className="btn btn--primary template-new-btn" aria-label="New template" onClick={() => void newTemplate()}>
          <Icon name="plus" size={16} />
          <span className="template-new-btn__label">New template</span>
        </button>
      )}
      {chrome.showHeaderRefreshFeedButton && !selecting && (
        <button
          type="button"
          className={`icon-btn${refreshingFeed ? ' is-spinning' : ''}`}
          aria-label="Refresh feed"
          title="Refresh feed"
          disabled={refreshingFeed}
          onClick={() => void handleRefreshFeedView()}
        >
          <Icon name="sync" />
        </button>
      )}
      {search.button}
      {!vaultLocked && tag && (
        <Link className="icon-btn" to={`/card/${tag.id}`} aria-label={`About the ${tag.title} tag`} title="Rename, describe or pin this tag">
          <Icon name="tag" />
        </Link>
      )}
      {!vaultLocked && filter.when && isDateKey(filter.when) && diary && filter.vaultId !== diary.id && (
        <Link className="btn btn--quiet" to={journalPath({ when: filter.when, vaultId: diary.id })}>
          Diary for this day
        </Link>
      )}
      {/* `vault` is set whenever `chrome.showHeaderCallButtons` / `showHeaderAiSessionBadge` is; checked again only to narrow its type. */}
      {vault && (chrome.showHeaderAiSessionBadge || chrome.showHeaderCallButtons || chrome.showHeaderNotifyButton) && (
        <>
          {chrome.showHeaderAiSessionBadge && <AiSessionBadge vault={vault} />}
          {chrome.showHeaderCallButtons && (
            <SpaceCallButtons vaultId={vault.id} vaultName={vault.name} shared={isSharedOpen} telegram={!!vault.chat?.telegram} />
          )}
          {chrome.showHeaderNotifyButton && <VaultNotifyButton vault={vault} open={notifyOpen} onOpenChange={setNotifyOpen} />}
        </>
      )}
      {vault && chrome.showHeaderLockButton && (
        <button
          type="button"
          className="icon-btn"
          aria-label="Lock space"
          title={`Lock space (${MOD}⇧L locks all)`}
          onClick={() => {
            locks.lock(vault.id);
            endAiSessionOnLock(vault);
          }}
        >
          <Icon name="lock" />
        </button>
      )}
      {chrome.showHeaderFeedSettingsButton && (
        <Link className="icon-btn" to="/settings/feeds" aria-label="Feed settings" title="Feed algorithm settings">
          <Icon name="settings" size={16} />
        </Link>
      )}
      {/* A space's own: its Archive, Trash, History and settings. */}
      {!selecting && (
        <SpaceMenuFor
          filter={filter}
          onNotify={chrome.showSpaceMenuNotify ? () => setNotifyOpen(true) : undefined}
          onRoomInfo={chrome.showSpaceMenuRoomInfo ? openRoomInfoFromMenu : undefined}
          onSyncFeeds={chrome.showSpaceMenuSyncFeeds ? () => void handleSyncFeedSpace() : undefined}
          syncingFeeds={syncingFeeds}
        />
      )}
    </>
  );

  const { presenceLabel, presenceOnline, showPresenceLink } = useMemo(() => {
    if (!vault) return { presenceLabel: '', presenceOnline: false, showPresenceLink: false };
    if ((vault.members ?? 1) > 1) {
      const total = vault.members ?? 1;
      const others = spacePresence ? spacePresence.members.filter((m) => !m.isYou) : [];
      if (total === 2 && others.length === 1) {
        const peer = others[0];
        if (peer.online === true) return { presenceLabel: 'Online', presenceOnline: true, showPresenceLink: true };
        const last = formatLastSeen(peer.lastSeenAt);
        if (last) return { presenceLabel: last, presenceOnline: false, showPresenceLink: true };
      }
      const onlineCount = others.filter((m) => m.online === true).length;
      if (onlineCount > 0) return { presenceLabel: `${onlineCount} online · ${total} members`, presenceOnline: true, showPresenceLink: true };
      return { presenceLabel: `${total} members`, presenceOnline: false, showPresenceLink: true };
    }
    if (isTelegramOpen && tgPresence?.status) {
      const formatted = formatTelegramStatus(tgPresence);
      if (formatted.label) return { presenceLabel: formatted.label, presenceOnline: formatted.online, showPresenceLink: false };
    }
    return { presenceLabel: '', presenceOnline: false, showPresenceLink: false };
  }, [vault, spacePresence, isTelegramOpen, tgPresence]);

  const typingText =
    spacePresence && spacePresence.typing.length > 0
      ? formatTyping(spacePresence.typing)
      : tgPresence && tgPresence.typing.length > 0
        ? formatTelegramTyping(tgPresence.typing)
        : '';

  const translatableVaultId = openReadableVaultId && !filter.archived && !filter.template && !scheduleView ? openReadableVaultId : null;
  const translatableCards = useMemo(() => items.map((i) => i.card), [items]);
  const feedNewsroomCards = useMemo(
    () => (showFeedNewsroom ? feedFilteredItems.map((i) => i.card) : translatableCards),
    [showFeedNewsroom, feedFilteredItems, translatableCards],
  );
  const feedSpaceNarrowed =
    (inFeedSpace && (!!feedSourceFilter || feedTimeRange !== 'all' || feedPinnedOnly)) ||
    feedSavedOnly ||
    !!feedCategoryFilter ||
    !!feedTopicFilter ||
    !!feedGenderFilter ||
    feedShowSensitive ||
    feedReadFilter !== 'unread';
  const handleFeedSourceFilterChange = useCallback(
    (key: string) => {
      if (inFeedSpace) {
        const dropCat = !!(feedCategoryFilter && key && feedCategoryFilter.sourceKey && feedCategoryFilter.sourceKey !== key);
        updateFeedQueryParams({
          source: key || null,
          ...(dropCat ? { cat: null, catSrc: null } : {}),
        });
        return;
      }
      const dropCat = !!(
        feedCategoryFilter &&
        key &&
        feedCategoryFilter.sourceKey &&
        feedCategoryFilter.sourceKey.split(':')[0] !== key
      );
      const nextPath = journalPath({
        ...filter,
        feedPlatform: key ? (key as FeedPlatform) : undefined,
      });
      const cur = new URLSearchParams(readLiveSearch());
      const nextUrl = new URL(nextPath, 'http://local');
      for (const keep of ['mode', 'window', 'topic', 'gender', 'read', 'rsort', 'time', 'pinned', 'saved', 'sensitive', 'fsort']) {
        const v = cur.get(keep);
        if (v) nextUrl.searchParams.set(keep, v);
      }
      if (!dropCat) {
        const curCat = cur.get('cat');
        const curCatSrc = cur.get('catSrc');
        if (curCat) nextUrl.searchParams.set('cat', curCat);
        if (curCatSrc) nextUrl.searchParams.set('catSrc', curCatSrc);
      }
      void navigate(`${nextUrl.pathname}${nextUrl.search}`, { replace: true });
    },
    [inFeedSpace, feedCategoryFilter, updateFeedQueryParams, filter, readLiveSearch, navigate],
  );
  const feedQuickFilter = useMemo<FeedQuickFilterActions>(
    () => ({
      activeSource: inFeedSpace ? feedSourceFilter : (filter.feedPlatform ?? ''),
      activeCategory: feedCategoryFilter,
      activeTopic: feedTopicFilter,
      onPickSource: (sourceKey: string) => {
        if (!sourceKey) return;
        if (inFeedSpace) {
          handleFeedSourceFilterChange(feedSourceFilter === sourceKey ? '' : sourceKey);
          return;
        }
        const plat = sourceKey.split(':')[0];
        if (isFeedPlatform(plat)) {
          handleFeedSourceFilterChange(filter.feedPlatform === plat ? '' : plat);
        }
      },
      onPickCategory: (category: string, sourceKey?: string) => {
        if (!category) return;
        const cleanSource = sourceKey?.trim() || undefined;
        const same =
          !!feedCategoryFilter &&
          feedCategoryFilter.category === category &&
          (feedCategoryFilter.sourceKey ?? '') === (cleanSource ?? '');
        const dropMismatchedSource = inFeedSpace && !!cleanSource && !!feedSourceFilter && feedSourceFilter !== cleanSource;
        updateFeedQueryParams({
          cat: same ? null : category,
          catSrc: same ? null : (cleanSource ?? null),
          ...(dropMismatchedSource ? { source: null } : {}),
        });
      },
      onPickTopic: (topic: string) => {
        const clean = normalizeFeedTopic(topic);
        if (!clean) return;
        handleFeedTopicFilterChange(feedTopicFilter.toLowerCase() === clean.toLowerCase() ? '' : clean);
      },
    }),
    [inFeedSpace, feedSourceFilter, feedCategoryFilter, feedTopicFilter, filter.feedPlatform, handleFeedSourceFilterChange, handleFeedTopicFilterChange, updateFeedQueryParams],
  );
  const handleClearAllFeedFilters = useCallback(() => {
    setSessionReadSnapshot(getReadFeedIdsSnapshot());
    if (inFeedSpace) {
      updateFeedQueryParams({
        source: null,
        cat: null,
        catSrc: null,
        topic: null,
        gender: null,
        read: null,
        rsort: null,
        time: null,
        pinned: null,
        saved: null,
        sensitive: null,
      });
      return;
    }
    const nextPath = journalPath({ ...filter, feedPlatform: undefined });
    const cur = new URLSearchParams(readLiveSearch());
    const nextUrl = new URL(nextPath, 'http://local');
    const curMode = cur.get('mode');
    const curWin = cur.get('window');
    if (curMode) nextUrl.searchParams.set('mode', curMode);
    if (curWin) nextUrl.searchParams.set('window', curWin);
    void navigate(`${nextUrl.pathname}${nextUrl.search}`, { replace: true });
  }, [inFeedSpace, updateFeedQueryParams, filter, readLiveSearch, navigate]);
  const showDcardTopicFooter =
    !!feedTopicFilter &&
    (isDcardManagedSpace ||
      hasDcardPostsInSpace ||
      (!!filter.feeds && (!filter.feedPlatform || filter.feedPlatform === 'dcard') && feedPlatformsPresent.includes('dcard')));
  const dcardTopicFooterNode = showDcardTopicFooter ? (
    <DcardTopicFeedSection
      topic={feedTopicFilter}
      vaultId={openReadableVaultId ?? undefined}
      hasSpaceVerifyBanner={showDcardSpaceVerifyBanner}
    />
  ) : null;
  const feedSpaceEffectiveSort: StreamSort = inFeedSpace ? 'newest' : effectiveSort;
  // A locked space must not leak its Telegram group photo, so the header gets no photo at all while it's locked.
  const headerAvatarUrl = vaultLocked ? undefined : tgPresence?.avatarUrl;
  const showTitleAvatar =
    !selecting &&
    !filter.archived &&
    !filter.template &&
    !!vault &&
    resolveSpaceAvatar(vault, { locked: vaultLocked, avatarUrl: headerAvatarUrl }).kind !== 'fallback';

  const showPresence = !selecting && !!vault && !vaultLocked && !filter.archived && !!presenceLabel;
  const titleText = resolveJournalTitle({
    selecting,
    selectedCount: selection.ids.length,
    vault,
    vaultLocked,
    lockedDisplayName: lockedDisplay?.name,
    filter,
    archiveTitle,
    tagTitle: tag?.title,
    today,
  });
  const pageClassName = [vault && 'page--space', !inFeedSpace && filter.board && 'page--wide'].filter(Boolean).join(' ') || undefined;

  return (
    <SelectionProvider value={selection}>
      <SpaceTranslateProvider
        vaultId={translatableVaultId}
        encrypted={!!vault?.encryption}
        cloudTranslate={vaultAllowsCloudTranslate(vault)}
        unreadIds={unreadTranslateIds}
        allCards={translatableCards}
      >
      <Page
        ownPlace={streamShown || inNewsroomPanel}
        className={pageClassName}
        // A space's own Archive has an arrow back to the space, on a computer too.
        back={filter.archived && !vaultLocked ? spaceBack : undefined}
        title={
          <>
            {showTitleAvatar && vault && (
              <span className="page__title-avatar">
                <SpaceAvatar vault={vault} avatarUrl={headerAvatarUrl} fallbackIcon="comment" size={26} online={!vaultLocked && presenceOnline} locked={vaultLocked} />
              </span>
            )}
            <span ref={titleRef} className={showPresence ? 'page__title-stack' : undefined}>
              <span className="page__title-name">
                {titleText}
                {count}
              </span>
              {showPresence && (
                showPresenceLink ? (
                  <button
                    type="button"
                    className={`page__members page__presence${presenceOnline ? ' page__presence--online' : ''}`}
                    title="Room info · Members & notifications"
                    aria-expanded={!!roomInfoAnchor}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setRoomInfoAnchor((prev) => (prev ? null : rect));
                    }}
                  >
                    {presenceLabel}
                  </button>
                ) : (
                  <span className={`page__members page__presence${presenceOnline ? ' page__presence--online' : ''}`}>
                    {presenceLabel}
                  </span>
                )
              )}
            </span>
            {roomInfoAnchor && vault && !vaultLocked && (
              <Suspense fallback={null}>
                <RoomInfoPopover
                  vault={vault}
                  anchor={roomInfoAnchor}
                  presence={spacePresence}
                  onClose={() => setRoomInfoAnchor(null)}
                />
              </Suspense>
            )}
          </>
        }
        actions={selecting ? pickingActions : actions}
        search={search.field}
        below={
          !vaultLocked && (
            <>
              {chrome.showFeedFilterBar && <div ref={setFeedFilterHost} className="feed-filter-host" />}
              {showDcardSpaceVerifyBanner && dcardSpaceVerify && (() => {
                const isRateLimit = dcardSpaceVerify.kind === 'rate_limit';
                return (
                  <div
                    className="dcard-space-verify-banner"
                    role="status"
                    aria-label={isRateLimit ? 'Dcard rate limit' : 'Dcard browser verification'}
                  >
                    <span className="dcard-space-verify-banner__text">{dcardSpaceVerify.message}</span>
                    <div className="dcard-space-verify-banner__actions">
                      <a
                        className="btn btn--quiet"
                        href={dcardSpaceVerify.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {isRateLimit ? 'Open Dcard (passive capture) ↗' : 'Open Dcard to verify ↗'}
                      </a>
                      {!isRateLimit && (
                        <button
                          type="button"
                          className="btn btn--quiet"
                          disabled={syncingFeeds}
                          onClick={() => void handleSyncFeedSpace()}
                        >
                          {syncingFeeds ? 'Syncing…' : 'Retry sync'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={isRateLimit ? 'Dismiss rate-limit notice' : 'Dismiss verification notice'}
                        title="Dismiss"
                        onClick={() => dismissDcardVerificationAlert(openReadableVaultId ?? undefined)}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  </div>
                );
              })()}
              {chrome.showGenericFilterBar && (
                <FilterBar
                  filter={filter}
                  end={
                    <>
                      {filter.board ? <BoardMenu filter={filter} /> : chrome.showSortMenu ? <SortMenu filter={filter} defaultSort={defaultSort} /> : null}
                      {chrome.showLayoutMenu && <LayoutMenu filter={filter} only={filter.archived || filter.template ? 'lists' : undefined} />}
                    </>
                  }
                />
              )}
              {vault && !vault.withheld && vault.chat?.description && !filter.archived && !filter.template && !scheduleView && (
                <div className="vault-topic">{vault.chat.description}</div>
              )}
              {vault && !vault.withheld && !filter.archived && !filter.template && !scheduleView && <SpaceCallBanner vaultId={vault.id} />}
              {vault && !vault.withheld && !filter.archived && !filter.template && !scheduleView && openReadableVaultId && (
                <LiveLocationBanner vaultId={openReadableVaultId} />
              )}
              <SpaceTranslateBar />
              <PinnedBanner pinned={visiblePinnedEntries} onJump={jumpToEntry} names={!effectiveOneOnOne} canUnpin={!viewOnly && (!vault || canPinWithRole(vault.role, vault.chat))} />
            </>
          )
        }
      >
        {vault && vaultLocked ? (
          <LockedVault key={vault.id} vault={vault} />
        ) : vault?.withheld ? (
          <div className="stream">
            <Suspense fallback={null}>
              <SetOwnPin vault={vault} />
            </Suspense>
          </div>
        ) : filter.board && !inFeedSpace ? (
          <>
            {board ? <Board kind={board} filter={filter} /> : <BoardSetup filter={filter} />}
            <FloatDock open={selecting}>
              <BatchBar selection={selection} />
            </FloatDock>
          </>
        ) : filter.template ? (
          <>
            <div className="template-gallery-wrap">
              {items.length === 0 ? (
                <Empty>
                  {words
                    ? `Nothing here has “${words}” in it.`
                    : 'No templates yet. Create one with New template above, or choose Save as template in any entry’s menu. {date} in a template becomes the day it’s used.'}
                </Empty>
              ) : (
                <div className="template-gallery" aria-label="Templates">
                  {items.map((item) => (
                    <TemplateCard key={item.card.id} card={item.card} showSpace={!filter.vaultId} />
                  ))}
                </div>
              )}
            </div>
            <FloatDock open={selecting || viewOnly}>
              {viewOnly && !selecting ? <ViewOnlyBar to="top" /> : <BatchBar selection={selection} />}
            </FloatDock>
          </>
        ) : showFeedNewsroom ? (
          <FeedQuickFilterContext.Provider value={feedQuickFilter}>
          <StreamChatProvider value={chatActions}>
            <SpaceMembersProvider members={spaceMembers}>
            <SpacePresenceProvider value={spacePresence}>
            <OneOnOneProvider value={effectiveOneOnOne}>
              <Suspense fallback={null}>
                <FeedNewsroom
                  cards={feedNewsroomCards}
                  vaultId={filter.vaultId}
                  mode={newsroomMode}
                  onModeChange={handleNewsroomModeChange}
                  filtered={isNarrowed({ ...filter, feeds: undefined }) || feedSpaceNarrowed || !!filter.feedPlatform || !!filter.vaultIds?.length}
                  searchWords={words}
                  filterBarHost={feedFilterHost}
                  sourceOptions={
                    inFeedSpace
                      ? feedSpaceSources
                      : feedPlatformsPresent.map((plat) => ({ key: plat, label: feedPlatformLabel(plat) }))
                  }
                  sourceFilter={inFeedSpace ? feedSourceFilter : (filter.feedPlatform ?? '')}
                  sourceFilterLabel={inFeedSpace ? 'Source' : 'Platform'}
                  onSourceFilterChange={handleFeedSourceFilterChange}
                  categoryFilter={feedCategoryFilter}
                  onCategoryFilterChange={setFeedCategoryFilter}
                  dcardTopicFilter={feedTopicFilter}
                  onDcardTopicFilterChange={handleFeedTopicFilterChange}
                  dcardTopicFooter={dcardTopicFooterNode}
                  genderFilter={feedGenderFilter}
                  showGenderFilter={showDcardGenderFilter}
                  onGenderFilterChange={handleFeedGenderFilterChange}
                  readFilter={feedReadFilter}
                  readCount={feedReadCount}
                  readHiddenCount={feedReadHiddenCount}
                  onReadFilterChange={handleFeedReadFilterChange}
                  readSort={feedReadSort}
                  onReadSortChange={setFeedReadSort}
                  timeRange={inFeedSpace ? feedTimeRange : undefined}
                  onTimeRangeChange={inFeedSpace ? setFeedTimeRange : undefined}
                  pinnedOnly={inFeedSpace ? feedPinnedOnly : undefined}
                  hasPinned={inFeedSpace ? visiblePinnedEntries.length > 0 : undefined}
                  onPinnedOnlyChange={inFeedSpace ? setFeedPinnedOnly : undefined}
                  savedOnly={feedSavedOnly}
                  hasSaved={hasSavedFeeds}
                  onSavedOnlyChange={setFeedSavedOnly}
                  showSensitive={effectiveFeedShowSensitive}
                  hasSensitiveBoards={hasSensitiveBoards}
                  sensitiveHiddenCount={feedSensitiveHiddenCount}
                  hideSensitiveToggle={isSelectedSourceSensitive}
                  onShowSensitiveChange={setFeedShowSensitive}
                  streamSort={inFeedSpace ? feedStreamSort : undefined}
                  onStreamSortChange={inFeedSpace ? setFeedStreamSort : undefined}
                  onClearAllFilters={handleClearAllFeedFilters}
                  refreshSeq={feedRefreshSeq}
                  onLatestTopicChange={setLatestTopicCardIds}
                  chronologicalView={
                    feedFilteredItems.length === 0 && !effectiveFeedShowSensitive && feedSensitiveHiddenCount > 0 ? (
                      <>
                        <div className="newsroom-empty">
                          <p>
                            {feedSensitiveHiddenCount} {feedSensitiveHiddenCount === 1 ? 'post' : 'posts'} from sensitive boards{' '}
                            {feedSensitiveHiddenCount === 1 ? 'is' : 'are'} hidden.
                          </p>
                          <button type="button" className="btn btn--quiet" onClick={() => setFeedShowSensitive(true)}>
                            Show sensitive
                          </button>
                        </div>
                        {dcardTopicFooterNode && <div className="dcard-topic-feed-wrap">{dcardTopicFooterNode}</div>}
                      </>
                    ) : feedReadFilter === 'unread' && feedFilteredItems.length === 0 && feedReadHiddenCount > 0 ? (
                      <>
                        <div className="newsroom-empty">
                          <p>
                            You’re all caught up ({feedReadHiddenCount} read {feedReadHiddenCount === 1 ? 'post' : 'posts'}).
                          </p>
                          <button type="button" className="btn btn--quiet" onClick={() => handleFeedReadFilterChange('read')}>
                            Show read posts
                          </button>
                        </div>
                        {dcardTopicFooterNode && <div className="dcard-topic-feed-wrap">{dcardTopicFooterNode}</div>}
                      </>
                    ) : (
                    <>
                      <Stream
                        key={`stream:${journalPath(filter)}:${feedSpaceEffectiveSort}:${feedStreamSort}:${feedReadFilter}:${feedReadSort}:${feedTopicFilter}`}
                        place={`stream:${journalPath(filter)}`}
                        items={visibleStreamItems}
                        sort={feedSpaceEffectiveSort}
                        chatRoom={false}
                        feedColumn
                        vaultAliasId={vault?.my_alias_id}
                        jumpTo={pendingJump}
                        unreadDivider={activeUnreadDivider}
                        empty={
                          words
                            ? `Nothing here has “${words}” in it.`
                            : feedTopicFilter
                              ? openReadableVaultId
                                ? `No synced posts in this Space are tagged #${feedTopicFilter}.`
                                : `No synced posts are tagged #${feedTopicFilter}.`
                            : feedSpaceNarrowed || latestTopicCardIds
                              ? 'No feed posts match the current filters.'
                              : inFeedSpace
                                ? 'No feed posts yet. Open Space settings to add or sync feed sources.'
                                : 'No feed posts yet. Create a Feed Space from + New space → From a feed source to subscribe to PTT, Dcard, RSS, or social feeds.'
                        }
                      />
                      {dcardTopicFooterNode && <div className="dcard-topic-feed-wrap">{dcardTopicFooterNode}</div>}
                      <FloatDock open={selecting || viewOnly}>
                        {viewOnly && !selecting ? <ViewOnlyBar to="top" /> : <BatchBar selection={selection} />}
                      </FloatDock>
                    </>
                    )
                  }
                />
              </Suspense>
              {!selecting && !viewOnly && (
                <ScrollJump
                  to="top"
                  floating
                  onRefresh={() => void handleRefreshFeedView()}
                  refreshing={refreshingFeed}
                  refreshBadge={feedPendingReadSweepCount}
                />
              )}
            </OneOnOneProvider>
            </SpacePresenceProvider>
            </SpaceMembersProvider>
          </StreamChatProvider>
          </FeedQuickFilterContext.Provider>
        ) : (
          <StreamChatProvider value={chatActions}>
            <SpaceMembersProvider members={spaceMembers}>
            <SpacePresenceProvider value={spacePresence}>
            <OneOnOneProvider value={effectiveOneOnOne}>
            <Stream
              key={`stream:${journalPath(filter)}:${effectiveSort}`}
              place={`stream:${journalPath(filter)}`}
              items={items}
              sort={effectiveSort}
              chatRoom={chatRoom}
              vaultAliasId={vault?.my_alias_id}
              jumpTo={pendingJump}
              unreadDivider={activeUnreadDivider}
              telegramChat={vault?.chat?.telegram?.chat}
              telegramVault={vault?.chat?.telegram && !words && !isFiltered({ ...filter, vaultId: undefined }) ? vault.id : undefined}
              tail={scheduledTail}
              empty={
                words
                  ? `Nothing here has “${words}” in it.`
                  : filter.archived
                  ? 'Nothing archived here. Archive an entry from its menu to put it away without trashing it.'
                  : filter.reminder
                    ? filter.has || filter.when || filter.tagId
                      ? 'No scheduled messages or reminders match these filters.'
                      : 'No scheduled messages or reminders here yet. Right-click any entry to set a reminder, or right-click Send below to schedule a message.'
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
            {hideComposer ? (
              // Archived and unified Feeds views are read-only streams: no composer box, so the bars float.
              <>
                <FloatDock open={selecting || viewOnly}>
                  {/* Hidden, the picked entries' bar keeps its room, so picking moves nothing. */}
                  {viewOnly && !selecting ? <ViewOnlyBar to={effectiveSort === 'written' ? 'bottom' : 'top'} /> : <BatchBar selection={selection} />}
                </FloatDock>
                {!selecting && !viewOnly && <ScrollJump to="both" floating />}
              </>
            ) : (
              <div className="journal-dock">
                {!selecting && !viewOnly && typingText && (
                  <div className="composer__typing" role="status" aria-live="polite">
                    <span className="typing-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>{typingText}</span>
                  </div>
                )}
                {selecting && <BatchBar selection={selection} />}
                {viewOnly && !selecting && <ViewOnlyBar to={effectiveSort === 'written' ? 'bottom' : 'top'} />}
                {!selecting && chrome.showReadOnlyBar && vault && (
                  <div className="readonly-bar" role="status">
                    {vault.chat?.onlyAdminsPost && vault.role !== 'viewer' ? 'Only admins can post in this space.' : 'You have view-only access to this space.'}
                    <ScrollJump to={effectiveSort === 'written' ? 'bottom' : 'top'} />
                  </div>
                )}
                {/* Hidden, not removed, while picking or viewing only, so a half-written entry survives. */}
                <div style={{ display: selecting || !chrome.showComposer ? 'none' : 'contents' }}>
                  <Suspense fallback={<div className="composer" aria-busy="true" />}>
                    <JournalBox
                      key={`composer:${journalPath({ ...filter, sort: undefined })}`}
                      filter={composerFilter}
                      replyTo={replyingTo}
                      onClearReply={handleClearReply}
                      onSent={handleSent}
                      members={spaceMembers}
                      vaultAlias={vault?.my_alias}
                      typingVaultId={isSharedOpen ? openReadableVaultId : null}
                      telegramTypingVaultId={isTelegramOpen ? openReadableVaultId : null}
                    />
                  </Suspense>
                </div>
              </div>
            )}
            </OneOnOneProvider>
            </SpacePresenceProvider>
            </SpaceMembersProvider>
          </StreamChatProvider>
        )}
        <Suspense fallback={null}>
          <Outlet />
        </Suspense>
      </Page>
      </SpaceTranslateProvider>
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
 * Bubbles grouped by day. Written order opens at the newest, at the bottom, like a chat; other orders open at the top.
 * Left and come back to, it opens where it was (`scrollPlace`), kept by `place`, the view it shows.
 */
export const Stream = memo(function Stream({
  items,
  empty,
  sort,
  place: view,
  chatRoom = false,
  feedColumn = false,
  vaultAliasId = null,
  jumpTo = null,
  unreadDivider = null,
  telegramVault,
  telegramChat,
  tail,
}: {
  items: StreamItem[];
  empty: string;
  sort: StreamSort;
  place: string;
  chatRoom?: boolean;
  /** Centers feed entries in a Threads-style 640px reading column. */
  feedColumn?: boolean;
  vaultAliasId?: string | null;
  jumpTo?: { id: string; n: number } | null;
  unreadDivider?: { beforeId: string; count: number } | null;
  /** A space linked to Telegram, whose earlier messages may come as it's scrolled to the top (`TelegramEarlier`). */
  telegramVault?: string;
  /** A space from Telegram: its chat, whose photos and files on screen are brought in first (`useTelegramOnScreen`). */
  telegramChat?: string;
  /** Extra group appended inside the stream (used for pending scheduled bubbles under `Type: Reminders`). */
  tail?: ReactNode;
}) {
  const today = useToday();
  const chat = sort === 'written';
  const index = useCardsSelect((v) => v.index);
  const { accountId } = useServices();
  const place = `${accountId} ${view}`;
  const navigate = useNavigate();
  const location = useLocation();
  // An entry to go to (`useShowInJournal`), or the unread divider on open: drawn however far back it is.
  const show = (location.state as ShowState | null)?.show;
  const targetId = show || unreadDivider?.beforeId;
  const holder = targetId && (items.some((i) => i.card.id === targetId) ? targetId : stacksOf(index).get(targetId));
  const reach = holder ? items.findIndex((i) => i.card.id === holder) : -1;
  const streamViewPath = `${location.pathname}${location.search}`;
  // Where it was left, unless going to an entry or (outside feed spaces) landing on unread messages.
  const [back] = useState(() => {
    const kept = show || (!feedColumn && unreadDivider) ? undefined : placeOf(place);
    if (!kept) return null;
    const at = items.findIndex((i) => i.card.id === kept.id);
    return at < 0 ? null : { at, top: kept.top };
  });

  // Once, when the first entries show: they can arrive after the page does. The stream remounts when the filter changes.
  const scrolled = useRef(false);
  const stopFeedRestoreRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (scrolled.current || (!items.length && !tail)) return;
    scrolled.current = true;
    const el = show && root.current?.querySelector<HTMLElement>(`[data-stack-entry="${CSS.escape(show)}"], [data-entry-id="${CSS.escape(show)}"]`);
    if (!el) {
      if (back && root.current && goToPlace(root.current, back.at, back.top)) return;
      if (feedColumn) {
        const savedFeed = getRememberedFeedScroll(accountId, streamViewPath);
        if (savedFeed && (savedFeed.scrollY > 0 || savedFeed.anchorCardId)) {
          stopFeedRestoreRef.current?.();
          stopFeedRestoreRef.current = restoreFeedListScroll(savedFeed, root.current);
          return;
        }
      }
      const dividerEl = !show && unreadDivider ? root.current?.querySelector<HTMLElement>('.stream__unread') : null;
      if (dividerEl) {
        // Place the unread divider just above midpoint of the visible strip between sticky header and composer dock.
        const headBottom = Math.max(0, document.querySelector(PAGE_HEAD)?.getBoundingClientRect().bottom ?? 0);
        const dockTop = document.querySelector(ACTIVE_DOCK)?.getBoundingClientRect().top ?? window.innerHeight;
        const bottom = dockTop > headBottom ? Math.min(window.innerHeight, dockTop) : window.innerHeight;
        const rect = dividerEl.getBoundingClientRect();
        const available = Math.max(0, bottom - headBottom);
        const top = Math.max(0, window.scrollY + rect.top - headBottom - available * 0.45);
        window.scrollTo({ top, behavior: 'instant' });
        return;
      }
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
  }, [items.length, !!tail, chat]);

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
  const { shown, first, before, after, reveal } = useShownItems(items, chat, reach, 'entries', back?.at, chat);
  useHoldPlace(root, chat, !after);
  useTelegramOnScreen(root, telegramChat, index.byId);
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
  useEffect(() => {
    if (!feedColumn) return;
    const unsub = subscribeFeedScrollRestore(() => {
      if (!consumePendingFeedScrollRestore(accountId, streamViewPath)) return;
      const saved = getRememberedFeedScroll(accountId, streamViewPath);
      if (saved) {
        stopFeedRestoreRef.current?.();
        stopFeedRestoreRef.current = restoreFeedListScroll(saved, root.current);
      }
    });
    return () => {
      unsub();
      stopFeedRestoreRef.current?.();
      stopFeedRestoreRef.current = null;
    };
  }, [feedColumn, accountId, streamViewPath]);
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
  const dates = useDatesPicker(useJournalFilter());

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
    <div ref={root} className={`stream${chat ? '' : ' stream--top'}${chatRoom ? ' stream--chat' : ''}${feedColumn ? ' stream--feed' : ''}${selection?.selecting ? ' stream--selecting' : ''}`}>
      {items.length === 0 && !tail && <Empty>{empty}</Empty>}
      {/* At the top of what's drawn, in the order it was written: asks for earlier messages before they're reached. */}
      {chat && telegramVault && <TelegramEarlier vaultId={telegramVault} hiddenAbove={first} />}
      {before}
      {days.map(({ day, items: dayItems }) => (
        <section key={`day:${day}:${dayItems[0].card.id}`} className="stream__group" aria-label={label(day)}>
          {pickable ? (
            <button type="button" className="stream__day stream__day--pick" title="Pick dates" onClick={() => dates.open(day)}>
              {label(day)}
            </button>
          ) : (
            <p className="stream__day">{label(day)}</p>
          )}
          {(() => {
            const units = groupMediaBatches(dayItems, at);
            at += dayItems.length;
            return units.map((unit, u) => {
              const firstItem = unit.kind === 'batch' ? unit.items[0] : unit.item;
              const isUnreadStart =
                !!unreadDivider &&
                (unit.kind === 'batch' ? unit.items.some((x) => x.card.id === unreadDivider.beforeId) : unit.item.card.id === unreadDivider.beforeId);
              const unreadBar = isUnreadStart ? (
                <div className="stream__unread" role="separator">
                  <span>{unreadDivider.count === 1 ? '1 unread message' : `${unreadDivider.count} unread messages`}</span>
                </div>
              ) : null;
              const prevUnit = u > 0 ? units[u - 1] : undefined;
              const prev = prevUnit ? (prevUnit.kind === 'batch' ? prevUnit.items[prevUnit.items.length - 1] : prevUnit.item) : undefined;
              // A line about the chat ("Ann added Sam") sits in the middle, nobody's, and joins no run.
              const service = !!firstItem.card.service;
              const mine = chatRoom && !service && isOwnAuthor(firstItem.card.author?.id, accountId, vaultAliasId ? { my_alias_id: vaultAliasId } : undefined);
              // Written within 5 minutes of the one before, by the same person (or both one's own), it joins it, as
              // a chat app groups a run of messages: closer, and with the corner between them smaller.
              const grouped = !isUnreadStart && pickable && !!prev && !service && !prev.card.service && !firstItem.card.feed && !prev.card.feed && prev.card.author?.id === firstItem.card.author?.id && Math.abs(firstItem.at - prev.at) <= GROUP_WITHIN;
              if (unit.kind === 'batch') {
                return (
                  <Fragment key={`batch:${unit.batch}:${firstItem.card.id}`}>
                    {unreadBar}
                    <div className={`stream__item${mine ? ' stream__item--mine' : ''}${grouped ? ' stream__item--grouped' : ''}`}>
                      <div className={`stream__entry${mine ? ' stream__entry--mine' : ''}`} data-entry-id={firstItem.card.id} data-rail-at={unit.start}>
                        {selection && <PickCircle id={unit.items.map((x) => x.card.id)} />}
                        <MediaBatchBubble items={unit.items} mine={mine} grouped={grouped} />
                      </div>
                    </div>
                  </Fragment>
                );
              }
              const item = unit.item;
              return (
                <Fragment key={item.card.id}>
                  {unreadBar}
                  <div className={`stream__item${mine ? ' stream__item--mine' : ''}${grouped ? ' stream__item--grouped' : ''}`}>
                    <div className={`stream__entry${mine ? ' stream__entry--mine' : ''}${service ? ' stream__entry--service' : ''}`} data-entry-id={item.card.id} data-rail-at={unit.start}>
                      {selection && !isEventLine(item.card.id) && <PickCircle id={item.card.id} />}
                      <EntryBubble card={item.card} at={item.at} mine={mine} grouped={grouped} />
                    </div>
                  </div>
                </Fragment>
              );
            });
          })()}
        </section>
      ))}
      {after}
      {tail}
      {box}
      <ScrollRail keys={keys} name={label} root={root} reveal={reveal} />
      {dates.dialog}
    </div>
  );
});

/** How close in time entries are written to be grouped, as a chat app groups a run of messages. */
const GROUP_WITHIN = 5 * 60_000;

/** Voice, video, and Discord-style drop-in voice room buttons in a space's header. */
function SpaceCallButtons({ vaultId, vaultName, shared, telegram }: { vaultId: string; vaultName: string; shared: boolean; telegram: boolean }) {
  const callsOn = useFeature('calls');
  const meetingsOn = useFeature('meetings');
  const { startCall, startVoiceRoom, joinCall, openGreenRoom, activeCallsForVault, currentCall, setMinimized, busy } = useCalls();
  if (!callsOn) return null;
  const activeList = activeCallsForVault(vaultId);
  const activeCall = activeList.find((c) => !c.dropIn) ?? null;
  const activeRoom = activeList.find((c) => c.dropIn) ?? null;
  const active = activeCall ?? activeRoom;
  const inThisCall = !!currentCall && currentCall.vaultId === vaultId;
  const inOtherCall = !!currentCall && !inThisCall;

  const trigger = (kind: 'voice' | 'video') => {
    if (inThisCall) {
      setMinimized(false);
      return;
    }
    if (activeCall) {
      void joinCall(activeCall.id, kind === 'video');
      return;
    }
    void startCall(vaultId, kind, shared ? undefined : { invite: true, postInviteToChat: telegram });
  };

  const triggerRoom = () => {
    if (inThisCall) {
      setMinimized(false);
      return;
    }
    if (activeRoom) {
      void joinCall(activeRoom.id, false);
      return;
    }
    void startVoiceRoom(vaultId, 'Lounge');
  };

  const voiceTitle = inThisCall
    ? 'Return to call'
    : activeCall
      ? 'Join voice call'
      : shared
        ? 'Voice call'
        : telegram
          ? 'Start voice call & send invite link to chat'
          : 'Start voice call with invite link';
  const videoTitle = inThisCall
    ? 'Return to call'
    : activeCall
      ? 'Join video call'
      : shared
        ? 'Video call'
        : telegram
          ? 'Start video call & send invite link to chat'
          : 'Start video call with invite link';
  const roomTitle = inThisCall
    ? 'Return to voice room'
    : activeRoom
      ? `Drop into ${activeRoom.roomName ?? 'Voice Room'}`
      : 'Open drop-in voice room (no ringing)';

  const inThisRoom = inThisCall && !!currentCall?.dropIn;
  return (
    <span className={active ? 'space-call-btns space-call-btns--active' : 'space-call-btns'}>
      {canShowVoiceRoom({ shared, meetingsOn, hasActiveRoom: !!activeRoom, inThisRoom }) && (
        <button
          type="button"
          className={`icon-btn${inThisRoom ? ' is-on' : activeRoom ? ' is-room-live' : ''}`}
          disabled={busy || inOtherCall}
          aria-label={inThisRoom ? 'Return to voice room' : activeRoom ? 'Join voice room' : 'Start voice room'}
          title={roomTitle}
          onClick={triggerRoom}
        >
          <Icon name="headphones" size={18} />
        </button>
      )}
      <button
        type="button"
        className={`icon-btn${inThisCall && !currentCall?.dropIn ? ' is-on' : ''}`}
        disabled={busy || inOtherCall}
        aria-label={inThisCall ? 'Return to call' : activeCall ? 'Join voice call' : 'Start voice call'}
        title={voiceTitle}
        onClick={() => trigger('voice')}
      >
        <Icon name="phone" size={18} />
      </button>
      <button
        type="button"
        className={`icon-btn${inThisCall && !currentCall?.dropIn ? ' is-on' : ''}`}
        disabled={busy || inOtherCall}
        aria-label={inThisCall ? 'Return to call' : activeCall ? 'Join video call' : 'Start video call'}
        title={videoTitle}
        onClick={() => trigger('video')}
      >
        <Icon name="video" size={18} />
      </button>
      {meetingsOn && !inThisCall && (
        <button
          type="button"
          className="icon-btn"
          disabled={busy || inOtherCall}
          aria-label="Preview mic and camera"
          title="Green room: check mic, camera & waiting room before starting"
          onClick={() => {
            if (activeCall) {
              openGreenRoom({ mode: 'join', call: activeCall, initialVideo: activeCall.kind === 'video' });
            } else {
              openGreenRoom({
                mode: 'start',
                vaultId,
                vaultName,
                kind: 'video',
                invite: !shared,
                postInviteToChat: telegram && !shared,
              });
            }
          }}
        >
          <Icon name="settings" size={16} />
        </button>
      )}
    </span>
  );
}

/** Slim live banner(s) shown at the top of a space while a call or Discord-style drop-in voice room is live. */
function SpaceCallBanner({ vaultId }: { vaultId: string }) {
  const { activeCallsForVault, currentCall, joinCall, openGreenRoom, setMinimized, busy } = useCalls();
  const { accountId } = useServices();
  const list = activeCallsForVault(vaultId);
  if (!list.length) return null;

  return (
    <div className="call-banners">
      {list.map((active) => {
        const inThis = currentCall?.id === active.id;
        const joined = active.participants.filter((p) => p.state === 'joined');
        if (inThis) {
          return (
            <div key={active.id} className={`call-banner${active.dropIn ? ' call-banner--room' : ''}`} role="status">
              <span className="call-banner__dot" aria-hidden="true" />
              <span className="call-banner__text">
                {active.dropIn
                  ? `You’re in ${active.roomName ?? 'Voice Room'} · ${joined.length} ${joined.length === 1 ? 'person' : 'people'}`
                  : `You’re in this ${active.kind} call`}
              </span>
              <button type="button" className="btn btn--primary call-banner__btn" onClick={() => setMinimized(false)}>
                Return
              </button>
            </div>
          );
        }
        const label = active.dropIn
          ? active.roomName ?? 'Voice Room'
          : active.mode === 'group'
            ? `Group ${active.kind} call`
            : active.kind === 'video'
              ? 'Video call'
              : 'Voice call';
        return (
          <div key={active.id} className={`call-banner${active.dropIn ? ' call-banner--room' : ''}`} role="status">
            <span className="call-banner__dot" aria-hidden="true" />
            {active.dropIn && <Icon name="volume" size={15} />}
            <span className="call-banner__text">
              <strong>{label}</strong>
              {active.dropIn
                ? ` · ${joined.length} ${joined.length === 1 ? 'person' : 'people'} hanging out`
                : active.state === 'ringing'
                  ? ` · ${active.creatorName} is calling`
                  : ` in progress · ${joined.length} ${joined.length === 1 ? 'person' : 'people'}`}
            </span>
            {active.dropIn && joined.length > 0 && (
              <span className="call-banner__avatars" aria-hidden="true">
                {joined.slice(0, 4).map((p) => (
                  <span key={p.peerId} className="call-banner__chip" title={p.name}>
                    {(p.name.trim()[0] || '?').toUpperCase()}
                  </span>
                ))}
                {joined.length > 4 && <span className="call-banner__chip">+{joined.length - 4}</span>}
              </span>
            )}
            <div className="call-banner__actions">
              {active.locked && active.createdBy !== accountId && !(active.coHosts?.includes(accountId) ?? false) ? (
                <span className="call-locked-pill" title="This call is locked by the host">
                  <Icon name="lock" size={13} /> Locked
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn call-banner__btn"
                    disabled={busy || !!currentCall}
                    aria-label="Preview mic and camera before joining"
                    onClick={() => openGreenRoom({ mode: 'join', call: active, initialVideo: !active.dropIn && active.kind === 'video' })}
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary call-banner__btn"
                    disabled={busy || !!currentCall}
                    onClick={() => void joinCall(active.id, !active.dropIn && active.kind === 'video')}
                  >
                    {active.dropIn ? 'Drop in' : 'Join'}
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}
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
