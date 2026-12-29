import { Fragment, memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { afterClosing, dismissOverlaysHere, useBackToClose } from './backStack';
import { composing } from './composing';
import { STATE_BOARD } from '../domain/board';
import { canShowVoiceRoom } from '../domain/calls';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  BUILTIN_ALL,
  computeVaultActivity,
  filterVaultsByFolder,
  sortVaultsByActivity,
  splitArchivedVaults,
  type VaultActivity,
} from '../domain/chatFolders';
import { toDateKey } from '../domain/dates';
import { quickNotesId } from '../domain/access';
import { isChatSpace, isFeedCardSensitive, isFeedSpace, isSavedMessages } from '../domain/chatSettings';
import { resolveSpaceChromeVisibility } from '../domain/uiVisibility';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { canOpenAiSession, quickAiSessionAccess, vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { BEFORE_LOCK_EVENT, sortVaults } from '../domain/locks';
import { useAiSession, useAiSessionActions, useEndAiSessionOnLock } from './AiSession';
import type { CardIndex } from '../domain/cardIndex';
import type { Card, TagCard, Vault } from '../domain/types';
import { deviceTimeZone, effectiveNotify, isMutedNow } from '../domain/notifications';
import { useNotifyDefault } from '../state/notifyDefault';
import { scheduledToCard, whenRangeForScheduled } from '../domain/entryReminders';
import { parsePayload } from '../domain/payload';
import { useEntryRemindersState, useVaultScheduleCounts } from '../state/entryReminders';
import { extractCardTranslationPieces, matchesSkipLang, translatedSnippet } from '../domain/translatePieces';
import { useSkipLangs, useSpaceTranslateConfig } from './spaceTranslate';
import { requestSidebarTranslate, sameLanguageCode, useTranslation, useTranslationsHydrated, type Translation } from './translate';
import { useFeature } from '../state/features';
import { setViewOnly, useViewOnly } from './viewOnly';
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
  whenRange,
  type BaseSort,
  type Contains,
  type FilterPart,
  type StreamFilter,
  type StreamSort,
  type TodoStatus,
  type When,
} from '../domain/stream';
import { useCards, useCardsSelect, useServices, useToday } from '../state/CardsContext';
import { languageName } from './translate';
import { useCalls } from '../state/CallContext';
import { markVaultSeen, markVaultUnread, newestIn, noteRevisit, unreadBySpace, useVaultSeen } from './vaultSeen';
import { ContextMenu, Item, Shield, type Point } from './EntryMenu';
import { LONG_PRESS_MS } from './selection';
import { DatesDialog } from './DatesDialog';
import { colorClass } from './EntryStyle';
import { Icon, type IconName } from './Icon';
import { SpaceAvatar } from './Avatar';
import { useOnlineSpaces } from './spacePresence';
import { isTelegramOnline, useTelegramPresenceMap } from '../telegram/presence';
import { lastBoard } from './pages/board';
import { ARCHIVE_PATH, datedPath, entryPath, FILES_PATH, historyPath, isDatedPage, isLibraryPage, journalPath, libraryFilter, libraryPath, LINKS_PATH, MAP_PATH, mapShownIn, PHOTOS_PATH, rememberSpace, spacePath, TRASH_PATH, trashFilter, trashPath, type DatedPage } from './paths';
import {
  clearRememberedFeedPost,
  getRememberedFeedPost,
  getRememberedSpaceViewPath,
  isVaultJournalPath,
  makeRestoredFeedPostState,
  requestFeedScrollRestore,
  useRememberedFeedTopPosts,
} from './feedSpaceSession';
import { currentHistoryIdx, getActiveSpaceHistory, resetSpaceHistory, setBlockedSpaceChecker, switchToSpace } from './spaceHistory';
import { useReadFeedIds } from './feedReadState';
import { hasPlace, type Bounds } from '../domain/mapPoints';
import { hasMediaInRange } from '../domain/photos';
import { usePlacePoints } from './photoPlaces';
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
  // A view across spaces keeps to the folder picked above the list of spaces, unless one space is picked
  // or we're in the dedicated cross-space Feeds view (which always spans Feed Spaces even if Personal is selected).
  const within = (f: StreamFilter): StreamFilter => (scope && !f.vaultId && !f.feeds ? { ...f, vaultIds: scope.ids } : f);
  if (isDatedPage(pathname)) return within(datedFilter(parseFilter(params)) ?? {});
  if (pathname === ARCHIVE_PATH) return within({ ...parseFilter(params), archived: true });
  if (pathname === TRASH_PATH) return within(trashFilter(parseFilter(params)));
  if (isLibraryPage(pathname)) return within(libraryFilter(parseFilter(params)));
  return pathname === '/journal' || pathname === '/history' ? within(parseFilter(params)) : {};
}

type BlockedSpaceServices = {
  accountId: string;
  latest: () => { vaults: readonly Vault[]; locked: ReadonlySet<string> };
  subscribe: (listener: () => void) => () => void;
};

let liveBlockedServices: BlockedSpaceServices | null = null;
let liveBlockedUnsub: (() => void) | null = null;
let liveBlockedSubGen = 0;
let liveBlockedRefs = 0;
let spaceHistoryAccountId: string | null = null;
let seenHiddenVaultsAccountId: string | null = null;
let seenVaultsRef: readonly Vault[] | null = null;
const seenHiddenVaultIds = new Set<string>();

/** Resets module-level blocked-space tracker state for unit tests. */
export function resetBlockedSpaceTracker(): void {
  liveBlockedSubGen++;
  liveBlockedUnsub?.();
  liveBlockedUnsub = null;
  liveBlockedServices = null;
  liveBlockedRefs = 0;
  spaceHistoryAccountId = null;
  seenHiddenVaultsAccountId = null;
  seenVaultsRef = null;
  seenHiddenVaultIds.clear();
  setBlockedSpaceChecker(null);
}

/** Tracks real persisted hidden vaults for the active account so deleted hidden vaults stay blocked in history. */
export function updateSeenHiddenVaults(
  seen: Set<string>,
  vaults: readonly Pick<Vault, 'id' | 'hidden' | 'owner_id'>[],
): void {
  for (const v of vaults) {
    if (v.owner_id === 'local') continue;
    if (v.hidden) seen.add(v.id);
    else seen.delete(v.id);
  }
}

/** Returns true when `spaceId` is a currently locked hidden vault or a previously-seen hidden vault that vanished. */
export function isVaultSpaceBlocked(
  spaceId: string,
  vaults: readonly Pick<Vault, 'id' | 'hidden' | 'owner_id'>[],
  locked: ReadonlySet<string>,
  seenHiddenIds?: ReadonlySet<string>,
): boolean {
  for (const v of vaults) {
    if (v.id === spaceId) {
      return !!(v.hidden && locked.has(v.id));
    }
  }
  return !!seenHiddenIds?.has(spaceId);
}

function recordSeenHiddenVaults(accountId: string, vaults: readonly Vault[]) {
  if (seenHiddenVaultsAccountId !== accountId) {
    seenHiddenVaultsAccountId = accountId;
    seenHiddenVaultIds.clear();
  }
  updateSeenHiddenVaults(seenHiddenVaultIds, vaults);
}

function syncSeenHiddenVaultsFromServices(svc: BlockedSpaceServices) {
  const { vaults } = svc.latest();
  if (seenHiddenVaultsAccountId === svc.accountId && vaults === seenVaultsRef) return;
  seenVaultsRef = vaults;
  recordSeenHiddenVaults(svc.accountId, vaults);
}

function isSpaceBlockedLive(spaceId: string): boolean {
  const svc = liveBlockedServices;
  if (!svc) return false;
  syncSeenHiddenVaultsFromServices(svc);
  const { vaults, locked } = svc.latest();
  return isVaultSpaceBlocked(
    spaceId,
    vaults,
    locked,
    seenHiddenVaultsAccountId === svc.accountId ? seenHiddenVaultIds : undefined,
  );
}

/**
 * Maintains a single ref-counted store subscription for blocked-space checks so hidden vaults stay
 * synchronized across initial sync, creation, un-hiding, and deletion even when `<FilterPanel>` is
 * unmounted (e.g. collapsed desktop sidebar), with O(1) cost on card-only updates.
 */
export function registerBlockedSpaceServices(svc: BlockedSpaceServices): () => void {
  liveBlockedRefs++;
  if (spaceHistoryAccountId !== null && spaceHistoryAccountId !== svc.accountId) {
    // Live in-tab account switch (e.g. `AuthContext.switchTo`): raise the account history floor and scrub
    // previous-account Space metadata and hidden-vault memory before registering the new account's checker.
    resetSpaceHistory();
    seenHiddenVaultsAccountId = null;
    seenHiddenVaultIds.clear();
  }
  const changedSource =
    !liveBlockedServices ||
    liveBlockedServices.accountId !== svc.accountId ||
    liveBlockedServices.subscribe !== svc.subscribe ||
    liveBlockedServices.latest !== svc.latest;
  spaceHistoryAccountId = svc.accountId;
  if (changedSource) {
    liveBlockedServices = svc;
    liveBlockedUnsub?.();
    const gen = ++liveBlockedSubGen;
    seenVaultsRef = null;
    syncSeenHiddenVaultsFromServices(svc);
    liveBlockedUnsub = svc.subscribe(() => {
      if (liveBlockedSubGen === gen && liveBlockedServices) syncSeenHiddenVaultsFromServices(liveBlockedServices);
    });
  }
  setBlockedSpaceChecker(isSpaceBlockedLive);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    liveBlockedRefs = Math.max(0, liveBlockedRefs - 1);
    if (liveBlockedRefs === 0) {
      liveBlockedSubGen++;
      liveBlockedUnsub?.();
      liveBlockedUnsub = null;
      liveBlockedServices = null;
      seenVaultsRef = null;
      // Keep `seenHiddenVaultIds` + `seenHiddenVaultsAccountId` across transient same-account `<Suspense>`
      // unmounts so deleted hidden vaults stay blocked; they clear automatically on account switch.
      setBlockedSpaceChecker(null);
    }
  };
}

/**
 * Where a filter leads from here: the history, the Trash, the calendar or the timeline while that's the page
 * showing, otherwise the journal (the Archive, with `archived`). A filter the calendar can't show (notes, say, or when written) leads to the journal.
 */
export function useFilterPath(): (filter: StreamFilter) => string {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const { accountId, latest, subscribe } = useServices();
  useEffect(() => registerBlockedSpaceServices({ accountId, latest, subscribe }), [accountId, latest, subscribe]);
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

/** Each todo status's icon in its menu. */
const STATUS_ICON: Record<TodoStatus, IconName> = { open: 'todo', today: 'today', upcoming: 'upcoming', undated: 'calendar', waiting: 'hourglass', done: 'checklist' };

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
  const cancelAfterCloseRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelAfterCloseRef.current?.(), []);
  const dialog =
    from !== null ? (
      <DatesDialog
        when={from || undefined}
        current={filter.when}
        onClose={() => setFrom(null)}
        onPick={(when) => {
          setFrom(null);
          cancelAfterCloseRef.current?.();
          cancelAfterCloseRef.current = afterClosing(() => {
            cancelAfterCloseRef.current = null;
            void navigate(path({ ...filter, when }), { replace: true });
          });
        }}
      />
    ) : null;
  return { open: (when) => setFrom(when ?? ''), dialog };
}

/**
 * The filters, in the title bar's second row on the journal, the Archive and the history, each a chip naming what it
 * narrows by over a menu of its choices (`PickMenu`): the Type of entry (Notes, Todos, Stacks or Templates), the
 * todos' Status once Todos is picked, what an entry Contains, its Date (the date picker, `useDatesPicker`, which a
 * day's heading opens too), its Tag, and on the views across spaces its Space. A chip in use names its choice, like "Due today"; its menu's first choice (All entries, Any status…)
 * takes it off, as a filter chip's menu does elsewhere, so a chip has one thing to press. On the history, Archived is
 * a switch: pressed, it narrows to archived entries' changes (the journal's archived entries are the Archive, a page
 * of their own). The folder picked above the list of spaces shows as "In <folder>" with an × (it has
 * no menu), and Clear all takes every filter off, shown as soon as any is on. The order is kept
 * throughout. On the calendar and the timeline, which show todos with dates, only Status is offered; on Photos, Links
 * and Files only what's picked elsewhere is (`libraryFilter`). `lead` goes first, a page's own switch, as Photos' All,
 * Photos and Videos.
 */
export function FilterBar({ filter, lead, leadOn = false, onClear, mapBounds, end }: { filter: StreamFilter; lead?: ReactNode; /** Whether `lead` is a filter in use, which Clear all takes off too. */ leadOn?: boolean; /** Extra reset run when Clear all is pressed (e.g. clearing the Map's picked Place). */ onClear?: () => void; /** Current Map viewport bounds so the Tag chip narrows to tags present in view. */ mapBounds?: Bounds | null; end?: ReactNode }) {
  const scope = useFolderScope();
  const { index, vaults, sharedInto, locked } = useCards();
  const today = useToday();
  const path = useFilterPath();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const dates = useDatesPicker(filter);
  const placePoints = usePlacePoints();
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
  // A space's own journal is that space, not a filter on it, and so are its other layouts (the calendar, the
  // timeline, Photos, Links and Files, titled by it): no Space chip, and Clear all keeps to it. Picking a space on
  // one of them across spaces goes into that space's, as picking it in the list of spaces does.
  // So are its Archive, Trash and History, opened from its ⋯ menu (`SpaceMenu`). The same pages from More are across
  // spaces (`across`), their Space chip narrowing them.
  const place = dated || onLibrary || onArchive || onTrash || onHistory;
  const inSpace = (pathname === '/journal' || (place && !filter.across)) && !!filter.vaultId;
  // The unified All Feeds view is its own top-level view, not an active filter chip to clear away.
  const onFeeds = pathname === '/journal' && !!filter.feeds && !filter.vaultId;
  // The calendar's todos are all todos, so its status is no second chip.
  const chips = parts.filter(
    (p) =>
      !(dated && p.part === 'type') &&
      !(onArchive && p.part === 'archived') &&
      !(inSpace && p.part === 'vaultId') &&
      !(onFeeds && p.part === 'feeds'),
  );
  // One choice in a chip's menu, and its first, Any…, that takes the filter off.
  const option = <K extends keyof StreamFilter>(key: K, value: NonNullable<StreamFilter[K]>, label: string, icon: IconName, also: StreamFilter = {}): PickItem => ({
    key: String(value),
    label,
    icon,
    checked: filter[key] === value,
    next: { ...filter, ...also, [key]: value },
  });
  const any = <K extends keyof StreamFilter>(key: K, label: string, also: StreamFilter = {}): PickItem => ({
    key: 'any',
    label,
    checked: !filter[key],
    next: { ...filter, ...also, [key]: undefined },
  });

  const templatesOn = useFeature('templates');
  // A todo status means todos, so the kind says Todos with it, and taking Todos off (or picking Notes) takes the status off too.
  const type = effectiveType(filter);
  // Templates and the unified Reminders/Scheduled view are selectable under Type on the journal.
  const offerTemplates = templatesOn && !onArchive && !onTrash;
  const offerScheduleTypes = pathname === '/journal' && !onArchive && !onTrash && !onHistory;
  const vaultScheduleCounts = useVaultScheduleCounts(inSpace && offerScheduleTypes ? filter.vaultId : undefined);
  const { reminders: barReminders, scheduled: barScheduled } = useEntryRemindersState(!!filter.reminder);
  const clearSpecialTypes = { template: undefined, reminder: undefined, feeds: undefined, feedPlatform: undefined };
  const kinds: PickItem[] = [
    { key: 'all', label: 'Any type', checked: !type && !filter.template && !filter.reminder, next: { ...filter, type: undefined, status: undefined, ...clearSpecialTypes } },
    ...(['note', 'todo', 'stack'] as const).map((t) => ({
      key: t,
      label: TYPE_LABEL[t],
      icon: TYPE_ICON[t],
      checked: type === t && !filter.template && !filter.reminder,
      next: { ...filter, type: t, status: t === 'todo' ? filter.status : undefined, ...clearSpecialTypes },
    })),
    ...(offerTemplates
      ? [{ key: 'template', label: 'Templates', icon: 'template' as const, checked: !!filter.template, next: { ...filter, type: undefined, status: undefined, ...clearSpecialTypes, template: true } }]
      : []),
    ...(offerScheduleTypes
      ? [
          {
            key: 'reminder',
            label: vaultScheduleCounts.total > 0 ? `Reminders (${vaultScheduleCounts.total})` : 'Reminders',
            icon: 'bell' as const,
            checked: !!filter.reminder,
            next: { ...filter, type: undefined, status: undefined, ...clearSpecialTypes, reminder: true, board: undefined },
          },
        ]
      : []),
  ];
  const kind = filter.reminder ? 'Reminders' : filter.template ? 'Templates' : type ? TYPE_LABEL[type] : undefined;
  const tag = index.tags.find((t) => t.id === filter.tagId);
  const group = index.tagGroups.groupOf.get(filter.tagId ?? '');
  const tagTitle = group ? `${group.title}: ${tag?.title ?? 'tag'}` : (tag?.title ?? 'Tag');
  const vault = vaults.find((v) => v.id === filter.vaultId);
  // The tags on the entries the page would show with the rest of its filters (the space, the kind, Contains, the
  // dates…), worked out when the menu opens, so none of them leads to an empty page.
  const tagItems = (): PickItem[] => {
    // Photos and the Map apply the Date filter by each photo's own day taken (`shotAt`), not the entry's day.
    const byPhotoDay = pathname === PHOTOS_PATH || pathname === MAP_PATH;
    const rest = entryMatcher({ ...filter, tagId: undefined, ...(byPhotoDay ? { when: undefined } : {}) }, today, sharedInto);
    const range = byPhotoDay && filter.when ? whenRange(filter.when, today) : undefined;
    const shownHere = (c: Card) => {
      if (c.type === 'tag' || !rest(c)) return false;
      // The history and the Trash have archived entries and templates among the rest.
      if (onHistory || onTrash) return true;
      if (!!c.archived !== !!filter.archived || !!c.template !== !!filter.template) return false;
      // The calendar and the timeline show todos with dates; Photos, Links and Files what entries hold.
      if (dated) return c.type === 'todo' && !!c.due;
      if (pathname === PHOTOS_PATH) return hasMediaInRange(c, range);
      if (pathname === LINKS_PATH) return contains(c, 'link');
      if (pathname === FILES_PATH) return contains(c, 'file');
      if (pathname === MAP_PATH) return hasPlace(c, placePoints, range, mapShownIn(params), mapBounds);
      return true;
    };
    // How many of the entries shown each tag is on: not shown, but it picks the few a section shows at first.
    const uses = new Map<string, number>();
    if (filter.reminder) {
      const allowedVaults = filter.vaultIds ? new Set(filter.vaultIds) : null;
      const seenRem = new Set<string>();
      for (const r of barReminders) {
        if (filter.vaultId && r.vaultId !== filter.vaultId) continue;
        if (!filter.vaultId && allowedVaults && !allowedVaults.has(r.vaultId)) continue;
        if (seenRem.has(r.cardId)) continue;
        seenRem.add(r.cardId);
        const c = index.byId.get(r.cardId);
        if (!c || c.type === 'tag' || c.deleted || !rest(c)) continue;
        for (const t of c.tags) uses.set(t, (uses.get(t) ?? 0) + 1);
      }
      const schedRest = entryMatcher({ ...filter, tagId: undefined, when: undefined, reminder: undefined }, today, sharedInto);
      const schedRange = filter.when ? whenRangeForScheduled(filter.when, today) : null;
      for (const s of barScheduled) {
        if (filter.vaultId && s.vaultId !== filter.vaultId) continue;
        if (!filter.vaultId && allowedVaults && !allowedVaults.has(s.vaultId)) continue;
        if (locked.has(s.vaultId) || s.payload.startsWith('e1:')) continue;
        try {
          const synth = scheduledToCard(s, parsePayload(s.payload));
          if (!synth || !schedRest(synth)) continue;
          if (schedRange) {
            const d = toDateKey(new Date(s.sendAt));
            if (d < schedRange[0] || d > schedRange[1]) continue;
          }
          for (const t of synth.tags) uses.set(t, (uses.get(t) ?? 0) + 1);
        } catch {
          // Malformed payload: ignore.
        }
      }
    } else {
      for (const c of onTrash ? index.trash : index.live) if (shownHere(c)) for (const t of c.tags) uses.set(t, (uses.get(t) ?? 0) + 1);
    }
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
        next: { ...filter, tagId: t.id },
      }));
    };
    const { groups, groupOf } = index.tagGroups;
    // Pinned tags first, then each group's in its order, then the rest by name.
    return [
      any('tagId', 'Any tag'),
      ...section('pinned', 'Pinned', index.pinnedTags.filter((t) => !groupOf.has(t.id) && keep(t))),
      ...groups.flatMap((g) => section(`group:${g.id}`, g.title, g.members.filter(keep), g.ordered)),
      ...section('tags', 'Tags', index.tags.filter((t) => !t.pinned && !groupOf.has(t.id) && keep(t))),
    ];
  };
  // The spaces to narrow a view across spaces to: those in the folder picked, as the list of spaces shows them.
  const spaceItems = (): PickItem[] => [
    any('vaultId', 'Any space'),
    ...sortVaults(vaults)
      .filter((v) => !(v.hidden && locked.has(v.id)) && (!scope || scope.ids.includes(v.id) || v.id === filter.vaultId))
      .map((v): PickItem => {
        const isLocked = locked.has(v.id);
        const display = resolveLockedDisplay(v, isLocked);
        return {
          key: v.id,
          label: display.name,
          icon: isLocked && display.showLockIcon ? 'lock' : isChatSpace(v) ? 'comment' : 'vault',
          checked: filter.vaultId === v.id,
          // Picked here, it narrows the layout across spaces, which keeps its chip, rather than going into the space.
          next: { ...filter, vaultId: v.id, across: place || undefined },
        };
      }),
  ];
  // Everything off but what the page is: its space, the Archive, Feeds view, how it's shown. On Photos or Files, their Type too.
  const cleared: StreamFilter = {
    sort: filter.sort,
    board: filter.board,
    archived: onArchive || undefined,
    feeds: onFeeds || undefined,
    vaultId: inSpace ? filter.vaultId : undefined,
    across: filter.across,
  };
  const clearTo = onLibrary ? libraryPath(pathname, cleared) : path(cleared);
  // A todo's status narrows Todos, so it's offered once Todos is picked (on the calendar, where everything is a todo, always).
  const showTodoStatus = !onLibrary && (dated || (type === 'todo' && !filter.template && !filter.reminder));

  return (
    <div className="filter-bar">
      <div className="filter-bar__chips" role="group" aria-label="Filters">
      {lead}
      {!dated && !onLibrary && (
        <PickMenu
          name="Type"
          label="Type of entry"
          title="Type"
          value={kind}
          items={() => kinds}
        />
      )}
      {showTodoStatus && (
        <PickMenu
          name="Status"
          label="Todo status"
          title="Status"
          value={filter.status && STATUS_LABEL[filter.status]}
          // Every todo on the calendar has a date.
          items={() => [any('status', 'Any status', { type: 'todo' }), ...STATUSES.filter((s) => !dated || s !== 'undated').map((s) => option('status', s, STATUS_LABEL[s], STATUS_ICON[s], { type: 'todo' }))]}
        />
      )}
      {!dated && !onLibrary && (
        <PickMenu
          name="Contains"
          label="What it holds"
          title="Contains"
          value={filter.has && CONTAINS_LABEL[filter.has]}
          items={() => [any('has', 'Anything'), ...(Object.keys(CONTAINS_CHOICE) as Contains[]).map((h) => option('has', h, CONTAINS_CHOICE[h], CONTAINS_ICON[h]))]}
        />
      )}
      {offerScheduleTypes && vaultScheduleCounts.total > 0 && (
        <Link
          replace
          role="switch"
          aria-checked={!!filter.reminder}
          className={`chip filter-chip filter-chip--toggle filter-chip--sched${filter.reminder ? ' is-set' : ''}`}
          to={path(
            filter.reminder
              ? without('reminder')
              : { ...filter, type: undefined, status: undefined, ...clearSpecialTypes, reminder: true, board: undefined },
          )}
          aria-label={`Scheduled & reminders (${vaultScheduleCounts.total})`}
          title={`Scheduled & reminders (${vaultScheduleCounts.total})`}
        >
          <Icon name={vaultScheduleCounts.scheduled > 0 ? 'clock' : 'bell'} size={13} />
          <span>{vaultScheduleCounts.total}</span>
        </Link>
      )}
      {/* A switch: pressed again, it's off. */}
      {onHistory && (
        <Link
          replace
          role="switch"
          aria-checked={!!filter.archived}
          className={`chip filter-chip filter-chip--toggle${filter.archived ? ' is-set' : ''}`}
          to={path(filter.archived ? without('archived') : { ...filter, archived: true })}
          title={filter.archived ? 'Back to changes to entries not archived' : 'Show changes to archived entries instead'}
        >
          {filter.archived && <Icon name="check" size={13} />}
          Archived
        </Link>
      )}
      {/* When entries were written: the date picker, which a day's heading opens too, at that day. */}
      {!dated && (
        <span className={`chip filter-chip${filter.when ? ' is-set' : ''}`}>
          <button
            type="button"
            className="filter-chip__open"
            aria-haspopup="dialog"
            aria-label={filter.when ? `Date: ${whenLabel(filter.when, today)}` : 'Date'}
            title={filter.when ? `Date: ${whenLabel(filter.when, today)}` : 'Filter by when it was written'}
            onClick={() => dates.open(filter.when)}
          >
            <span className="filter-chip__value">{filter.when ? whenLabel(filter.when, today) : 'Date'}</span>
            <Icon name="down" size={11} />
          </button>
        </span>
      )}
      <PickMenu
        name="Tag"
        label="Tag"
        title="Tag"
        noun="tags"
        tint={tag ? colorClass(tag) : ''}
        value={filter.tagId ? tagTitle : undefined}
        items={tagItems}
        empty="No entries shown here have tags."
      />
      {/* A space's own layouts are that space, named in the title: only on the views across spaces is it a filter. */}
      {pathname !== '/journal' && !inSpace && (
        <PickMenu
          name="Space"
          label="Space"
          title="Space"
          noun="spaces"
          value={filter.vaultId ? (vault ? resolveLockedDisplay(vault, locked.has(vault.id)).name : 'Space') : undefined}
          items={spaceItems}
          empty="No spaces."
        />
      )}
      {/* Shown only once applied, so after the filters that are always there, which then don't move. */}
      {/* A view across spaces keeps to the folder picked above the list of spaces: said here, so nothing seems missing. */}
      {filter.vaultIds && scope && (
        <span className="chip filter-chip is-set">
          <span className="filter-chip__value">In {scope.folder.label}</span>
          <button type="button" className="filter-chip__clear" aria-label={`Show every space, not only ${scope.folder.label}`} title="Show every space" onClick={() => pickFolder(BUILTIN_ALL)}>
            ×
          </button>
        </span>
      )}
      {/* As soon as any filter is on, a press takes them all off (a single one too, as its chip has no ×). */}
      {(chips.length > 0 || leadOn || (onFeeds && !!filter.feedPlatform)) && (
        <Link replace className="filter-bar__clear" to={clearTo} onClick={() => onClear?.()}>
          Clear all
        </Link>
      )}
      </div>
      {/* How the list is shown, apart from what's in it: at the right, on the first line, and on a phone kept in view
          as the chips scroll under it. */}
      {end && <div className="filter-bar__end">{end}</div>}
      {dates.dialog}
    </div>
  );
}

let lastActivity: { args: unknown[]; activity: Map<string, VaultActivity> } | null = null;
let mountedFilterPanels = 0;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    lastActivity = null;
  });
}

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
  readFeedIds?: ReadonlySet<string>,
  topFeedCardIds?: ReadonlyMap<string, string>,
): Map<string, VaultActivity> {
  const args = [vaults, index, sharedInto, locked, accountId, readFeedIds, topFeedCardIds];
  if (lastActivity && args.every((a, i) => a === lastActivity!.args[i])) return lastActivity.activity;
  const shown = sortVaults([...vaults]).filter((vault) => !(vault.hidden && locked.has(vault.id)));
  lastActivity = {
    args,
    activity: computeVaultActivity(shown, index.live, sharedInto, locked, accountId, Date.now(), index.lockedLastAt, {
      readFeedIds,
      topFeedCardIds,
    }),
  };
  return lastActivity.activity;
}

/** One choice in a filter chip's menu (`PickMenu`): a kind of entry, a status, a tag, a space… */
export interface PickItem {
  key: string;
  label: string;
  /** None for the Any… that takes the filter off; its words still line up with the rest. */
  icon?: IconName;
  tint?: string;
  /** The section it's listed under, when the choices come in groups: its ID and the title over it. */
  heading?: { id: string; title: string };
  /**
   * Its place among the few its section shows before it's opened (`SECTION_SHOWS`), most used first; unset for the
   * rest, which show once the section is opened or searched.
   */
  top?: number;
  checked: boolean;
  /** Optional subtle right-aligned secondary text (e.g. a place's entry count). */
  hint?: string;
  /** The filter it puts in place, on the page it's on; `to` for another page; or `onPick` for an in-page action. */
  next?: StreamFilter;
  to?: string;
  onPick?: () => void;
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
 * A filter chip: what it narrows by, or its choice once picked, over a menu of its choices, each chip's alike. With
 * `icon`, it's instead how the list is shown, like its order: a quiet button at the row's right, never tinted, naming
 * its choice (on a narrow phone, only its icon), over the same menu. A long list, like the tags or the spaces, has a search at the top once there are many, and its
 * choices under their headings (managing them is Settings' job, not a filter's). A section with many choices, like a tag group with
 * hundreds of tags, shows its few most used, and its heading opens it: the whole section, in the same
 * order, under the same search (now within it), with a way back. Escape or back leaves the section before the menu.
 * On a computer it's a menu under the chip; on a phone, a sheet from the foot of the screen, with room for a long
 * list. The choices are worked out only while it's open (`items`), as it reads every entry.
 */
export function PickMenu({
  name,
  label,
  title,
  noun,
  tint = '',
  value,
  icon,
  chipIcon,
  compactChip = false,
  items,
  empty = '',
}: {
  /** What the chip says while it's not in use. */
  name: string;
  /** What it narrows by, for its menu and screen readers. */
  label: string;
  /** The phone's sheet's title. */
  title: string;
  /** What the search looks for, plural; without it, there's no search. */
  noun?: string;
  tint?: string;
  value: string | undefined;
  /** For how the list is shown rather than a filter: the button's icon (see above). */
  icon?: IconName;
  /** Optional leading icon inside a standard filter chip (e.g., compact gender icon chip). */
  chipIcon?: IconName;
  /** When true alongside `chipIcon`, hides the chip text label to save filter-bar width while keeping full `aria-label` and `title`. */
  compactChip?: boolean;
  items: () => PickItem[];
  empty?: string;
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
  useEffect(() => {
    if (!shown) {
      setOpened(null);
      setQuery('');
    }
  }, [shown]);
  const close = () => {
    popover.close();
    setSheet(false);
    leaveSection();
  };
  // On a phone, back leaves an opened section before it closes the sheet or menu.
  useBackToClose(leaveSection, shown && !!opened);
  const navigate = useNavigate();
  const path = useFilterPath();
  const cancelAfterCloseRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelAfterCloseRef.current?.(), []);

  const all = shown ? items() : [];
  // A menu with no icons at all keeps no room for them.
  const iconed = all.some((i) => i.icon);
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

  const choose = (o: PickItem) => {
    close();
    if (o.onPick) {
      o.onPick();
      return;
    }
    // The one in use again changes nothing.
    if (!o.checked) {
      cancelAfterCloseRef.current?.();
      cancelAfterCloseRef.current = afterClosing(() => {
        cancelAfterCloseRef.current = null;
        void navigate(o.to ?? path(o.next ?? {}), { replace: true });
      });
    }
  };
  /**
   * The keys a menu takes: Up and Down move between its rows (from the search too), Home and End to the first and
   * last, and Enter in the search picks the first found, as a list with a search does elsewhere.
   */
  const onKeys = (e: KeyboardEvent<HTMLElement>) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.pick-menu__back, .pick-menu__list button')];
    const search = e.currentTarget.querySelector<HTMLInputElement>('.pick-menu__search');
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      if (i < 0 && search) search.focus();
      else rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home' && at >= 0) go(0);
    else if (e.key === 'End' && at >= 0) go(rows.length - 1);
    else if (e.key === 'Enter' && !composing(e) && document.activeElement === search) {
      const first = groups.flatMap((g) => g.items)[0];
      if (first) {
        e.preventDefault();
        choose(first);
      }
    }
  };
  const pick = (o: PickItem) => (
    <button
      key={o.key}
      type="button"
      role="menuitemradio"
      aria-checked={o.checked}
      className={o.tint?.trim() || undefined}
      // With no search, the choice in use takes the focus as the menu opens, so the keys start from it.
      autoFocus={o.checked && !(noun && all.length >= SEARCH_FROM) && window.matchMedia('(pointer: fine)').matches}
      onClick={() => choose(o)}
    >
      {o.icon ? <Icon name={o.icon} size={14} /> : iconed && <span className="pick-menu__no-icon" />}
      <span className="pick-menu__name">{o.label}</span>
      {o.hint && <span className="pick-menu__hint">{o.hint}</span>}
      {o.checked && <Icon name="check" size={14} />}
    </button>
  );

  const body = (
    <>
      {/* At the top, in the whole menu and in a section opened from it alike. */}
      {noun && all.length >= SEARCH_FROM && (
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

  const open = (e: MouseEvent<HTMLButtonElement>) => {
    leaveSection();
    if (window.matchMedia(PHONE).matches) setSheet(true);
    else popover.toggle(e);
  };
  return (
    <span
      ref={popover.root}
      className={
        icon
          ? 'filter-display'
          : `chip filter-chip${chipIcon && compactChip ? ' filter-chip--icon' : ''}${value ? ` is-set${tint}` : ''}`
      }
    >
      {icon ? (
        <button type="button" className="btn btn--quiet filter-display__open" aria-haspopup="menu" aria-expanded={shown} aria-label={`${label}: ${value}`} title={`${label}: ${value}`} onClick={open}>
          <Icon name={icon} size={15} />
          <span className="filter-display__value">{value}</span>
          <Icon name="down" size={11} />
        </button>
      ) : (
        <button
          type="button"
          className="filter-chip__open"
          aria-haspopup="menu"
          aria-expanded={shown}
          aria-label={value ? `${label}: ${value}` : label}
          onClick={open}
          title={value ? `${label}: ${value}` : `Filter by ${label.toLowerCase()}`}
        >
          {chipIcon && <Icon name={chipIcon} size={14} />}
          {!(chipIcon && compactChip) && <span className="filter-chip__value">{value ?? name}</span>}
          <Icon name="down" size={11} />
        </button>
      )}
      {popover.open && (
        // A menu with a search keeps one width as what it shows changes; the others are as wide as their words.
        <span
          className={`style-menu filter-chip__menu pick-menu${noun ? ' pick-menu--search' : ''}`}
          style={popover.fixedStyle(noun ? 280 : 200, !!icon)}
          role="menu"
          aria-label={label}
          onKeyDown={onKeys}
        >
          {body}
        </span>
      )}
      {sheet && (
        <PickSheet title={title} label={label} onClose={close} onKeys={onKeys} onEscape={() => (openedRef.current ? leaveSection() : close())}>
          {body}
        </PickSheet>
      )}
    </span>
  );
}

/** Where a filter's long menu opens as a sheet instead: a phone's width, as the app lays out for one. */
const PHONE = '(max-width: 859px)';

/** A phone's sheet for `PickMenu`, from the foot of the screen: its ×, back, Escape or a press outside closes it. */
function PickSheet({
  title,
  label,
  onClose,
  onEscape,
  onKeys,
  children,
}: {
  title: string;
  label: string;
  onClose: () => void;
  onEscape: () => void;
  onKeys: (e: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  useBackToClose(onClose);
  const backdrop = useBackdropClose(onClose);
  useDialogFocus(sheetRef);
  useEscapeToClose(onEscape);
  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={sheetRef} tabIndex={-1} className="dialog filter-chip__menu pick-menu pick-sheet" role="menu" aria-label={label} onKeyDown={onKeys}>
        <div className="pick-sheet__top">
          <h2 className="pick-sheet__title">{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The journal's order, at the right of its filter row: the order in use, named, over the same menu as the filters'
 * (a sheet on a phone). The board's columns take its place on the board (`BoardMenu`).
 */
export const SortMenu = memo(function SortMenu({ filter, defaultSort = 'written' }: { filter: StreamFilter; defaultSort?: StreamSort }) {
  const groups = useCardsSelect((v) => v.index.tagGroups.groups);
  const sort = filter.sort ?? defaultSort;
  const item = (s: StreamSort): PickItem => ({
    key: s,
    label: sortLabel(s, groups),
    checked: sort === s,
    next: { ...filter, sort: s === defaultSort ? undefined : s },
  });
  return (
    <PickMenu
      name="Sort"
      label="Sort"
      title="Sort"
      icon="sort"
      value={sortLabel(sort, groups)}
      items={() => [
        ...(Object.keys(SORT_LABEL) as BaseSort[]).map(item),
        // A group with no tags would sort everything under "No priority": it isn't offered until it has some.
        ...groups.filter((g) => g.ordered && g.members.length).map((g) => item(`group:${g.id}`)),
      ]}
    />
  );
});

/** The ways to lay out a list, at the right of its filter row (`LayoutMenu`). */
export type Layout = 'list' | 'board' | 'calendar' | 'timeline' | 'map' | 'photos' | 'links' | 'files';

const LAYOUTS: { id: Layout; label: string; icon: IconName; held?: boolean }[] = [
  { id: 'list', label: 'List', icon: 'list' },
  { id: 'board', label: 'Board', icon: 'board' },
  { id: 'calendar', label: 'Calendar', icon: 'calendar' },
  { id: 'timeline', label: 'Timeline', icon: 'timeline' },
  { id: 'map', label: 'Map', icon: 'map' },
  { id: 'photos', label: 'Photos', icon: 'image', held: true },
  { id: 'links', label: 'Links', icon: 'link', held: true },
  { id: 'files', label: 'Files', icon: 'file', held: true },
];

/**
 * A layout's title: the space's name when it shows one space, so a space's photos or timeline still say whose they
 * are, and its own name across spaces.
 */
export function useSpaceTitle(filter: StreamFilter, own: string): string {
  const { vaults, locked, accountId } = useCards();
  const vault = filter.vaultId && !filter.across ? vaults.find((x) => x.id === filter.vaultId) : undefined;
  const isLocked = !!vault && locked.has(vault.id);
  useEffect(() => {
    if (own && vault && !vault.hidden) rememberSpace(accountId, vault.id);
  }, [own, vault, accountId]);
  if (!vault) return own;
  return isLocked ? resolveLockedDisplay(vault, true).name || own : vault.name;
}

/** A space's ⋯ on the pages that are its own (`SpaceMenu`): none across spaces, and hidden while locked since none of its options work until unlocked. */
export function SpaceMenuFor({
  filter,
  onNotify,
  onRoomInfo,
  onSyncFeeds,
  syncingFeeds,
}: {
  filter: StreamFilter;
  onNotify?: () => void;
  onRoomInfo?: () => void;
  onSyncFeeds?: () => void;
  syncingFeeds?: boolean;
}) {
  const vault = useCardsSelect((v) => {
    const found = filter.vaultId && !filter.across ? v.vaults.find((x) => x.id === filter.vaultId) : undefined;
    return found && !found.withheld && !v.locked.has(found.id) ? found : undefined;
  });
  return vault ? (
    <SpaceMenu
      vault={vault}
      isTemplatesView={!!filter.template}
      onNotify={onNotify}
      onRoomInfo={onRoomInfo}
      onSyncFeeds={onSyncFeeds}
      syncingFeeds={syncingFeeds}
    />
  ) : null;
}

/**
 * The arrow back to the space before the title of its own Archive, Trash or History, on a computer too, where the
 * sidebar has no way back to it from there. Opened from the space's ⋯, it steps back, as a phone's back does;
 * reached any other way (a link, a reload), it goes to the space in this page's place. Nothing on the same places
 * across spaces, which the sidebar's More holds.
 */
export function useSpaceBack(filter: StreamFilter): ReactNode | undefined {
  const name = useSpaceTitle(filter, '');
  return name && filter.vaultId ? <SpaceBack name={name} vaultId={filter.vaultId} /> : undefined;
}

function SpaceBack({ name, vaultId }: { name: string; vaultId: string }) {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { accountId } = useServices();
  const { vaults, locked } = useCards();
  const vault = vaults.find((v) => v.id === vaultId);
  const fromSpace = !!(state as { fromSpace?: boolean } | null)?.fromSpace;
  const usesJournalLayout = !!vault && (isFeedSpace(vault) || !vault.chat?.defaultLayout || vault.chat.defaultLayout === 'list');
  const rememberedView =
    usesJournalLayout && !locked.has(vault.id) ? getRememberedSpaceViewPath(accountId, vault.id) : undefined;
  const fallback = rememberedView ?? (vault && !locked.has(vault.id) ? spacePath(vault) : journalPath({ vaultId }));
  return (
    <button
      type="button"
      className="icon-btn page__back"
      aria-label={`Back to ${name}`}
      title={`Back to ${name}`}
      onClick={() =>
        void (fromSpace && currentHistoryIdx() > getActiveSpaceHistory().rootIdx
          ? navigate(-1)
          : navigate(fallback, { replace: true }))
      }
    >
      <Icon name="left" />
    </button>
  );
}

/** A place's title: "Work · Archive" for a space's own, opened from its ⋯ menu, and the place's name across spaces. */
export function useSpacePlaceTitle(filter: StreamFilter, place: string): string {
  const name = useSpaceTitle(filter, '');
  return name ? `${name} · ${place}` : place;
}

/**
 * A space's ⋯ menu in its title bar (space places, settings, and on phones, call and shared-space actions).
 * Each place opens that space's own page, titled by it and with no Space chip, and back returns to the space.
 */
export function SpaceMenu({
  vault,
  isTemplatesView,
  onNotify,
  onRoomInfo,
  onSyncFeeds,
  syncingFeeds = false,
}: {
  vault: Vault;
  isTemplatesView?: boolean;
  onNotify?: () => void;
  onRoomInfo?: () => void;
  onSyncFeeds?: () => void;
  syncingFeeds?: boolean;
}) {
  const navigate = useNavigate();
  const { locked, locks } = useCards();
  const feedSpace = isFeedSpace(vault);
  const hasArchivedInFeedSpace = useCardsSelect(
    (v) => feedSpace && v.index.live.some((c) => c.type !== 'tag' && c.vaultId === vault.id && !!c.archived && !c.template),
  );
  const viewOnly = useViewOnly();
  const meetingsOn = useFeature('meetings');
  const aiMcpOn = useFeature('ai_mcp');
  // Redrawn when its timed AI session changes phase, never each second.
  const tempAi = useAiSession(aiMcpOn && !locked.has(vault.id) ? vault : null);
  const { start: startTempAi, revoke: revokeTempAi, busy: tempAiBusy } = useAiSessionActions();
  const endAiSessionOnLock = useEndAiSessionOnLock();
  const { config: translateCfg, update: updateTranslate } = useSpaceTranslateConfig(vault.id);
  const { startCall, startVoiceRoom, joinCall, activeCallsForVault, currentCall, setMinimized, busy } = useCalls();
  const { pathname, search, state } = useLocation();
  const inTemplatesView = isTemplatesView ?? new URLSearchParams(search).get('template') === '1';
  const fromSpace = !!(state as { fromSpace?: boolean } | null)?.fromSpace;
  // Where in the space this is: one of its places is ticked.
  const settingsPath = `/vault/${encodeURIComponent(vault.id)}`;
  const isSettingsRoute = pathname === settingsPath || pathname.startsWith(`${settingsPath}/`);
  const here = pathname === ARCHIVE_PATH ? 'archive' : pathname === TRASH_PATH ? 'trash' : pathname === '/history' ? 'history' : isSettingsRoute ? 'settings' : null;
  const popover = usePopover<HTMLSpanElement>();
  const [sheet, setSheet] = useState(false);
  const shown = !!popover.open || sheet;
  const close = () => {
    popover.close();
    setSheet(false);
  };
  const go = (to: string, place: string) => {
    close();
    if (place === here) return;
    // From the space itself, marked so its back arrow steps back to it (`SpaceBack`); from one of its places to
    // another, in that one's place, so back (the arrow or the browser's) still goes straight to the space (the
    // owner's call). Only once the menu's own back entry is off, or the replacing would take the space's place.
    afterClosing(() => void navigate(to, { state: { fromSpace: here ? fromSpace : true }, replace: !!here }));
  };
  const menuChrome = resolveSpaceChromeVisibility({
    hasSpace: true,
    isFeedSpace: feedSpace,
    isLocked: locked.has(vault.id),
    isWithheld: !!vault.withheld,
    isArchivedView: Boolean(here),
    isTemplatesView: inTemplatesView,
    isSharedSpace: (vault.members ?? 1) > 1,
    hasPinLock: vault.lock === 'pin',
    hasArchivedInFeedSpace,
    aiMcpEnabled: aiMcpOn,
    canOpenAiSession: Boolean(tempAi || canOpenAiSession(vault)),
  });
  const canCall = sheet && menuChrome.showSpaceMenuCalls;
  const activeList = canCall ? activeCallsForVault(vault.id) : [];
  const activeCall = activeList.find((c) => !c.dropIn);
  const activeRoom = activeList.find((c) => c.dropIn);
  const inThisCall = !!currentCall && currentCall.vaultId === vault.id;
  const inThisRoom = inThisCall && !!currentCall?.dropIn;
  const shared = (vault.members ?? 1) > 1;
  const showRoom = canShowVoiceRoom({ shared, meetingsOn, hasActiveRoom: !!activeRoom, inThisRoom });
  const inOtherCall = !!currentCall && !inThisCall;
  const startOrJoin = (kind: 'voice' | 'video') => {
    close();
    if (inThisCall) {
      setMinimized(false);
      return;
    }
    if (activeCall) {
      void joinCall(activeCall.id, kind === 'video');
      return;
    }
    void startCall(vault.id, kind, shared ? undefined : { invite: true, postInviteToChat: !!vault.chat?.telegram });
  };
  const openRoom = () => {
    close();
    if (inThisCall) {
      setMinimized(false);
      return;
    }
    if (activeRoom) {
      void joinCall(activeRoom.id, false);
      return;
    }
    void startVoiceRoom(vault.id, 'Lounge');
  };
  const onKeys = (e: KeyboardEvent<HTMLElement>) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.pick-menu__list button')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, at + step))]?.focus();
  };
  // No counts (the owner's call): the pages say how many they hold.
  const row = (place: string, icon: IconName, label: string, to: string) => (
    <button type="button" role="menuitemradio" aria-checked={place === here} onClick={() => go(to, place)}>
      <Icon name={icon} size={14} />
      <span className="pick-menu__name">{label}</span>
      {place === here && <Icon name="check" size={14} />}
    </button>
  );
  const canTranslate = !here && !locked.has(vault.id) && !vault.withheld;
  const toggleSpaceTranslate = () => {
    close();
    updateTranslate({ enabled: !translateCfg.enabled });
  };
  const body = (
    <div className="pick-menu__list">
      {feedSpace && onSyncFeeds && (
        <span className="style-menu__group">
          <button
            type="button"
            role="menuitem"
            disabled={syncingFeeds}
            onClick={() => {
              close();
              onSyncFeeds();
            }}
          >
            <Icon name="download" size={14} />
            <span className="pick-menu__name">{syncingFeeds ? 'Syncing feeds…' : 'Sync feeds'}</span>
          </button>
        </span>
      )}
      {canCall && (
        <span className="style-menu__group">
          {showRoom && (
            <button type="button" role="menuitem" disabled={busy || inOtherCall} onClick={openRoom}>
              <Icon name="headphones" size={14} />
              <span className="pick-menu__name">
                {inThisRoom
                  ? 'Return to voice room'
                  : activeRoom
                    ? `Drop into ${activeRoom.roomName ?? 'Voice Room'}`
                    : 'Voice room (drop in)'}
              </span>
            </button>
          )}
          <button type="button" role="menuitem" disabled={busy || inOtherCall} onClick={() => startOrJoin('voice')}>
            <Icon name="phone" size={14} />
            <span className="pick-menu__name">{inThisCall ? 'Return to call' : activeCall ? 'Join voice call' : 'Voice call'}</span>
          </button>
          <button type="button" role="menuitem" disabled={busy || inOtherCall} onClick={() => startOrJoin('video')}>
            <Icon name="video" size={14} />
            <span className="pick-menu__name">{inThisCall ? 'Return to call' : activeCall ? 'Join video call' : 'Video call'}</span>
          </button>
        </span>
      )}
      {sheet && shared && (onNotify || onRoomInfo) && (
        <span className="style-menu__group">
          {onNotify && (
            <button type="button" role="menuitem" onClick={() => { close(); afterClosing(onNotify); }}>
              <Icon name="bell" size={14} />
              <span className="pick-menu__name">Notifications</span>
            </button>
          )}
          {onRoomInfo && (
            <button type="button" role="menuitem" onClick={() => { close(); afterClosing(onRoomInfo); }}>
              <Icon name="info" size={14} />
              <span className="pick-menu__name">About this space</span>
            </button>
          )}
        </span>
      )}
      {canTranslate && (
        <span className="style-menu__group">
          <button type="button" role="menuitemcheckbox" aria-checked={translateCfg.enabled} onClick={toggleSpaceTranslate}>
            <Icon name="translate" size={14} />
            <span className="pick-menu__name">
              {translateCfg.enabled ? `Translate space · ${languageName(translateCfg.to)}` : 'Translate space'}
            </span>
            {translateCfg.enabled && <Icon name="check" size={14} />}
          </button>
        </span>
      )}
      {menuChrome.showSpaceMenuViewOnly && (
        <span className="style-menu__group">
          <button type="button" role="menuitemcheckbox" aria-checked={viewOnly} onClick={() => { close(); setViewOnly(!viewOnly); }}>
            <Icon name="eye" size={14} />
            <span className="pick-menu__name">View only</span>
            {viewOnly && <Icon name="check" size={14} />}
          </button>
        </span>
      )}
      <span className="style-menu__group">
        {menuChrome.showSpaceMenuArchive && row('archive', 'archive', 'Archive', journalPath({ vaultId: vault.id, archived: true }))}
        {menuChrome.showSpaceMenuTrash && row('trash', 'trash', 'Trash', trashPath({ vaultId: vault.id }))}
        {menuChrome.showSpaceMenuHistory && row('history', 'history', 'History', historyPath({ vaultId: vault.id }))}
      </span>
      <span className="style-menu__group">
        {menuChrome.showHeaderLockButton && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              locks.lock(vault.id);
              endAiSessionOnLock(vault);
            }}
          >
            <Icon name="lock" size={14} />
            <span className="pick-menu__name">Lock now</span>
          </button>
        )}
        {menuChrome.showSpaceMenuAiSession && (
          tempAi ? (
            <button
              type="button"
              role="menuitem"
              disabled={tempAiBusy}
              onClick={() => {
                close();
                void revokeTempAi(vault.id);
              }}
            >
              <Icon name="clock" size={14} />
              <span className="pick-menu__name">Revoke temporary AI</span>
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={tempAiBusy}
              onClick={() => {
                close();
                void startTempAi(vault.id, quickAiSessionAccess(), 5);
              }}
            >
              <Icon name="clock" size={14} />
              <span className="pick-menu__name">Allow AI for 5 min</span>
            </button>
          )
        )}
        {row('settings', 'settings', 'Space settings', settingsPath)}
      </span>
    </div>
  );
  return (
    <span ref={popover.root} className="space-menu">
      <button
        type="button"
        className="icon-btn"
        aria-haspopup="menu"
        aria-expanded={shown}
        aria-label={`More in ${vault.name}`}
        title="Archive, Trash, History and settings"
        onClick={(e) => (window.matchMedia(PHONE).matches ? setSheet(true) : popover.toggle(e))}
      >
        <Icon name="more" />
      </button>
      {popover.open && (
        <span className="style-menu filter-chip__menu pick-menu" style={popover.fixedStyle(200, true)} role="menu" aria-label={vault.name} onKeyDown={onKeys}>
          {body}
        </span>
      )}
      {sheet && (
        <PickSheet title={vault.name} label={vault.name} onClose={close} onKeys={onKeys} onEscape={close}>
          {body}
        </PickSheet>
      )}
    </span>
  );
}

/** The layout a page is, from its address. */
export function layoutOf(pathname: string, filter: StreamFilter): Layout {
  if (pathname === '/calendar' || pathname === '/timeline') return pathname === '/calendar' ? 'calendar' : 'timeline';
  if (pathname === PHOTOS_PATH) return 'photos';
  if (pathname === MAP_PATH) return 'map';
  if (pathname === LINKS_PATH) return 'links';
  if (pathname === FILES_PATH) return 'files';
  return filter.board ? 'board' : 'list';
}

/**
 * How a space is laid out, at the right of its filter row, over a menu like the filters' (a sheet on a phone): List
 * and Board, Calendar and Timeline for its todos by their dates, Map for where its entries were written and photos
 * taken (since 2026-12-05), then Photos, Links and Files, what its entries hold.
 * Each keeps what of the filter it takes; the space and the tag always. Only a space has them all (the owner's call,
 * 2026-12-05): a list that isn't one space (Today, a tag across spaces, the Archive) or that is its templates is a
 * list or a board, and the layouts across spaces, from More, have none, being places of their own.
 */
export function LayoutMenu({ filter, only }: { filter: StreamFilter; only?: 'lists' }) {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const groups = useCardsSelect((v) => v.index.tagGroups.groups);
  const boardsOn = useFeature('boards');
  const planningOn = useFeature('planning');
  const current = layoutOf(pathname, filter);
  const inSpace = !!filter.vaultId && !filter.across && pathname !== ARCHIVE_PATH;
  if (!inSpace && (isDatedPage(pathname) || isLibraryPage(pathname))) return null;
  const to = (id: Layout): string => {
    switch (id) {
      case 'list':
        return journalPath({ ...filter, board: undefined });
      case 'board':
        return journalPath({ ...filter, board: filter.board ?? lastBoard(groups) });
      case 'calendar':
      case 'timeline': {
        // Due today or upcoming is a window of dates, which these show whole.
        const dated = datedFilter(filter) ?? { tagId: filter.tagId, vaultId: filter.vaultId };
        const status = dated.status === 'today' || dated.status === 'upcoming' ? undefined : dated.status;
        // Moving between the two keeps the month or weeks in sight.
        return datedPath(`/${id}` as DatedPage, { ...dated, status }, isDatedPage(pathname) ? params : undefined);
      }
      case 'map':
        return libraryPath(MAP_PATH, filter);
      default:
        return libraryPath(id === 'photos' ? PHOTOS_PATH : id === 'links' ? LINKS_PATH : FILES_PATH, filter);
    }
  };
  const baseShown = only === 'lists' || !inSpace ? LAYOUTS.filter((l) => l.id === 'list' || l.id === 'board') : LAYOUTS;
  const shown = baseShown.filter((l) => {
    if (l.id === 'board' && !boardsOn && current !== 'board') return false;
    if ((l.id === 'calendar' || l.id === 'timeline') && !planningOn && current !== l.id) return false;
    return true;
  });
  if (shown.length <= 1) return null;
  const at = LAYOUTS.find((l) => l.id === current)!;
  return (
    <PickMenu
      name="Layout"
      label="Layout"
      title="Show as"
      icon={at.icon}
      value={at.label}
      items={() =>
        shown.map((l) => ({
          key: l.id,
          label: l.label,
          icon: l.icon,
          heading: l.held ? { id: 'held', title: 'What they hold' } : undefined,
          checked: l.id === current,
          to: to(l.id),
        }))
      }
    />
  );
}

/** On the board, in the sort's place: what its columns are, todo state or a tag group's tags, or another group set up. */
export function BoardMenu({ filter }: { filter: StreamFilter }) {
  const groups = useCardsSelect((v) => v.index.tagGroups.groups).filter((g) => g.members.length);
  const current = filter.board === STATE_BOARD ? { id: STATE_BOARD, title: 'Todo state' } : groups.find((g) => g.id === filter.board);
  if (!current) return null;
  const item = (id: string, label: string): PickItem => ({ key: id, label, checked: current.id === id, next: { ...filter, board: id } });
  return (
    <PickMenu
      name="Columns"
      label="Columns"
      title="Columns"
      icon="board"
      value={`By ${current.title.toLowerCase()}`}
      items={() => [item(STATE_BOARD, 'By todo state'), ...groups.map((g) => item(g.id, `By ${g.title.toLowerCase()}`)), item('pick', 'Other…')]}
    />
  );
}

/**
 * Resolves the 1-line sidebar last-message preview for a space, substituting the translated snippet
 * whenever a matching translation is active (whole-space translation ON, or manual override), while
 * preserving any group-chat sender prefix ("Mia: Hello") and honoring "Do not translate" languages.
 */
export function resolveSidebarPreview({
  fallback,
  senderPrefix,
  pieces,
  translation,
  enabled,
  to,
  skipLangs,
}: {
  fallback: string;
  senderPrefix?: string;
  pieces: readonly string[] | null;
  translation: Translation | 'working' | undefined;
  enabled: boolean;
  to: string;
  skipLangs: readonly string[];
}): string {
  if (!pieces || !translation || translation === 'working') return fallback;
  if (translation.source !== pieces.join('\n')) return fallback;
  if (enabled && !sameLanguageCode(translation.to, to)) return fallback;
  if (!enabled && translation.auto) return fallback;
  if (!translation.shown) return fallback;
  if (enabled && translation.auto && matchesSkipLang(translation.from, skipLangs)) return fallback;
  const snippet = translatedSnippet(translation.pieces);
  if (!snippet) return fallback;
  return senderPrefix ? `${senderPrefix}: ${snippet}` : snippet;
}

const SidebarPreview = memo(function SidebarPreview({
  vault,
  activity,
  locked,
  skipLangs,
}: {
  vault: Vault;
  activity: VaultActivity | undefined;
  locked: boolean;
  skipLangs: readonly string[];
}) {
  const { keyring } = useServices();
  const { config } = useSpaceTranslateConfig(vault.id);
  const hydrated = useTranslationsHydrated();
  const card = !locked && !vault.withheld ? activity?.lastCard : undefined;
  const pieces = useMemo(() => (card ? extractCardTranslationPieces(card) : null), [card]);
  const translation = useTranslation(card?.id ?? '');
  const stayOnDevice = !vaultAllowsCloudTranslate(vault) || keyring.isEncrypted(vault.id);

  useEffect(() => {
    if (!hydrated || !config.enabled || !card || !pieces) return;
    const source = pieces.join('\n');
    const sent = card.sentTranslation;
    if (sent && sent.source === source && (sameLanguageCode(sent.to, config.to) || (sent.from !== 'und' && sameLanguageCode(sent.from, config.to)))) {
      return;
    }
    requestSidebarTranslate({
      cardId: card.id,
      vaultId: vault.id,
      pieces,
      to: config.to,
      server: !stayOnDevice,
      keep: !stayOnDevice,
      skipLangs,
    });
  }, [hydrated, config.enabled, config.to, card?.id, card?.updatedAt, card?.sentTranslation, vault.id, pieces, stayOnDevice, skipLangs]);

  const effectiveTranslation = useMemo(() => {
    if (translation) return translation;
    const sent = card?.sentTranslation;
    if (!sent || !pieces || sent.source !== pieces.join('\n')) return undefined;
    if (!config.enabled || !sameLanguageCode(sent.to, config.to)) return undefined;
    return {
      source: sent.source,
      pieces: sent.pieces,
      from: sent.from,
      to: sent.to,
      shown: true,
      saved: false,
      auto: true,
    };
  }, [translation, card?.sentTranslation, pieces, config.enabled, config.to]);

  const text = resolveSidebarPreview({
    fallback: activity?.preview || '',
    senderPrefix: activity?.senderPrefix,
    pieces,
    translation: effectiveTranslation,
    enabled: config.enabled,
    to: config.to,
    skipLangs,
  });

  return <span className="nav-chat__preview">{text || '\u00a0'}</span>;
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
  const navigate = useNavigate();
  const { accountId, repo, engine, locks, latest } = useServices();
  const endAiSessionOnLock = useEndAiSessionOnLock();
  const { skipLangs } = useSkipLangs();
  const seen = useVaultSeen(accountId);
  const readFeedIds = useReadFeedIds();
  const topFeedCardIds = useRememberedFeedTopPosts(accountId);
  const indexById = useCardsSelect((v) => v.index.byId);
  const { archivedCount, trashCount, vaults, chatFolders, activity, locked, unread } = useCardsSelect(
    (v) => ({
      archivedCount: v.index.archivedCount,
      trashCount: v.index.trash.length,
      vaults: v.vaults,
      chatFolders: v.chatFolders,
      activity: spaceActivity(v.vaults, v.index, v.sharedInto, v.locked, v.accountId, readFeedIds, topFeedCardIds),
      locked: v.locked,
      unread: unreadBySpace({ index: v.index, sharedInto: v.sharedInto, vaults: v.vaults, locked: v.locked, accountId: v.accountId, seen, readFeedIds }),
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
        if (
          !other ||
          act.lastAt !== other.lastAt ||
          act.preview !== other.preview ||
          act.timeLabel !== other.timeLabel ||
          act.lastCard?.id !== other.lastCard?.id ||
          act.lastCard?.updatedAt !== other.lastCard?.updatedAt
        ) {
          return false;
        }
      }
      return true;
    },
  );
  const { pathname } = useLocation();
  useEffect(() => {
    mountedFilterPanels++;
    return () => {
      mountedFilterPanels = Math.max(0, mountedFilterPanels - 1);
      if (mountedFilterPanels === 0) {
        lastActivity = null;
      }
    };
  }, []);
  useEffect(() => {
    lastActivity = null;
  }, [accountId]);
  const onJournal = pathname === '/journal';
  const onArchive = pathname === ARCHIVE_PATH;
  const onHistory = pathname === '/history';
  const onDated = isDatedPage(pathname);
  const onLibrary = isLibraryPage(pathname);
  // On a place across spaces (from More), rather than a space's own (from its ⋯ menu).
  const across = !!filter.across || !filter.vaultId;
  const path = useFilterPath();
  const tagGroups = useCardsSelect((v) => v.index.tagGroups.groups);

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
      {badge !== undefined && badge > 0 ? <span className="nav-item__badge" role="img" aria-label={`${badge} unread`}>{badge}</span> : count !== undefined && <span className="nav-item__count">{count}</span>}
    </Link>
  );

  // A hidden vault stays out of sight until it's unlocked from Vaults.
  const shownVaults = sortVaultsByActivity(
    vaults.filter((v) => !(v.hidden && locked.has(v.id))),
    activity,
  );
  const { active: activeVaults, archived: archivedVaults } = splitArchivedVaults(shownVaults);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [savedTab, pickSavedTab] = useSidebarTab();
  // The sheet over a page (`onPick`) starts on the tab picked last but keeps its own, so the list of spaces under the
  // page is as it was left, back from it.
  const [sheetTab, setSheetTab] = useState<SidebarTab | null>(savedTab);
  const pickTab = onPick ? setSheetTab : pickSavedTab;
  const activeTab = shownTab(onPick ? sheetTab : savedTab, shownVaults.length, !!account);
  const archivedIdSet = new Set(archivedVaults.map((v) => v.id));
  let totalUnread = 0;
  for (const [vid, n] of unread.entries()) {
    if (!archivedIdSet.has(vid)) totalUnread += n;
  }
  // The folder picked here also scopes the views across spaces (`useJournalFilter`).
  const validFolder = useFolder(activeVaults, chatFolders).id;
  const filteredVaults = filterVaultsByFolder(activeVaults, validFolder, chatFolders);
  const tabsOfFolders = folderTabs(activeVaults, chatFolders);
  const swipe = useFolderSwipe(tabsOfFolders, validFolder);
  // A space's own menu, from a right-click on its row, or a hold on a phone (since 2026-12-05; before, a pin button on
  // every row).
  const [spaceMenu, setSpaceMenu] = useState<{ vault: Vault; at: Point } | null>(null);
  const hold = useHoldForMenu<Vault>((vault, at) => setSpaceMenu({ vault, at }));
  const notifyDefault = useNotifyDefault();
  const hasSharedSpaces = shownVaults.some((v) => (v.members ?? 1) > 1);
  const planningOn = useFeature('planning');
  const onlineSpaces = useOnlineSpaces(hasSharedSpaces);
  const tgPresenceMap = useTelegramPresenceMap(accountId);
  const { reminders: allEntryReminders, scheduled: allScheduledCards } = useEntryRemindersState();
  const visibleUpcomingCount =
    allEntryReminders.filter((r) => !(vaults.find((v) => v.id === r.vaultId)?.hidden && locked.has(r.vaultId))).length +
    allScheduledCards.filter((s) => !(vaults.find((v) => v.id === s.vaultId)?.hidden && locked.has(s.vaultId))).length;
  const now = Date.now();
  const tz = deviceTimeZone();

  const navSort = filter.sort === 'written' ? undefined : filter.sort;

  return (
    <div className="filters">
      <div className="filters__body">
        {activeTab === 'views' && (
          <nav aria-label="More">
            {/* Open todos due by today, across the spaces in the folder picked: the most used view, so first. */}
            {link('today', 'Today', journalPath({ sort: navSort, status: 'today' }), onJournal && filter.status === 'today' && !filter.tagId && !filter.vaultId, 'today')}
            {link('reminders', 'Reminders', '/reminders', pathname === '/reminders', 'bell', visibleUpcomingCount || undefined)}
            {link('feeds', 'Feeds', journalPath({ sort: navSort, feeds: true }), onJournal && !!filter.feeds && !filter.vaultId, 'rss')}
            {link('history', 'History', historyPath({ ...(onJournal || onDated || onArchive || onLibrary ? { ...filter, sort: navSort, feeds: undefined, feedPlatform: undefined } : { sort: navSort }), across: true }), onHistory && across, 'history')}
            {/* Across every space (the folder picked): the calendar, the timeline, Photos, Links and Files, whose Space
                chip narrows them. A space's own are in its Layout menu (`LayoutMenu`). */}
            {planningOn && link('calendar', 'Calendar', datedPath('/calendar', { across: true }), pathname === '/calendar' && !!filter.across, 'calendar')}
            {planningOn && link('timeline', 'Timeline', datedPath('/timeline', { across: true }), pathname === '/timeline' && !!filter.across, 'timeline')}
            {link('map', 'Map', libraryPath(MAP_PATH, { across: true }), pathname === MAP_PATH && !!filter.across, 'map')}
            {link('photos', 'Photos', libraryPath(PHOTOS_PATH, { across: true }), pathname === PHOTOS_PATH && !!filter.across, 'image')}
            {link('links', 'Links', libraryPath(LINKS_PATH, { across: true }), pathname === LINKS_PATH && !!filter.across, 'link')}
            {link('files', 'Files', libraryPath(FILES_PATH, { across: true }), pathname === FILES_PATH && !!filter.across, 'file')}
            {/* Put away, and thrown away: each a page of its own, out of the journal. */}
            {link('archive', 'Archive', journalPath({ sort: navSort, archived: true, across: true }), onArchive && across, 'archive', archivedCount || undefined)}
            {link('trash', 'Trash', trashPath({ across: true }), pathname === TRASH_PATH && across, 'trash', trashCount || undefined)}
          </nav>
        )}

        {activeTab === 'account' && account?.panel}

        {activeTab === 'vaults' && (
          <nav aria-label="Spaces" className="sidebar__vaults" onPointerDown={swipe.start} onPointerUp={swipe.end} onPointerCancel={swipe.cancel}>
            {/* The folders as tabs, with more than one space, plus pinned + New and Edit actions. */}
            <div className="folder-tabs">
              <div className="folder-tabs__scroll" role="tablist" aria-label="Folders">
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
              </div>
              <div className="folder-tabs__actions">
                <Link
                  to="/vaults/new"
                  className={`folder-tab folder-tab--new${pathname === '/vaults/new' ? ' is-active' : ''}`}
                  title="New space (notes or feed source)"
                  aria-label="New space"
                  onClick={onPick}
                >
                  <Icon name="plus" size={14} />
                  <span>New</span>
                </Link>
                <Link
                  to="/vaults"
                  className={`folder-tab folder-tab--edit${/^\/(vault|folders)/.test(pathname) && pathname !== '/vaults/new' ? ' is-active' : ''}`}
                  title="Edit spaces and folders"
                  onClick={onPick}
                >
                  Edit
                </Link>
              </div>
            </div>
            <div key={validFolder} className={`folder-pane${swipe.from ? ` folder-pane--${swipe.from}` : ''}`}>
            {filteredVaults.map((v) => {
              const shared = (v.members ?? 1) > 1;
              const isLocked = locked.has(v.id);
              const display = resolveLockedDisplay(v, isLocked);
              const layoutIcon = v.chat?.defaultLayout ? LAYOUTS.find((l) => l.id === v.chat?.defaultLayout)?.icon : undefined;
              const icon: IconName = display.showLockIcon ? 'lock' : layoutIcon ?? (isChatSpace(v) ? 'comment' : v.id === quickNotesId(accountId) ? 'notes' : 'vault');
              const active = filter.vaultId === v.id;
              const badge = unread.get(v.id) ?? 0;
              const muted = shared && isMutedNow(effectiveNotify(v.notify, notifyDefault), now, tz);
              const pinned = !!v.pinned_at;
              const act: VaultActivity | undefined = activity.get(v.id);
              const narrowSheet = !!onPick && !!filter.across;
              // Desktop sidebar space switching replaces the current top-level destination so browser Back
              // doesn't bounce back through previously visited spaces; mobile SpacesHome (`account` present) still pushes.
              const replaceSpaceSwitch = narrowSheet || !account;
              const feedSpace = isFeedSpace(v);
              const canRestoreFeedPost = !active && feedSpace && !isLocked && !v.withheld && !narrowSheet;
              const rememberedPost = canRestoreFeedPost ? getRememberedFeedPost(accountId, v.id) : undefined;
              const rememberedCard = rememberedPost ? indexById.get(rememberedPost.cardId) : undefined;
              const rememberedAllowsSensitive =
                !!rememberedPost &&
                new URLSearchParams(rememberedPost.backgroundPath.split('?')[1] ?? '').get('sensitive') === '1';
              const rememberedIsSensitive =
                !!rememberedCard &&
                rememberedCard.type !== 'tag' &&
                isFeedCardSensitive(rememberedCard.feed, v.chat?.feed);
              const restorePost =
                rememberedPost &&
                isVaultJournalPath(rememberedPost.backgroundPath, v.id) &&
                rememberedCard &&
                !rememberedCard.deleted &&
                rememberedCard.vaultId === v.id &&
                (!rememberedIsSensitive || rememberedAllowsSensitive)
                  ? rememberedPost
                  : undefined;
              const usesJournalLayout = feedSpace || !v.chat?.defaultLayout || v.chat.defaultLayout === 'list';
              const rememberedView =
                !active && usesJournalLayout && !isLocked && !v.withheld && !narrowSheet
                  ? getRememberedSpaceViewPath(accountId, v.id)
                  : undefined;
              const to = restorePost
                ? entryPath(restorePost.cardId)
                : isLocked
                  ? journalPath({ vaultId: v.id, sort: navSort })
                  : narrowSheet
                    ? path({ ...filter, sort: navSort, vaultId: v.id, across: undefined })
                    : (rememberedView ?? spacePath(v, navSort, lastBoard(tagGroups)));
              const linkState = restorePost ? makeRestoredFeedPostState(restorePost.backgroundPath) : undefined;
              const handleSpaceClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
                let targetTo = to;
                if (active && !isLocked) {
                  // Clicked again while open, for the posts that came since. Any space may have feeds, not only a Feed Space.
                  const { index, sharedInto } = latest();
                  const newest = newestIn(index, sharedInto, v.id);
                  noteRevisit(v.id);
                  markVaultSeen(accountId, v.id, newest.at, newest.feedAt);
                }
                if (active && feedSpace) {
                  const prev = getRememberedFeedPost(accountId, v.id);
                  clearRememberedFeedPost(accountId, v.id);
                  if (prev) {
                    requestFeedScrollRestore(accountId, prev.backgroundPath);
                    if (isVaultJournalPath(prev.backgroundPath, v.id)) targetTo = prev.backgroundPath;
                  }
                }
                if (!narrowSheet && !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  onPick?.();
                  switchToSpace(navigate, {
                    targetSpaceId: v.id,
                    to: targetTo,
                    state: linkState,
                    restorePost: restorePost
                      ? { cardId: restorePost.cardId, backgroundPath: restorePost.backgroundPath }
                      : null,
                    pushFromMobileHome: !!account,
                    dismissOverlays: dismissOverlaysHere,
                    afterOverlayClose: afterClosing,
                  });
                  return;
                }
                onPick?.();
              };
              return (
                <div key={v.id} className={`nav-chat__row${active ? ' is-active' : ''}${pinned ? ' is-pinned' : ''}`}>
                  {/* Opens the space in its default layout (or its unlock box when locked); in a sheet over an across-spaces view, narrows it. */}
                  <Link
                    to={to}
                    state={linkState}
                    replace={replaceSpaceSwitch}
                    className={`nav-item nav-chat${active ? ' active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={handleSpaceClick}
                    {...hold(v)}
                  >
                    <i className="nav-item__icon">
                      {(() => {
                        const tg = v.chat?.telegram && !isSavedMessages(v) && !isLocked ? tgPresenceMap.get(v.id) : undefined;
                        return (
                          <SpaceAvatar
                            vault={v}
                            avatarUrl={tg?.avatarUrl}
                            fallbackIcon={icon}
                            size={30}
                            online={(shared && !isLocked && onlineSpaces.has(v.id)) || isTelegramOnline(tg)}
                            locked={isLocked}
                          />
                        );
                      })()}
                    </i>
                    <span className="nav-chat__body">
                      <span className="nav-chat__top">
                        <span className={`nav-chat__name${badge > 0 ? ' has-unread' : ''}`}>{display.name}</span>
                        {muted && (
                          <span className="nav-chat__muted" title="Muted">
                            <Icon name="bellOff" size={12} />
                          </span>
                        )}
                        {/* A mark, not a button: pinning is in the space's menu (a right-click, or a hold on a phone). */}
                        {pinned && (
                          <span className="nav-chat__pinned" title="Pinned to the top">
                            <Icon name="pin" size={12} />
                          </span>
                        )}
                        {act?.timeLabel && <span className="nav-chat__time">{act.timeLabel}</span>}
                      </span>
                      <span className="nav-chat__bottom">
                        <SidebarPreview vault={v} activity={act} locked={isLocked} skipLangs={skipLangs} />
                        {badge > 0 && <span className="nav-item__badge" role="img" aria-label={`${badge} unread`}>{badge}</span>}
                      </span>
                    </span>
                  </Link>
                </div>
              );
            })}
            {filteredVaults.length === 0 && <div className="nav-chat__empty">No spaces in this folder.</div>}
            {archivedVaults.length > 0 && validFolder === BUILTIN_ALL && (
              <div className="nav-archived">
                <button
                  type="button"
                  className="nav-archived__toggle"
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((o) => !o)}
                >
                  <Icon name="archive" size={14} />
                  <span>Archived ({archivedVaults.length})</span>
                  <Icon name={archivedOpen ? 'up' : 'down'} size={14} />
                </button>
                {archivedOpen &&
                  archivedVaults.map((v) => {
                    const shared = (v.members ?? 1) > 1;
                    const isLocked = locked.has(v.id);
                    const display = resolveLockedDisplay(v, isLocked);
                    const layoutIcon = v.chat?.defaultLayout ? LAYOUTS.find((l) => l.id === v.chat?.defaultLayout)?.icon : undefined;
                    const icon: IconName = display.showLockIcon ? 'lock' : layoutIcon ?? (isChatSpace(v) ? 'comment' : v.id === quickNotesId(accountId) ? 'notes' : 'vault');
                    const active = filter.vaultId === v.id;
                    const act: VaultActivity | undefined = activity.get(v.id);
                    const narrowSheet = !!onPick && !!filter.across;
                    const replaceSpaceSwitch = narrowSheet || !account;
                    const feedSpace = isFeedSpace(v);
                    const rememberedPost =
                      !active && feedSpace && !isLocked && !v.withheld && !narrowSheet
                        ? getRememberedFeedPost(accountId, v.id)
                        : undefined;
                    const rememberedCard = rememberedPost ? indexById.get(rememberedPost.cardId) : undefined;
                    const rememberedAllowsSensitive =
                      !!rememberedPost &&
                      new URLSearchParams(rememberedPost.backgroundPath.split('?')[1] ?? '').get('sensitive') === '1';
                    const rememberedIsSensitive =
                      !!rememberedCard &&
                      rememberedCard.type !== 'tag' &&
                      isFeedCardSensitive(rememberedCard.feed, v.chat?.feed);
                    const restorePost =
                      rememberedPost &&
                      isVaultJournalPath(rememberedPost.backgroundPath, v.id) &&
                      rememberedCard &&
                      !rememberedCard.deleted &&
                      rememberedCard.vaultId === v.id &&
                      (!rememberedIsSensitive || rememberedAllowsSensitive)
                        ? rememberedPost
                        : undefined;
                    const usesJournalLayout = feedSpace || !v.chat?.defaultLayout || v.chat.defaultLayout === 'list';
                    const rememberedView =
                      !active && usesJournalLayout && !isLocked && !v.withheld && !narrowSheet
                        ? getRememberedSpaceViewPath(accountId, v.id)
                        : undefined;
                    const to = restorePost
                      ? entryPath(restorePost.cardId)
                      : isLocked
                        ? journalPath({ vaultId: v.id, sort: navSort })
                        : narrowSheet
                          ? path({ ...filter, sort: navSort, vaultId: v.id, across: undefined })
                          : (rememberedView ?? spacePath(v, navSort, lastBoard(tagGroups)));
                    const linkState = restorePost ? makeRestoredFeedPostState(restorePost.backgroundPath) : undefined;
                    const handleSpaceClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
                      let targetTo = to;
                      if (active && feedSpace) {
                        const prev = getRememberedFeedPost(accountId, v.id);
                        clearRememberedFeedPost(accountId, v.id);
                        if (prev) {
                          requestFeedScrollRestore(accountId, prev.backgroundPath);
                          if (isVaultJournalPath(prev.backgroundPath, v.id)) targetTo = prev.backgroundPath;
                        }
                      }
                      if (!narrowSheet && !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                        e.preventDefault();
                        onPick?.();
                        switchToSpace(navigate, {
                          targetSpaceId: v.id,
                          to: targetTo,
                          state: linkState,
                          restorePost: restorePost
                            ? { cardId: restorePost.cardId, backgroundPath: restorePost.backgroundPath }
                            : null,
                          pushFromMobileHome: !!account,
                          dismissOverlays: dismissOverlaysHere,
                          afterOverlayClose: afterClosing,
                        });
                        return;
                      }
                      onPick?.();
                    };
                    return (
                      <div key={v.id} className={`nav-chat__row nav-chat__row--archived${active ? ' is-active' : ''}`}>
                        <Link
                          to={to}
                          state={linkState}
                          replace={replaceSpaceSwitch}
                          className={`nav-item nav-chat${active ? ' active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                          onClick={handleSpaceClick}
                          {...hold(v)}
                        >
                          <i className="nav-item__icon">
                            <SpaceAvatar vault={v} fallbackIcon={icon} size={28} online={shared && !isLocked && onlineSpaces.has(v.id)} locked={isLocked} />
                          </i>
                          <span className="nav-chat__body">
                            <span className="nav-chat__top">
                              <span className="nav-chat__name">{display.name}</span>
                              {act?.timeLabel && <span className="nav-chat__time">{act.timeLabel}</span>}
                            </span>
                            <span className="nav-chat__bottom">
                              <SidebarPreview vault={v} activity={act} locked={isLocked} skipLangs={skipLangs} />
                            </span>
                          </span>
                        </Link>
                      </div>
                    );
                  })}
              </div>
            )}
            </div>
            {(() => {
              if (!spaceMenu) return null;
              const liveVault = vaults.find((v) => v.id === spaceMenu.vault.id);
              if (!liveVault || (liveVault.hidden && locked.has(liveVault.id))) return null;
              return (
                <SpaceRowMenu
                  vault={liveVault}
                  activeVaultId={filter.vaultId}
                  pushFromMobileHome={!!account}
                  locked={locked.has(liveVault.id)}
                  at={spaceMenu.at}
                  unread={(unread.get(liveVault.id) ?? 0) > 0}
                  onPin={(on) => void repo.updateVaultLocal(liveVault.id, { pinned_at: on ? Date.now() : null }).then(() => void engine.sync())}
                  onArchive={(on) => void repo.updateVaultLocal(liveVault.id, { archived_at: on ? Date.now() : null }).then(() => void engine.sync())}
                  onRead={() => {
                    const { index, sharedInto } = latest();
                    markVaultSeen(accountId, liveVault.id, Date.now(), newestIn(index, sharedInto, liveVault.id).feedAt);
                  }}
                  onUnread={!liveVault.withheld ? () => markVaultUnread(accountId, liveVault.id) : undefined}
                  onLock={
                    liveVault.lock === 'pin' && !locked.has(liveVault.id)
                      ? () => {
                          locks.lock(liveVault.id);
                          endAiSessionOnLock(liveVault);
                        }
                      : undefined
                  }
                  onClose={() => setSpaceMenu(null)}
                />
              );
            })()}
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
                {badge > 0 && <span className="sidebar-tab__badge" role="img" aria-label={`${badge} unread`}>{badge > 99 ? '99+' : badge}</span>}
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
  // Its ID is still the one this device keeps from when it was Views (until 2026-12-05).
  { id: 'views', label: 'More', icon: 'more' },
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
 * The tab to show: the one picked, or Spaces when there's more than one space and More when not. Account is the phone's
 * list of spaces' only: a computer's sidebar has the account at its foot, so there it shows Spaces.
 */
export function shownTab(picked: SidebarTab | null, spaces: number, withAccount: boolean): SidebarTab {
  if (picked && (picked !== 'account' || withAccount)) return picked;
  return spaces > 1 || picked === 'account' ? 'vaults' : 'views';
}

/**
 * A row's menu from a right-click, the keyboard's menu key, or holding it on a touch screen, as a phone's lists do:
 * the hold opens it where the finger is and the press that follows doesn't open the row. Spread on the row's link.
 */
function useHoldForMenu<T>(open: (what: T, at: Point) => void) {
  const timer = useRef<number | undefined>(undefined);
  const from = useRef<Point | null>(null);
  const held = useRef(false);
  const stop = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => stop, []);
  return (what: T) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      held.current = false;
      stop();
      if (e.pointerType === 'mouse') return;
      const at = { x: e.clientX, y: e.clientY };
      from.current = at;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        held.current = true;
        navigator.vibrate?.(10);
        open(what, at);
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      if (from.current && Math.hypot(e.clientX - from.current.x, e.clientY - from.current.y) > 10) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      e.preventDefault();
      // A hold opened it already; a touch screen's own long-press menu is kept away.
      if (held.current || timer.current !== undefined) return;
      // From the keyboard there's no pointer: under the row.
      const box = e.currentTarget.getBoundingClientRect();
      open(what, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: box.left + 12, y: box.bottom });
    },
  });
}

/** What a space's row offers in its menu: pinning it to the top, marking it read or unread, its settings. */
function SpaceRowMenu({
  vault,
  activeVaultId,
  pushFromMobileHome = false,
  locked,
  at,
  unread,
  onPin,
  onArchive,
  onRead,
  onUnread,
  onLock,
  onClose,
}: {
  vault: Vault;
  activeVaultId?: string;
  pushFromMobileHome?: boolean;
  locked: boolean;
  at: Point;
  unread: boolean;
  onPin: (on: boolean) => void;
  onArchive: (on: boolean) => void;
  onRead: () => void;
  onUnread?: () => void;
  onLock?: () => void;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const pinned = !!vault.pinned_at;
  const archived = !!vault.archived_at;
  const display = resolveLockedDisplay(vault, locked);
  const run = (act: () => void) => () => {
    onClose();
    act();
  };
  // Over the page, not inside the sidebar, whose styles it would take on; events stop there before they reach the row.
  return createPortal(
    <Shield>
    <ContextMenu at={at} label={display.name || 'Space'} onClose={onClose}>
      <div className="style-menu__group">
        <Item icon="pin" onClick={run(() => onPin(!pinned))}>
          {pinned ? 'Unpin' : 'Pin to top'}
        </Item>
        <Item icon="archive" onClick={run(() => onArchive(!archived))}>
          {archived ? 'Unarchive space' : 'Archive space'}
        </Item>
        {unread ? (
          <Item icon="check" onClick={run(onRead)}>
            Mark as read
          </Item>
        ) : (
          onUnread && (
            <Item icon="comment" onClick={run(onUnread)}>
              Mark as unread
            </Item>
          )
        )}
        {onLock && (
          <Item icon="lock" onClick={run(onLock)}>
            Lock now
          </Item>
        )}
      </div>
      {!locked && (
        <div className="style-menu__group">
          <Item
            icon="settings"
            onClick={run(() => {
              const settingsTo = `/vault/${encodeURIComponent(vault.id)}`;
              if (vault.id !== activeVaultId) {
                switchToSpace(navigate, {
                  targetSpaceId: vault.id,
                  to: settingsTo,
                  pushFromMobileHome,
                  dismissOverlays: dismissOverlaysHere,
                  afterOverlayClose: afterClosing,
                });
              } else {
                afterClosing(() => void navigate(settingsTo));
              }
            })}
          >
            Space settings
          </Item>
        </div>
      )}
    </ContextMenu>
    </Shield>,
    document.body,
  );
}
