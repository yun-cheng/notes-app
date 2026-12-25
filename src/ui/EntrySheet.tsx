import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { canWriteIn, type Permissions } from '../domain/access';
import { cardPages, displayTitle, formatLocation, plainText, storedPages, withoutPage, withPage } from '../domain/content';
import { detectPureMediaKind } from '../domain/mediaEntry';
import { formatClock, toDateKey } from '../domain/dates';
import { EMPTY_DOC, type NoteCard, type TodoCard, type Vault } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { usePermissions, useViewOnly } from './viewOnly';
import { Comments } from './Comments';
import { usePlaceName } from './placeNames';
import { PlacePicker } from './PlacePicker';
import { ReactionsRow } from './Reactions';
import { Backlinks, Empty, TagChips, TagPicker, TitleField, useDeleteCard, VaultField } from './components';
import { NotHere } from './NotHere';
import { Editor } from './editor/Editor';
import { Icon, type IconName } from './Icon';
import { LockedVault } from './LockedVault';
import { cardPath, entryLink, journalPath, mapFocusPath, sheetState, type SheetState } from './paths';
import { ShareDialog } from './ShareDialog';
import { isFeedSpace, isVaultAdmin } from '../domain/chatSettings';
import { formatDcardCountLabel, formatDcardImpressionsDisplay, formatDcardLikeLabel, parseDcardPostUrl } from '../domain/dcardParser';
import { canRemindEveryone, formatReminderTime } from '../domain/entryReminders';
import { deleteEntryReminder, rescheduleEntryReminder, setEntryReminder, useCardReminders } from '../state/entryReminders';
import { forwardDestinations, forwardSpaceIcon, useForwardEntries } from './forwardEntry';
import { ReminderDialog } from './ReminderPicker';
import { canScheduleExistingCard, useScheduleExistingEntry } from './useScheduleExisting';
import { StyleMenu } from './EntryStyle';
import { useFeedReaderMenu } from './EntryMenu';
import { useEntryActions, writeClipboard } from './entryActions';
import { useEntryViewOnly } from './BubbleTools';
import { DueMenu, useTickTodo } from './TodoDue';
import { useUndo } from './useUndo';
import { isStack, stackEntries, stacksOf } from '../domain/stacks';
import { AddToStack, FeedSourceHead } from './bubbles';
import { extractShortMediaLinksFromDocs } from '../domain/shortMediaLink';
import { ShortMediaLinkCard } from './ShortMediaLinkCard';
import { ShortMediaGroupProvider } from './shortMediaStore';
import { DcardQuotedPostCard } from './DcardQuotedPostCard';
import { normalizeFeedTopic } from './feedQuickFilter';
import { FeedAvatar } from './FeedAvatar';
import { canProxyFeedImageForVault } from './useFeedImageSrc';
import { getRequestAccount } from '../sync/http';
import { collectInlineDcardQuotedPostIds, FeedReaderBody } from './FeedReaderBody';
import { FeedPostAiSummary } from './FeedPostAiSummary';
import { isPttArticleCard, PttComments, PttSeriesNav } from './PttComments';
import { DcardComments, isDcardArticleCard } from './DcardComments';
import { useTakeOut } from './useStacking';
import { useSaveAsTemplate, useStartFromTemplate } from './useTemplates';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { composing } from './composing';
import { usePopover } from './usePopover';
import { afterClosing, dismissOverlaysHere, useBackToClose } from './backStack';
import { currentHistoryIdx, getActiveSpaceHistory, hasPendingSpaceSwitch } from './spaceHistory';
import { useFeature } from '../state/features';
import { getCurrentLocation } from './location';
import { refetchFeedCard } from '../sync/http';
import { useToast } from './Toast';
import {
  effectiveFeedCommentCount,
  formatFeedHeader,
  formatRelativeFeedTime,
  isGenericAnonymousAuthor,
  parseFeedTitle,
} from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import {
  clearDcardPostAutoSynced,
  isDcardExtensionLinkedToVault,
  markDcardPostAutoSynced,
  pingDcardExtension,
  recheckDcardVerificationOnFocus,
  shouldAutoSyncDcardPost,
  syncDcardPostCommentsViaExtension,
  syncDcardPostViaExtension,
  useDcardVerification,
} from './dcardExtensionBridge';
import { markFeedCardRead } from './feedReadState';
import {
  captureFeedListScroll,
  clearRememberedFeedPost,
  getRememberedFeedPost,
  isVaultJournalPath,
  markFeedScrollRestorePending,
  rememberFeedPost,
  rememberFeedScroll,
  requestFeedScrollRestore,
  updateRememberedFeedPostScroll,
} from './feedSpaceSession';
import { useFeedDwellTracker } from './useFeedSignals';
import {
  canInteractWithFeedCard,
  ensureFeedInteractionsHydrated,
  setFeedCardSaved,
  setFeedCardVote,
  useFeedInteractions,
} from './feedInteractions';

/** A note or todo, in a sheet over the page it was opened from. */
export function EntrySheet() {
  const { id } = useParams();
  const { index, vaults } = useCards();
  const { accountId } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const state = location.state as SheetState | null;
  const card = id ? index.byId.get(id) : undefined;
  const lockedIn = id ? index.lockedCards.get(id) : undefined;
  const lockedVault = lockedIn ? vaults.find((v) => v.id === lockedIn) : undefined;

  const entry = card && !card.deleted && (card.type === 'note' || card.type === 'todo') ? card : undefined;
  const isFeedPage = !!entry?.feed;
  const isFeedPageRef = useRef(isFeedPage);
  isFeedPageRef.current = isFeedPage;
  const bgPath = state?.background
    ? `${state.background.pathname}${state.background.search}${state.background.hash}`
    : entry?.feed
      ? journalPath({ vaultId: entry.vaultId })
      : '/journal';

  const closingRef = useRef(false);
  const deferScrollRestoreOnUnmountRef = useRef(false);
  const cancelCloseRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    closingRef.current = false;
    deferScrollRestoreOnUnmountRef.current = false;
    return () => {
      cancelCloseRef.current?.();
      cancelCloseRef.current = null;
    };
  }, [id]);
  const close = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const isSpaceFeedView = !!entry?.feed && isVaultJournalPath(bgPath, entry.vaultId);
    if (isSpaceFeedView && entry) {
      const remembered = getRememberedFeedPost(accountId, entry.vaultId);
      if (remembered && (remembered.feedScrollY > 0 || remembered.anchorCardId)) {
        rememberFeedScroll(accountId, bgPath, {
          scrollY: remembered.feedScrollY,
          anchorCardId: remembered.anchorCardId,
          anchorTop: remembered.anchorTop,
        });
      }
      clearRememberedFeedPost(accountId, entry.vaultId);
    }
    // Dismiss any still-open popover or dialog on this route (e.g. keyboard Done/Discard or hidden-vault auto-lock)
    // so its overlay entry unwinds before popping the sheet route itself.
    dismissOverlaysHere();
    cancelCloseRef.current = afterClosing(() => {
      cancelCloseRef.current = null;
      const historyIdx = currentHistoryIdx();
      const spaceRootIdx = getActiveSpaceHistory().rootIdx;
      const willUseHistoryBack =
        (!!state?.restoredFromSpaceSwitch && !!state?.background && historyIdx > spaceRootIdx) ||
        (!!state?.background && historyIdx > spaceRootIdx);
      if (isSpaceFeedView && willUseHistoryBack) {
        // Guard saved scroll BEFORE `navigate(-1)` triggers native browser `popstate` scroll-to-0.
        markFeedScrollRestorePending(accountId, bgPath);
        deferScrollRestoreOnUnmountRef.current = true;
      }
      if (state?.restoredFromSpaceSwitch && state?.background) {
        if (historyIdx > spaceRootIdx) {
          void navigate(-1);
        } else {
          void navigate(bgPath, { replace: true });
        }
      } else if (state?.background && historyIdx > spaceRootIdx) {
        void navigate(-1);
      } else if (state?.background) {
        void navigate(bgPath, { replace: true });
      } else if (entry?.feed) {
        void navigate(bgPath, { replace: true });
      } else {
        void navigate('/journal', { replace: true });
      }
      if (isSpaceFeedView && !willUseHistoryBack) {
        requestFeedScrollRestore(accountId, bgPath);
      }
    });
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(close);
  useDialogFocus(dialogRef, !isFeedPage, { initialFocus: 'container' });

  useEffect(() => {
    if (!isFeedPage) return;
    const el = dialogRef.current;
    if (!el) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Mark occluded background `<main>` inert so Shift+Tab / screen readers stay in the post page and desktop sidebar.
    const main = document.querySelector<HTMLElement>('main.main');
    const hideMain = !!main && !main.contains(el);
    const prevInert = main?.inert ?? false;
    const prevAriaHidden = main?.getAttribute('aria-hidden') ?? null;
    if (hideMain && main) {
      main.inert = true;
      main.setAttribute('aria-hidden', 'true');
    }
    if (!el.contains(document.activeElement)) {
      el.focus({ preventScroll: true });
    }
    return () => {
      if (hideMain && main) {
        main.inert = prevInert;
        if (prevAriaHidden === null) main.removeAttribute('aria-hidden');
        else main.setAttribute('aria-hidden', prevAriaHidden);
      }
      if (previous?.isConnected && !document.querySelector('.dialog-backdrop')) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [isFeedPage]);

  useLayoutEffect(() => {
    if (!isFeedPage || !entry) return;
    const el = dialogRef.current;
    if (!el) return;
    if (state?.restoredFromSpaceSwitch) {
      const saved = getRememberedFeedPost(accountId, entry.vaultId);
      if (saved && saved.cardId === entry.id && saved.postScrollTop > 0) {
        el.scrollTop = saved.postScrollTop;
      } else if (!state?.feedComments) {
        el.scrollTo({ top: 0 });
      }
    } else {
      if (isVaultJournalPath(bgPath, entry.vaultId)) {
        const captured = captureFeedListScroll();
        const prev = getRememberedFeedPost(accountId, entry.vaultId);
        const keepPrevFeedScroll =
          captured.scrollY === 0 &&
          prev &&
          prev.backgroundPath === bgPath &&
          prev.feedScrollY > 0;
        const feedScroll = keepPrevFeedScroll
          ? { scrollY: prev.feedScrollY, anchorCardId: prev.anchorCardId, anchorTop: prev.anchorTop }
          : captured;
        rememberFeedPost(accountId, entry.vaultId, {
          cardId: entry.id,
          backgroundPath: bgPath,
          feedScrollY: feedScroll.scrollY,
          postScrollTop: 0,
          anchorCardId: feedScroll.anchorCardId,
          anchorTop: feedScroll.anchorTop,
        });
        rememberFeedScroll(accountId, bgPath, feedScroll);
      }
      if (!state?.feedComments) el.scrollTo({ top: 0 });
    }
    // Switching posts inside the full-page view (e.g. PttSeriesNav) unmounts the old button; move focus cleanly to the new post.
    if (!el.contains(document.activeElement)) {
      el.focus({ preventScroll: true });
    }
  }, [id, isFeedPage, entry?.id, entry?.vaultId, accountId, bgPath, state?.feedComments, state?.restoredFromSpaceSwitch]);

  useEffect(() => {
    if (!isFeedPage || !entry) return;
    const vaultId = entry.vaultId;
    if (!isVaultJournalPath(bgPath, vaultId)) return;
    // If the user leaves this post via browser Back straight to its Space feed list (`bgPath`),
    // clear the remembered post and restore the feed's scroll position (matching the in-app Back button).
    // Running this on unmount avoids DOM `popstate` listener ordering races where `<BrowserRouter useTransitions={false}>`
    // synchronously unmounts `EntrySheet` before a bubble-phase `popstate` listener can fire.
    // Switching to another Space or non-feed route lands on a different URL (`landed !== bgPath`), so the
    // remembered post stays preserved; StrictMode dev cleanup also sees `/journal/:id !== bgPath`.
    return () => {
      if (deferScrollRestoreOnUnmountRef.current) {
        deferScrollRestoreOnUnmountRef.current = false;
        const fire = () => requestFeedScrollRestore(accountId, bgPath);
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(fire);
        } else {
          fire();
        }
        return;
      }
      if (closingRef.current || hasPendingSpaceSwitch()) return;
      const landed = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (landed !== bgPath) return;
      const remembered = getRememberedFeedPost(accountId, vaultId);
      if (remembered && (remembered.feedScrollY > 0 || remembered.anchorCardId)) {
        rememberFeedScroll(accountId, bgPath, {
          scrollY: remembered.feedScrollY,
          anchorCardId: remembered.anchorCardId,
          anchorTop: remembered.anchorTop,
        });
      }
      clearRememberedFeedPost(accountId, vaultId);
      markFeedScrollRestorePending(accountId, bgPath);
      const fire = () => requestFeedScrollRestore(accountId, bgPath);
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(fire);
      } else {
        fire();
      }
    };
  }, [isFeedPage, entry?.id, entry?.vaultId, accountId, bgPath]);

  useEffect(() => {
    if (!isFeedPage || !entry) return;
    const el = dialogRef.current;
    if (!el) return;
    const onScroll = () => {
      updateRememberedFeedPostScroll(accountId, entry.vaultId, entry.id, el.scrollTop);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [isFeedPage, entry?.id, entry?.vaultId, accountId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const blockingDialogs = isFeedPageRef.current ? 1 : 2;
      if (e.key !== 'Escape' || composing(e) || document.querySelectorAll('.dialog-backdrop').length >= blockingDialogs) return;
      // ProseMirror marks every Escape typed in the text as handled, though it does nothing with it; the editor's own
      // menus stop theirs before it gets here. So from the text, Escape closes the sheet too.
      const inText = e.target instanceof Element && !!e.target.closest('.ProseMirror');
      if (!e.defaultPrevented || inText) closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (lockedVault?.hidden) closeRef.current();
  }, [lockedVault?.hidden]);

  let body;
  if (lockedVault?.hidden) return null;
  if (lockedVault) body = <LockedVault vault={lockedVault} compact />;
  else if (!card) body = <NotHere thing="entry" />;
  else if (card.deleted) body = <Empty>This is in the Trash.</Empty>;
  else if (!entry) body = <Empty>That isn't a note or a todo.</Empty>;
  else if (entry.viewOnce) body = <Empty>View-once entries can only be opened once in the chat stream.</Empty>;
  else body = (
    <EntryDetail
      key={entry.id}
      card={entry}
      fresh={!!state?.fresh}
      edit={!!state?.edit}
      comments={!!state?.comments}
      feedComments={!!state?.feedComments}
      onClose={close}
    />
  );

  if (isFeedPage) {
    const feedTitle = entry.title ? parseFeedTitle(entry.feed, entry.title).displayTitle : 'Feed post';
    return (
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="feed-post-page"
        role="region"
        aria-label={feedTitle}
      >
        {body}
      </div>
    );
  }

  return (
    <div className="dialog-backdrop" {...backdrop}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dialog note-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={entry?.type === 'todo' ? 'Todo' : 'Note'}
      >
        {body}
        {!entry && (
          <div className="note-sheet__bar">
            <div className="note-sheet__bar-row">
              <span className="note-sheet__spacer" />
              <button type="button" className="btn" onClick={close}>
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function EntryDetail({
  card,
  fresh,
  edit,
  comments,
  feedComments,
  onClose,
}: {
  card: NoteCard | TodoCard;
  fresh: boolean;
  edit: boolean;
  comments: boolean;
  feedComments: boolean;
  onClose: () => void;
}) {
  const { repo, vaults, keyring, accountId, locked } = useCards();
  const { engine } = useServices();
  const isSealedNow = () => keyring.isEncrypted(card.vaultId) && !keyring.key(card.vaultId);
  const location = useLocation();
  const openDcardTopicInFeed = (rawTopic: string) => {
    const clean = normalizeFeedTopic(rawTopic);
    if (!clean) return;
    dismissOverlaysHere();
    const bg = (location.state as SheetState | null)?.background;
    const bgParams = bg?.pathname === '/journal' ? new URLSearchParams(bg.search) : null;
    const params = new URLSearchParams();
    if (bgParams?.get('feeds') === '1' && !bgParams.get('vault')) {
      params.set('feeds', '1');
    } else {
      params.set('vault', card.vaultId);
    }
    const bgMode = bgParams?.get('mode');
    if (bgMode && bgMode !== 'briefing') {
      params.set('mode', bgMode);
    }
    params.set('topic', clean);
    void navigate(`/journal?${params.toString()}`, { state: { clearFeedScope: true } });
  };
  const scheduleExisting = useScheduleExistingEntry();
  const navigate = useNavigate();
  const may = usePermissions();
  const tick = useTickTodo();
  const can = may(card);
  // Where it was written, named on the device when it has no name of its own.
  const placeName = usePlaceName(card.location && !card.location.label?.trim() ? card.location : null);
  const [placing, setPlacing] = useState(false);
  const [tools, setTools] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [titled, setTitled] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [reminding, setReminding] = useState(false);
  const [savingToSpace, setSavingToSpace] = useState(false);
  const viewOnly = useViewOnly();
  const homeVault = vaults.find((v) => v.id === card.vaultId);
  const isFeedReader = !!card.feed;
  const feedBodyRef = useRef<HTMLDivElement>(null);
  const feedMenu = useFeedReaderMenu(card, feedBodyRef, isFeedReader);
  const canEditHere = can.edit && !isFeedReader;
  const forwardTo = useForwardEntries();
  const saveDestinations = isFeedReader ? forwardDestinations(vaults, locked) : [];
  const cardReminders = useCardReminders(card.id);
  const activeReminder = cardReminders.find((r) => r.userId === accountId && r.scope === 'me') ?? cardReminders[0] ?? null;
  const canEditActiveReminder =
    !!activeReminder &&
    (activeReminder.userId === accountId || (activeReminder.scope === 'everyone' && !!homeVault && homeVault.role !== 'viewer'));
  const editableReminder = canEditActiveReminder ? activeReminder : null;
  const safeFeedUrl = card.feed?.url ? safeHttpHref(card.feed.url) ?? undefined : undefined;
  const toast = useToast();
  const canInteractFeed = canInteractWithFeedCard(card, homeVault, viewOnly);
  const { votes: feedVotes, saved: feedSavedMap } = useFeedInteractions(accountId);
  const isFeedLiked = (feedVotes.get(card.id) ?? 0) === 1;
  const isFeedSaved = feedSavedMap.has(card.id);
  const interactMountedRef = useRef(true);
  useEffect(() => {
    interactMountedRef.current = true;
    return () => {
      interactMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (canInteractFeed) ensureFeedInteractionsHydrated(accountId, card.vaultId);
  }, [canInteractFeed, accountId, card.vaultId]);
  const isSameActiveAccount = () => {
    if (!interactMountedRef.current) return false;
    const active = getRequestAccount();
    return !active || active === accountId;
  };
  const handleToggleFeedLike = async () => {
    if (!canInteractFeed) return;
    const nextVote: 0 | 1 = isFeedLiked ? 0 : 1;
    try {
      await setFeedCardVote(accountId, card.id, nextVote);
      if (isSameActiveAccount()) toast(nextVote === 1 ? 'Liked · boosts similar topics & author' : 'Removed like');
    } catch (err) {
      if (!isSameActiveAccount() || (err instanceof Error && err.message === 'Account changed')) return;
      toast(err instanceof Error ? err.message : 'Could not update like.');
    }
  };
  const handleToggleFeedSave = async () => {
    if (!canInteractFeed) return;
    const nextSaved = !isFeedSaved;
    try {
      await setFeedCardSaved(accountId, card.id, nextSaved);
      if (isSameActiveAccount()) toast(nextSaved ? 'Saved post' : 'Removed from saved');
    } catch (err) {
      if (!isSameActiveAccount() || (err instanceof Error && err.message === 'Account changed')) return;
      toast(err instanceof Error ? err.message : 'Could not update saved post.');
    }
  };
  useFeedDwellTracker(
    card.id,
    !viewOnly &&
      !!card.feed &&
      !!homeVault &&
      !homeVault.encryption &&
      homeVault.lock !== 'pin' &&
      !homeVault.pin &&
      !homeVault.hidden &&
      !homeVault.members_need_pin &&
      !homeVault.withheld &&
      vaultAllowsCloudTranslate(homeVault) &&
      !card.deleted &&
      !card.archived &&
      !card.template &&
      card.seq > 0,
  );
  useEffect(() => {
    if (card.feed) markFeedCardRead(card.id);
  }, [card.id, card.feed]);

  // Ephemeral toggle for PTT posts so users can inspect raw 80-col BBS line breaks (e.g. ASCII art/poems) if needed.
  const [preserveLineBreaks, setPreserveLineBreaks] = useState(false);
  const [postSummaryTrigger, setPostSummaryTrigger] = useState<{ cardId: string; seq: number } | null>(null);
  const [postSummaryStatus, setPostSummaryStatus] = useState({ hasSummary: false, summarizing: false });
  useEffect(() => {
    setPreserveLineBreaks(false);
  }, [card.id]);

  // On-demand click-to-sync for Dcard posts via the installed Chrome extension (Phase 1: main post, Phase 2: comments).
  const [dcardExtReady, setDcardExtReady] = useState(false);
  const [dcardSyncing, setDcardSyncing] = useState(false);
  const [dcardCommentsSyncing, setDcardCommentsSyncing] = useState(false);
  const [dcardCheckingSync, setDcardCheckingSync] = useState(false);
  const [dcardSyncNotice, setDcardSyncNotice] = useState<string | null>(null);
  const [dcardSyncNeedsVerify, setDcardSyncNeedsVerify] = useState(false);
  const dcardMountedRef = useRef(true);
  const dcardCardIdRef = useRef(card.id);
  const dcardSyncSeqRef = useRef(0);
  const dcardSyncingRef = useRef(false);
  const dcardCommentsSyncingRef = useRef(false);
  dcardCardIdRef.current = card.id;
  useEffect(() => {
    dcardMountedRef.current = true;
    return () => {
      dcardMountedRef.current = false;
    };
  }, []);

  const canSyncDcardPost =
    isDcardArticleCard(card) &&
    !viewOnly &&
    !!homeVault &&
    isFeedSpace(homeVault) &&
    !homeVault.encryption &&
    isVaultAdmin(homeVault.role) &&
    !card.deleted &&
    card.seq > 0 &&
    !!card.feed?.url;
  const spaceDcardVerify = useDcardVerification(canSyncDcardPost ? card.vaultId : undefined);
  const showPostDcardVerify =
    canSyncDcardPost && (dcardSyncNeedsVerify || (!!spaceDcardVerify && !spaceDcardVerify.dismissed));
  const postDcardVerifyUrl =
    parseDcardPostUrl(card.feed?.url)?.canonicalUrl ?? spaceDcardVerify?.url ?? 'https://www.dcard.tw/f';

  const [postRefetching, setPostRefetching] = useState(false);
  const [pttRefreshSeq, setPttRefreshSeq] = useState(0);
  const [optimisticSyncedAt, setOptimisticSyncedAt] = useState<{ cardId: string; at: number } | null>(null);
  const postRefetchingRef = useRef(false);
  useEffect(() => {
    setPostRefetching(false);
    postRefetchingRef.current = false;
    setPttRefreshSeq(0);
    setOptimisticSyncedAt(null);
  }, [card.id]);

  const canRefetchFeedPost =
    !!card.feed &&
    !viewOnly &&
    !!homeVault &&
    !homeVault.encryption &&
    !homeVault.withheld &&
    !locked.has(homeVault.id) &&
    !card.deleted &&
    !card.archived &&
    !card.template &&
    card.seq > 0 &&
    (isDcardArticleCard(card)
      ? canSyncDcardPost && (dcardExtReady || !!spaceDcardVerify)
      : isPttArticleCard(card)
        ? homeVault.role !== 'viewer'
        : isVaultAdmin(homeVault.role));

  const runGenericFeedRefetch = async (targetCard: NoteCard | TodoCard) => {
    if (postRefetchingRef.current || !targetCard.feed) return;
    if (isDcardArticleCard(targetCard)) {
      await runDcardPostSync(targetCard, true);
      return;
    }
    postRefetchingRef.current = true;
    const targetId = targetCard.id;
    const seq = ++dcardSyncSeqRef.current;
    setPostRefetching(true);
    try {
      const res = await refetchFeedCard(targetCard.vaultId, targetCard.id);
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      setOptimisticSyncedAt({ cardId: targetId, at: res.syncedAt });
      await engine.sync().catch(() => undefined);
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      if (isPttArticleCard(targetCard)) {
        setPttRefreshSeq((n) => n + 1);
        const count = res.commentCount ?? 0;
        toast(count > 0 ? `Refetched post · ${count} ${count === 1 ? 'comment' : 'comments'}` : 'Refetched latest PTT post');
      } else {
        toast('Refetched latest post');
      }
    } catch (err) {
      if (dcardMountedRef.current && dcardCardIdRef.current === targetId && seq === dcardSyncSeqRef.current) {
        toast(err instanceof Error ? err.message : 'Could not refetch this post.');
      }
    } finally {
      if (seq === dcardSyncSeqRef.current) {
        postRefetchingRef.current = false;
        if (dcardMountedRef.current && dcardCardIdRef.current === targetId) {
          setPostRefetching(false);
        }
      }
    }
  };

  const runDcardCommentsSync = async (targetCard: NoteCard | TodoCard, manual: boolean, seq: number) => {
    if (!targetCard.feed?.url || dcardCommentsSyncingRef.current) return;
    dcardCommentsSyncingRef.current = true;
    const targetId = targetCard.id;
    const cooldownKey = `${targetCard.vaultId}:${targetId}`;
    setDcardCommentsSyncing(true);
    try {
      const cRes = await syncDcardPostCommentsViaExtension({
        vaultId: targetCard.vaultId,
        url: targetCard.feed.url,
        forum: targetCard.feed.dcardForum,
        title: targetCard.title,
        manual,
      });
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      if (!cRes.ok) {
        if (cRes.deferredDirectApi) {
          markDcardPostAutoSynced(cooldownKey);
          setDcardSyncNotice(
            'Skipped automatic direct comment fetch to avoid Cloudflare verification. Click Refresh above to load comments.',
          );
          return;
        }
        clearDcardPostAutoSynced(cooldownKey);
        if (cRes.rateLimited) {
          setDcardSyncNeedsVerify(true);
          setDcardSyncNotice(
            cRes.error ||
              'Dcard rate-limited comment sync (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
          );
        } else if (cRes.needsVerification) {
          setDcardSyncNeedsVerify(true);
          setDcardSyncNotice('Dcard needs browser verification before syncing comments.');
        } else if (manual) {
          setDcardSyncNotice(cRes.error || 'Could not sync comments from Dcard.');
        }
        return;
      }
      markDcardPostAutoSynced(cooldownKey);
      setOptimisticSyncedAt({ cardId: targetId, at: Date.now() });
      await engine.sync().catch(() => undefined);
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      if (manual) {
        const count = cRes.commentCount ?? 0;
        toast(count > 0 ? `Synced post · ${count} ${count === 1 ? 'comment' : 'comments'}` : 'Synced latest post from Dcard');
      }
    } finally {
      if (seq === dcardSyncSeqRef.current) {
        dcardCommentsSyncingRef.current = false;
        if (dcardMountedRef.current && dcardCardIdRef.current === targetId) {
          setDcardCommentsSyncing(false);
        }
      }
    }
  };

  const [dcardRefreshSeq, setDcardRefreshSeq] = useState(0);
  const runDcardPostSync = async (targetCard: NoteCard | TodoCard, manual: boolean, opts?: { commentsOnly?: boolean }) => {
    if (manual) setDcardRefreshSeq((n) => n + 1);
    if (!targetCard.feed?.url || dcardSyncingRef.current || dcardCommentsSyncingRef.current) return;
    const targetId = targetCard.id;
    const cooldownKey = `${targetCard.vaultId}:${targetId}`;
    const seq = ++dcardSyncSeqRef.current;
    setDcardSyncNotice(null);
    setDcardSyncNeedsVerify(false);

    // If the main post body is already complete and only comments are missing, jump straight to Phase 2.
    if (opts?.commentsOnly && !manual) {
      await runDcardCommentsSync(targetCard, false, seq);
      return;
    }

    // Phase 1: Fetch main post FIRST (without waiting for comments) so the article renders immediately.
    dcardSyncingRef.current = true;
    setDcardSyncing(true);
    let shouldFetchComments = false;
    let phase1CommentCount = 0;
    try {
      const res = await syncDcardPostViaExtension({
        vaultId: targetCard.vaultId,
        url: targetCard.feed.url,
        forum: targetCard.feed.dcardForum,
        manual,
        includeComments: false,
      });
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      if (!res.ok) {
        clearDcardPostAutoSynced(cooldownKey);
        if (res.rateLimited) {
          setDcardSyncNeedsVerify(true);
          setDcardSyncNotice(
            res.error ||
              'Dcard rate-limited requests (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
          );
        } else if (res.needsVerification) {
          setDcardSyncNeedsVerify(true);
          setDcardSyncNotice('Dcard needs browser verification before syncing this post.');
        } else if (manual) {
          const msg = res.error || 'Could not sync this Dcard post.';
          setDcardSyncNotice(msg);
          toast(msg);
        }
        return;
      }
      phase1CommentCount = res.commentCount ?? 0;
      shouldFetchComments = res.commentsIncluded === false && res.expectedComments !== 0;
      if (!shouldFetchComments) {
        markDcardPostAutoSynced(cooldownKey);
      }
      setOptimisticSyncedAt({ cardId: targetId, at: Date.now() });
      await engine.sync().catch(() => undefined);
      if (!dcardMountedRef.current || dcardCardIdRef.current !== targetId || seq !== dcardSyncSeqRef.current) return;
      if (manual && !shouldFetchComments) {
        toast(
          phase1CommentCount > 0
            ? `Synced post · ${phase1CommentCount} ${phase1CommentCount === 1 ? 'comment' : 'comments'}`
            : 'Synced latest post from Dcard',
        );
      }
    } finally {
      if (seq === dcardSyncSeqRef.current) {
        dcardSyncingRef.current = false;
        if (dcardMountedRef.current && dcardCardIdRef.current === targetId) {
          setDcardSyncing(false);
        }
      }
    }

    // Phase 2: Main post is now live and readable; fetch comments next without blocking post rendering.
    if (shouldFetchComments && dcardMountedRef.current && dcardCardIdRef.current === targetId && seq === dcardSyncSeqRef.current) {
      await runDcardCommentsSync(targetCard, manual, seq);
    }
  };

  useEffect(() => {
    dcardSyncSeqRef.current++;
    dcardSyncingRef.current = false;
    dcardCommentsSyncingRef.current = false;
    setDcardSyncing(false);
    setDcardCommentsSyncing(false);
    setDcardSyncNotice(null);
    setDcardSyncNeedsVerify(false);
    setDcardExtReady(false);
    if (!canSyncDcardPost) {
      setDcardCheckingSync(false);
      return;
    }
    const hasSyncedDetail =
      typeof card.feed?.dcardDetailSyncedAt === 'number' && card.feed.dcardDetailSyncedAt > 0;
    const bodyLen = plainText(card.content).trim().length;
    const needsBodySync =
      !hasSyncedDetail &&
      (bodyLen <= 420 || isGenericAnonymousAuthor(card.feed?.author) || card.feed?.dcardCollectionCount === undefined);
    const needsCommentsOnly =
      !hasSyncedDetail &&
      !needsBodySync &&
      (card.feed?.dcardComments?.length ?? 0) === 0 &&
      card.feed?.dcardCommentCount !== 0;
    const needsSync = needsBodySync || needsCommentsOnly;
    // Hold post auto-summarize ONLY while upgrading a truncated post body (never wait on comments).
    setDcardCheckingSync(needsBodySync);
    let cancelled = false;
    const targetCard = card;
    void pingDcardExtension().then((status) => {
      if (cancelled || !dcardMountedRef.current || dcardCardIdRef.current !== targetCard.id) return;
      const ready = isDcardExtensionLinkedToVault(status, targetCard.vaultId);
      setDcardExtReady(ready);
      if (!ready) {
        setDcardCheckingSync(false);
        return;
      }
      if (status?.rateLimitedUntil && status.rateLimitedUntil > Date.now()) {
        setDcardSyncNeedsVerify(true);
        setDcardSyncNotice(
          'Dcard rate-limited requests (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
        );
        setDcardCheckingSync(false);
        return;
      }
      if (status?.needsVerification) {
        setDcardSyncNeedsVerify(true);
        setDcardSyncNotice('Dcard needs browser verification before syncing posts and comments.');
        setDcardCheckingSync(false);
        return;
      }
      const cooldownKey = `${targetCard.vaultId}:${targetCard.id}`;
      if (needsSync && shouldAutoSyncDcardPost(cooldownKey)) {
        // `runDcardPostSync` sets syncing flags synchronously before its first await, handing off cleanly.
        void runDcardPostSync(targetCard, false, { commentsOnly: needsCommentsOnly });
      }
      setDcardCheckingSync(false);
    });
    return () => {
      cancelled = true;
    };
    // Trigger once per opened card (not on every live sync update to avoid sync loops).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, canSyncDcardPost]);

  // Clear stale non-verify notices (e.g. deferred auto-comment hint) as soon as comments arrive passively via live sync.
  const syncedDcardCommentsCount = card.feed?.dcardComments?.length ?? 0;
  const syncedDcardDetailAt = card.feed?.dcardDetailSyncedAt ?? 0;
  useEffect(() => {
    if (!dcardSyncNeedsVerify && dcardSyncNotice && (syncedDcardCommentsCount > 0 || syncedDcardDetailAt > 0)) {
      setDcardSyncNotice(null);
    }
  }, [dcardSyncNeedsVerify, dcardSyncNotice, syncedDcardCommentsCount, syncedDcardDetailAt]);

  // When returning from the Dcard verification tab, check if the extension cleared verification state
  // and immediately auto-sync an un-synced post so the user doesn't even have to click Retry.
  const cardForFocusSyncRef = useRef(card);
  cardForFocusSyncRef.current = card;
  useEffect(() => {
    if (!showPostDcardVerify) return;
    let cancelled = false;
    const recheck = () => {
      if (document.visibilityState === 'hidden') return;
      void recheckDcardVerificationOnFocus().then((status) => {
        if (cancelled || !dcardMountedRef.current) return;
        if (status && status.needsVerification === false && !(status.rateLimitedUntil && status.rateLimitedUntil > Date.now())) {
          setDcardSyncNeedsVerify(false);
          setDcardSyncNotice(null);
          const cur = cardForFocusSyncRef.current;
          const hasSyncedDetail =
            typeof cur.feed?.dcardDetailSyncedAt === 'number' && cur.feed.dcardDetailSyncedAt > 0;
          if (
            !hasSyncedDetail &&
            isDcardExtensionLinkedToVault(status, cur.vaultId) &&
            shouldAutoSyncDcardPost(`${cur.vaultId}:${cur.id}`)
          ) {
            const bodyLen = plainText(cur.content).trim().length;
            const needsBodySync =
              bodyLen <= 420 ||
              isGenericAnonymousAuthor(cur.feed?.author) ||
              cur.feed?.dcardCollectionCount === undefined;
            const needsCommentsOnly =
              !needsBodySync &&
              (cur.feed?.dcardComments?.length ?? 0) === 0 &&
              cur.feed?.dcardCommentCount !== 0;
            if (needsBodySync || needsCommentsOnly) {
              void runDcardPostSync(cur, false, { commentsOnly: needsCommentsOnly });
            }
          }
        }
      });
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPostDcardVerify]);
  // The formatting toolbar docks above the bottom bar; Undo and Redo mount inline at the end of the left tool strip.
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [historyHost, setHistoryHost] = useState<HTMLSpanElement | null>(null);
  // Blocks late onSave/onChange flushes from TitleField or Editor while unmounting after Discard or Trash.
  const discardedRef = useRef(false);
  const closeWithoutSaving = () => {
    discardedRef.current = true;
    onClose();
  };
  const discard = useDiscard(card, fresh);
  const { said } = useUndo();
  // Which page of the entry the text below is: 0 for the first. One past the pages it has is a new one, kept once
  // something is written on it.
  const [page, setPage] = useState(0);
  // The way the last change of page went, so the page shown slides in from that side; none until one is changed.
  const [slide, setSlide] = useState<'' | ' page-in-next' | ' page-in-prev'>('');
  const goTo = (to: number) => {
    if (to === page) return;
    setSlide(to > page ? ' page-in-next' : ' page-in-prev');
    setPage(to);
  };
  const onLaterPage = page > 0;
  const stored = storedPages(card);
  const removePage = () => {
    goTo(page - 1);
    if (page > stored.length) return;
    const action = repo.action();
    void repo.update(card.id, withoutPage(card, page - 1));
    said(`Took out page ${page + 1}`, action);
  };
  const isTodo = card.type === 'todo';
  const showTitle = isTodo || !!card.title.trim() || titled;
  // Opened to edit, the cursor waits at the end of the text: a todo's title, a note's body.
  const focusTitle = canEditHere && (titled || ((fresh || edit) && isTodo));
  const focusBody = canEditHere && (fresh || edit) && !isTodo;
  const isDirty = canEditHere && (fresh || discard.changed);

  const feedHeader = isFeedReader && card.feed ? formatFeedHeader(card.feed, { alwaysShowSource: true, title: card.title }) : null;
  const feedAvatarName = feedHeader?.primary || card.feed?.author || card.feed?.source || '';
  const feedAvatarSeed = (feedAvatarName || 'feed').toLowerCase();
  const feedAge = isFeedReader ? formatRelativeFeedTime(card.createdAt) : null;

  const dialogs = (
    <>
      {sharing && createPortal(<ShareDialog card={card} onClose={() => setSharing(false)} />, document.body)}
      {savingToSpace && (
        <SaveToSpaceDialog
          destinations={saveDestinations}
          onClose={() => setSavingToSpace(false)}
          onPick={(dest) => {
            setSavingToSpace(false);
            void forwardTo([card], dest);
          }}
        />
      )}
      {reminding && (
        <ReminderDialog
          title={editableReminder ? 'Edit reminder' : 'Remind me about this post'}
          subtitle={displayTitle(card) || undefined}
          mode="remind"
          initialAt={editableReminder?.remindAt}
          initialScope={editableReminder?.scope ?? 'me'}
          canRemindEveryone={canRemindEveryone(homeVault) && !isFeedSpace(homeVault)}
          onClose={() => setReminding(false)}
          onPick={async ({ at: remindAt, scope }) => {
            const label = displayTitle(card);
            if (editableReminder && (editableReminder.scope === scope || editableReminder.userId === accountId)) {
              await rescheduleEntryReminder(editableReminder.id, { remindAt, scope });
            } else {
              await setEntryReminder({
                cardId: card.id,
                vaultId: card.vaultId,
                remindAt,
                scope,
                title: homeVault?.encryption ? '' : label,
              });
            }
            toast(`Reminder set · ${formatReminderTime(remindAt)}`);
            setReminding(false);
          }}
          onClear={
            editableReminder
              ? async () => {
                  await deleteEntryReminder(editableReminder.id);
                  toast('Reminder cleared');
                  setReminding(false);
                }
              : undefined
          }
        />
      )}
      {scheduling && (
        <ReminderDialog
          title="Schedule for later"
          subtitle={displayTitle(card) || undefined}
          note="Moves this entry out of the stream until the scheduled time."
          submitLabel="Schedule"
          mode="schedule"
          canRemindEveryone={canRemindEveryone(homeVault)}
          onClose={() => setScheduling(false)}
          onPick={async (pick) => {
            await scheduleExisting(card, pick);
            setScheduling(false);
            onClose();
          }}
        />
      )}
    </>
  );

  // Fail-closed: never read cached previews or send encrypted/unknown vault URLs to the server.
  const canAutoLoadShortMedia =
    !viewOnly && !!homeVault && !homeVault.encryption && !keyring.isEncrypted(card.vaultId);
  const entryShortMedia = isFeedReader
    ? []
    : extractShortMediaLinksFromDocs([card.content, ...stored], 12, [card.title]);

  const feedPostAiAllowed =
    isFeedReader &&
    !onLaterPage &&
    !viewOnly &&
    !!homeVault &&
    !homeVault.encryption &&
    homeVault.lock !== 'pin' &&
    !homeVault.pin &&
    !homeVault.hidden &&
    !homeVault.members_need_pin &&
    !homeVault.withheld &&
    !keyring.isEncrypted(card.vaultId) &&
    vaultAllowsCloudTranslate(homeVault) &&
    !card.deleted &&
    !card.archived &&
    !card.template &&
    card.seq > 0;
  useEffect(() => {
    if (!feedPostAiAllowed) setPostSummaryStatus({ hasSummary: false, summarizing: false });
  }, [feedPostAiAllowed]);

  if (isFeedReader) {
    const hasCommentsSection =
      !onLaterPage && !card.deleted && card.seq > 0 && (isPttArticleCard(card) || isDcardArticleCard(card));
    const explicitSyncedAt = Math.max(
      optimisticSyncedAt?.cardId === card.id ? optimisticSyncedAt.at : 0,
      card.feed?.dcardDetailSyncedAt ?? 0,
      card.feed?.syncedAt ?? 0,
    );
    const lastSyncedAt = explicitSyncedAt > 0 ? explicitSyncedAt : (card.updatedAt ?? 0);
    const lastSyncedLabel =
      lastSyncedAt > 0
        ? new Date(lastSyncedAt).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          })
        : null;
    const lastSyncedFull = lastSyncedAt > 0 ? new Date(lastSyncedAt).toLocaleString() : '';
    const isRefetchingPost = isDcardArticleCard(card) ? dcardSyncing || dcardCommentsSyncing : postRefetching;
    return (
      <ShortMediaGroupProvider entryId={card.id}>
        <EntrySheetHeader
          card={card}
          homeVault={homeVault}
          can={can}
          isFeedReader
          safeFeedUrl={safeFeedUrl}
          preserveLineBreaks={preserveLineBreaks}
          onTogglePreserveLineBreaks={() => setPreserveLineBreaks((v) => !v)}
          canRefetchFeedPost={canRefetchFeedPost}
          isRefetchingPost={isRefetchingPost}
          refetchTitle={
            isDcardArticleCard(card)
              ? 'Refetch latest content and comments via Notes Chrome extension'
              : 'Refetch latest content and comments from source'
          }
          onRefetchPost={() => void runGenericFeedRefetch(card)}
          canSummarizePost={feedPostAiAllowed && !postSummaryStatus.hasSummary}
          summarizingPost={postSummaryStatus.summarizing}
          onSummarizePost={() =>
            setPostSummaryTrigger((cur) => ({ cardId: card.id, seq: (cur?.seq ?? 0) + 1 }))
          }
          page={page}
          storedCount={stored.length}
          showTitle={showTitle}
          goTo={goTo}
          removePage={removePage}
          onAddTitle={() => setTitled(true)}
          onShare={() => setSharing(true)}
          onSchedule={() => setScheduling(true)}
          onRemind={() => setReminding(true)}
          activeReminderLabel={activeReminder ? formatReminderTime(activeReminder.remindAt) : undefined}
          onClose={onClose}
          onCloseWithoutSaving={closeWithoutSaving}
        />
        <div
          ref={feedBodyRef}
          className="feed-post-page__body"
          data-dcard-link-scope={
            !!homeVault &&
            !homeVault.encryption &&
            !keyring.isEncrypted(card.vaultId) &&
            (card.feed?.platform === 'dcard' || isDcardArticleCard(card))
              ? '1'
              : undefined
          }
        >
          <article className="feed-post-page__col">
            <div className="feed-post-page__post">
              {card.template && <TemplateNote card={card} />}
              {card.feed && (
                <div className="feed-post-page__author">
                  <FeedAvatar
                    name={feedAvatarName}
                    seed={feedAvatarSeed}
                    gender={card.feed.platform === 'dcard' ? card.feed.dcardAuthorGender : undefined}
                    avatarUrl={card.feed.platform === 'dcard' ? card.feed.dcardAuthorAvatar : undefined}
                    proxyOnError={canProxyFeedImageForVault(homeVault, keyring.isEncrypted(card.vaultId))}
                    className="feed-post__avatar"
                  />
                  <div className="feed-post-page__author-meta">
                    <FeedSourceHead card={card} alwaysShowSource hideOpenLink />
                    <div className="feed-post-page__time-row">
                      {feedAge && (
                        <time
                          className="feed-post-page__age"
                          dateTime={new Date(card.createdAt).toISOString()}
                          title={feedAge.full}
                        >
                          {feedAge.label}
                        </time>
                      )}
                      {lastSyncedLabel && (
                        <time
                          className="feed-post-page__synced"
                          dateTime={new Date(lastSyncedAt).toISOString()}
                          title={`Last synced: ${lastSyncedFull}`}
                        >
                          {feedAge ? '· ' : ''}Synced {lastSyncedLabel}
                        </time>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {card.title.trim() ? (
                <h1 className="note-sheet__feed-title feed-post-page__title">
                  {parseFeedTitle(card.feed, card.title).displayTitle}
                </h1>
              ) : null}
              {feedPostAiAllowed && (
                <FeedPostAiSummary
                  card={card}
                  cloudAiAllowed={feedPostAiAllowed}
                  waitingForSync={isDcardArticleCard(card) && (dcardSyncing || dcardCheckingSync)}
                  manualTrigger={postSummaryTrigger}
                  onStatusChange={setPostSummaryStatus}
                />
              )}
              {showPostDcardVerify && (() => {
                const isPostRateLimit = spaceDcardVerify?.kind === 'rate_limit';
                return (
                  <div className="dcard-verify-bar dcard-verify-bar--post" role="status">
                    <span>
                      {(dcardSyncNeedsVerify && dcardSyncNotice) ||
                        spaceDcardVerify?.message ||
                        'Dcard needs browser verification before syncing this post.'}
                    </span>
                    <div className="dcard-verify-bar__actions">
                      <a
                        className="btn btn--quiet"
                        href={postDcardVerifyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {isPostRateLimit ? 'Open on Dcard ↗' : 'Open Dcard to verify ↗'}
                      </a>
                      {!isPostRateLimit && (dcardExtReady || !!spaceDcardVerify || dcardSyncNeedsVerify) && (
                        <button
                          type="button"
                          className="btn btn--quiet"
                          disabled={dcardSyncing || dcardCommentsSyncing}
                          onClick={() => void runDcardPostSync(card, true)}
                        >
                          {dcardSyncing || dcardCommentsSyncing ? 'Retrying…' : 'Retry'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}
              <div key={page} className={`note-sheet__page${slide}`}>
                <FeedReaderBody
                  card={card}
                  content={onLaterPage ? (stored[page - 1] ?? EMPTY_DOC) : card.content}
                  preserveLineBreaks={preserveLineBreaks}
                  autoLoadShortMedia={canAutoLoadShortMedia}
                />
              </div>
              {!onLaterPage && isDcardArticleCard(card) && Array.isArray(card.feed?.dcardQuotedPosts) && (() => {
                const inlineIds = collectInlineDcardQuotedPostIds(card.content, card.feed.dcardQuotedPosts);
                const remainingQuoted = card.feed.dcardQuotedPosts.filter((q) => !inlineIds.has(q.postId));
                if (!remainingQuoted.length) return null;
                return (
                  <div className="dcard-quoted-list" aria-label="Referenced posts">
                    {remainingQuoted.map((q) => (
                      <DcardQuotedPostCard key={q.postId} quoted={q} vaultId={card.vaultId} />
                    ))}
                  </div>
                );
              })()}
              {!onLaterPage && isDcardArticleCard(card) && Array.isArray(card.feed?.dcardTopics) && card.feed.dcardTopics.length > 0 && (
                <div className="dcard-topics" aria-label="Post tags">
                  {card.feed.dcardTopics.map((topic) => (
                    <button
                      key={topic}
                      type="button"
                      className="dcard-topic-chip"
                      title={`Filter feed by #${topic}`}
                      onClick={() => openDcardTopicInFeed(topic)}
                    >
                      #{topic}
                    </button>
                  ))}
                </div>
              )}
              {!onLaterPage && isDcardArticleCard(card) && (() => {
                const likeLabel = formatDcardLikeLabel(card.feed?.dcardLikeCount);
                const commentTotal = effectiveFeedCommentCount(card.feed);
                const commentLabel = formatDcardCountLabel(commentTotal);
                const savedLabel = formatDcardCountLabel(card.feed?.dcardCollectionCount);
                const imp = formatDcardImpressionsDisplay(card.feed?.dcardImpressions, card.feed?.dcardImpressionLabel);
                if (!likeLabel && !commentLabel && !savedLabel && !imp && !dcardSyncing) return null;
                return (
                  <div className="note-sheet__feed-stats" aria-label="Post engagement">
                    {likeLabel && (
                      <span
                        className="bubble__feed-stat"
                        aria-label={`Likes ${likeLabel}`}
                        title={`${card.feed?.dcardLikeCount ?? 0} likes`}
                      >
                        <Icon name="heart" size={12} />
                        <span>{likeLabel}</span>
                      </span>
                    )}
                    {commentLabel && (
                      <span className="bubble__feed-stat" title={`${commentTotal} comments`}>
                        <Icon name="comment" size={12} />
                        <span>{commentLabel}</span>
                      </span>
                    )}
                    {savedLabel && (
                      <span className="bubble__feed-stat" title={`${card.feed?.dcardCollectionCount ?? 0} saved`}>
                        <Icon name="bookmark" size={12} />
                        <span>{savedLabel}</span>
                      </span>
                    )}
                    {imp && (
                      <span
                        className={`bubble__feed-stat${imp.isViral ? ' dcard-impressions--viral' : ''}`}
                        aria-label={`Impressions ${imp.full}`}
                        title={imp.full}
                      >
                        <Icon name="eye" size={12} />
                        <span>{imp.full}</span>
                      </span>
                    )}
                    {dcardSyncing && (
                      <span className="note-sheet__feed-sync" role="status">
                        Syncing post…
                      </span>
                    )}
                  </div>
                );
              })()}
              {isStack(card) && !onLaterPage && <StackList stack={card} />}
              {(canInteractFeed || (!viewOnly && saveDestinations.length > 0)) && (
                <div className="feed-post-page__actions">
                  <div className="feed-post-page__actions-left">
                    {canInteractFeed && (
                      <button
                        type="button"
                        className={`btn btn--quiet feed-post-page__like${isFeedLiked ? ' is-active is-liked' : ''}`}
                        aria-pressed={isFeedLiked}
                        title={isFeedLiked ? 'Liked · boosts similar posts in For You' : 'Like · boosts similar posts in For You'}
                        onClick={() => void handleToggleFeedLike()}
                      >
                        <Icon name="heart" size={14} />
                        <span>{isFeedLiked ? 'Liked' : 'Like'}</span>
                      </button>
                    )}
                    {canInteractFeed && (
                      <button
                        type="button"
                        className={`btn btn--quiet feed-post-page__save${isFeedSaved ? ' is-active is-saved' : ''}`}
                        aria-pressed={isFeedSaved}
                        title={isFeedSaved ? 'Saved in your feed bookmarks' : 'Save to your feed bookmarks'}
                        onClick={() => void handleToggleFeedSave()}
                      >
                        <Icon name="bookmark" size={14} />
                        <span>{isFeedSaved ? 'Saved' : 'Save'}</span>
                      </button>
                    )}
                    {!viewOnly && saveDestinations.length > 0 && (
                      <button type="button" className="btn btn--quiet" onClick={() => setSavingToSpace(true)}>
                        <Icon name="forward" size={14} />
                        <span>Save to Space…</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
            {hasCommentsSection && (
              <div className="feed-post-page__replies">
                {isPttArticleCard(card) && (
                  <>
                    <PttSeriesNav card={card} />
                    <PttComments
                      card={card}
                      defaultCollapsed={comments && !feedComments}
                      scrollIntoView={feedComments}
                      autoLoadShortMedia={canAutoLoadShortMedia}
                      refreshSeq={pttRefreshSeq}
                    />
                  </>
                )}
                {isDcardArticleCard(card) && (
                  <DcardComments
                    card={card}
                    defaultCollapsed={comments && !feedComments}
                    scrollIntoView={feedComments}
                    syncing={dcardSyncing || dcardCommentsSyncing}
                    waitingForSync={dcardCheckingSync || dcardSyncing || dcardCommentsSyncing}
                    refreshSeq={dcardRefreshSeq}
                    syncPhase={dcardSyncing ? 'post' : dcardCommentsSyncing ? 'comments' : null}
                    syncNotice={showPostDcardVerify ? null : dcardSyncNotice}
                    needsVerification={false}
                    canRefresh={canSyncDcardPost && (dcardExtReady || !!spaceDcardVerify)}
                    extConnected={canSyncDcardPost && dcardExtReady}
                    autoLoadShortMedia={canAutoLoadShortMedia}
                    onRefresh={() => void runDcardPostSync(card, true)}
                  />
                )}
              </div>
            )}
          </article>
        </div>
        {feedMenu.view}
        {dialogs}
      </ShortMediaGroupProvider>
    );
  }

  return (
    <ShortMediaGroupProvider entryId={card.id}>
      <EntrySheetHeader
        card={card}
        homeVault={homeVault}
        can={can}
        isFeedReader={false}
        safeFeedUrl={safeFeedUrl}
        page={page}
        storedCount={stored.length}
        showTitle={showTitle}
        goTo={goTo}
        removePage={removePage}
        onAddTitle={() => setTitled(true)}
        onShare={() => setSharing(true)}
        onSchedule={() => setScheduling(true)}
        onRemind={() => setReminding(true)}
        onClose={onClose}
        onCloseWithoutSaving={closeWithoutSaving}
      />
      {can.note && <p className="access-note">{can.note}</p>}
      {card.template && <TemplateNote card={card} />}
      {showTitle && (
        <div className={`title-row${isTodo ? ' title-row--todo' : ''}`}>
          {isTodo && (
            <label className={`check check--large${card.status === 'open' && card.waiting ? ' check--waiting' : ''}`}>
              <input
                type="checkbox"
                checked={card.status === 'done'}
                disabled={!canEditHere}
                aria-label="Done"
                onChange={() => tick(card)}
              />
            </label>
          )}
          <TitleField
            value={card.title}
            autoFocus={focusTitle}
            readOnly={!canEditHere}
            onSave={(title) => {
              if (discardedRef.current || isSealedNow()) return;
              void repo.update(card.id, { title, ...(card.type === 'note' && card.media && title.trim() ? { media: null, batch: null } : {}) });
            }}
          />
        </div>
      )}
      {/* One editor for each page, so each has its own undo. */}
      <div key={page} className={`note-sheet__page${slide}`}>
        <Editor
          content={onLaterPage ? (stored[page - 1] ?? EMPTY_DOC) : card.content}
          selfId={card.id}
          vaultId={card.vaultId}
          editable={canEditHere}
          toolbar={canEditHere && tools}
          toolbarHost={canEditHere ? toolbarHost : null}
          historyHost={canEditHere ? historyHost : null}
          autofocus={onLaterPage ? canEditHere : focusBody}
          placeholder={onLaterPage ? `Page ${page + 1}` : isTodo ? 'Details' : 'Note'}
          // A blank page is skipped in the bubble, and one at the end is taken off.
          onChange={(content) => {
            if (!canEditHere || discardedRef.current || isSealedNow()) return;
            if (onLaterPage) {
              const patch = withPage(card, page - 1, content);
              void repo.update(card.id, { ...patch, ...(card.type === 'note' && card.media && patch.pages?.length ? { media: null, batch: null } : {}) });
              return;
            }
            const prevMedia = card.type === 'note' ? card.media : undefined;
            const nextMedia = prevMedia ? detectPureMediaKind(content, card.title, cardPages(card)) : undefined;
            void repo.update(card.id, { content, ...(nextMedia !== undefined && nextMedia !== prevMedia ? { media: nextMedia, ...(nextMedia ? {} : { batch: null }) } : {}) });
          }}
        />
      </div>
      {entryShortMedia.length > 0 && (
        <div className="note-sheet__short-media" aria-label="Short-media link previews">
          {entryShortMedia.map((sm) => (
            <ShortMediaLinkCard
              key={sm.canonicalUrl}
              link={sm}
              postCreatedAt={card.createdAt}
              allowServerPreview={canAutoLoadShortMedia}
              autoLoad={canAutoLoadShortMedia}
            />
          ))}
        </div>
      )}
      {tagging && canEditHere ? (
        <TagPicker tagIds={card.tags} vaultId={card.vaultId} onChange={(tags) => void repo.update(card.id, { tags })} />
      ) : (
        (card.tags.length > 0 || canEditHere) && (
          <div className="note-sheet__tags">
            <TagChips tagIds={card.tags} onChange={canEditHere ? (tags) => void repo.update(card.id, { tags }) : undefined} inSheet />
          </div>
        )
      )}
      {card.location && (
        <div className="note-sheet__location">
          <span className="location-chip">
            {canEditHere ? (
              <>
                <button type="button" className="location-chip__edit" title="Change where it was written" onClick={() => setPlacing(true)}>
                  <Icon name="location" size={14} />
                  <span>{card.location.label?.trim() || placeName || formatLocation(card.location)}</span>
                </button>
                <button
                  type="button"
                  className="location-chip__out"
                  aria-label="Show on map"
                  title="Show on map"
                  onClick={() => void navigate(mapFocusPath(card.location!, { cardId: card.id }))}
                >
                  <Icon name="map" size={13} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="location-chip__edit"
                title="Show on map"
                onClick={() => void navigate(mapFocusPath(card.location!, { cardId: card.id }))}
              >
                <Icon name="location" size={14} />
                <span>{card.location.label?.trim() || placeName || formatLocation(card.location)}</span>
              </button>
            )}
            {canEditHere && (
              <button type="button" className="location-chip__clear" aria-label="Remove location" onClick={() => void repo.update(card.id, { location: null })}>
                <Icon name="close" size={12} />
              </button>
            )}
          </span>
        </div>
      )}
      {placing && <PlacePicker initial={card.location} onSave={(location) => void repo.update(card.id, { location })} onClose={() => setPlacing(false)} />}
      <ReactionsRow card={card} look="sheet" />
      {isStack(card) && !onLaterPage && <StackList stack={card} />}
      <Comments card={card} focus={comments} />
      <Backlinks cardId={card.id} />
      <div className="note-sheet__bar">
        {canEditHere && <div ref={setToolbarHost} className="note-sheet__format" />}
        <div className="note-sheet__bar-row">
          <div className="note-sheet__tools">
            {canEditHere && (
              <button
                type="button"
                className={`icon-btn icon-btn--text${tools ? ' is-active' : ''}`}
                aria-pressed={tools}
                aria-label="Formatting"
                title="Formatting"
                onClick={() => setTools(!tools)}
              >
                Aa
              </button>
            )}
            {isTodo && canEditHere && <DueMenu card={card} />}
            {canEditHere && (
              <button
                type="button"
                className={`icon-btn${tagging ? ' is-active' : ''}`}
                aria-pressed={tagging}
                aria-label="Tags"
                title="Tags"
                onClick={() => setTagging(!tagging)}
              >
                <Icon name="tag" />
              </button>
            )}
            {canEditHere && <StyleMenu card={card} inBar />}
            {canEditHere && <span ref={setHistoryHost} className="note-sheet__history" />}
          </div>
          <Link className="note-sheet__when" to={`/card/${card.id}/history`} title="See every version">
            {edited(card)}
          </Link>
          {canEditHere && isDirty && (
            <button
              type="button"
              className="btn btn--quiet note-sheet__discard"
              title={fresh ? 'Move this new entry to the Trash' : 'Put back how it was when opened, and close'}
              onClick={() => {
                discard.run();
                closeWithoutSaving();
              }}
            >
              Discard
            </button>
          )}
        </div>
      </div>
      {dialogs}
    </ShortMediaGroupProvider>
  );
}

/** Top bar of an entry sheet: space selector, inline page switcher, overflow actions menu, and Done button. */
function EntrySheetHeader({
  card,
  homeVault,
  can,
  isFeedReader,
  safeFeedUrl,
  preserveLineBreaks,
  onTogglePreserveLineBreaks,
  canRefetchFeedPost,
  isRefetchingPost,
  refetchTitle,
  onRefetchPost,
  canSummarizePost,
  summarizingPost,
  onSummarizePost,
  page,
  storedCount,
  showTitle,
  goTo,
  removePage,
  onAddTitle,
  onShare,
  onSchedule,
  onRemind,
  activeReminderLabel,
  onClose,
  onCloseWithoutSaving,
}: {
  card: NoteCard | TodoCard;
  homeVault: Vault | undefined;
  can: Permissions;
  isFeedReader: boolean;
  safeFeedUrl?: string;
  preserveLineBreaks?: boolean;
  onTogglePreserveLineBreaks?: () => void;
  canRefetchFeedPost?: boolean;
  isRefetchingPost?: boolean;
  refetchTitle?: string;
  onRefetchPost?: () => void;
  canSummarizePost?: boolean;
  summarizingPost?: boolean;
  onSummarizePost?: () => void;
  page: number;
  storedCount: number;
  showTitle: boolean;
  goTo: (to: number) => void;
  removePage: () => void;
  onAddTitle: () => void;
  onShare: () => void;
  onSchedule: () => void;
  onRemind: () => void;
  activeReminderLabel?: string;
  onClose: () => void;
  onCloseWithoutSaving: () => void;
}) {
  const { repo } = useCards();
  const more = usePopover<HTMLDivElement>();
  const moreButton = useRef<HTMLButtonElement>(null);
  // Lives here rather than in the menu: the menu closes as soon as the item is picked, but the location lookup keeps
  // running, and reopening the menu meanwhile must still show the item as busy.
  const [locating, setLocating] = useState(false);
  const toast = useToast();
  const attachLocation = async () => {
    if (locating) return;
    setLocating(true);
    try {
      const loc = await getCurrentLocation();
      void repo.update(card.id, { location: loc });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      setLocating(false);
    }
  };

  const behind = Math.max(storedCount, page);

  const moreControl = (
    <div ref={more.root} className="note-sheet__more">
      <button
        ref={moreButton}
        type="button"
        className="icon-btn"
        aria-label="More options"
        aria-haspopup="menu"
        aria-expanded={!!more.open}
        title="More options"
        onClick={more.toggle}
      >
        <Icon name="more" size={18} />
      </button>
      {more.open && (
        <EntryOverflowMenu
          card={card}
          homeVault={homeVault}
          can={can}
          isFeedReader={isFeedReader}
          safeFeedUrl={safeFeedUrl}
          preserveLineBreaks={preserveLineBreaks}
          onTogglePreserveLineBreaks={onTogglePreserveLineBreaks}
          page={page}
          behind={behind}
          showTitle={showTitle}
          locating={locating}
          style={more.fixedStyle(240, true)}
          returnFocusTo={moreButton}
          closeMenu={more.close}
          goTo={goTo}
          removePage={removePage}
          onAddTitle={onAddTitle}
          onAttachLocation={() => void attachLocation()}
          onShare={onShare}
          onSchedule={onSchedule}
          onRemind={onRemind}
          activeReminderLabel={activeReminderLabel}
          onClose={onClose}
          onCloseWithoutSaving={onCloseWithoutSaving}
        />
      )}
    </div>
  );

  if (isFeedReader) {
    return (
      <header className="feed-post-page__head">
        <div className="feed-post-page__head-inner">
          <button
            type="button"
            className="icon-btn feed-post-page__back"
            aria-label="Back"
            title="Back (Esc)"
            onClick={onClose}
          >
            <Icon name="left" size={18} />
          </button>
          <span className="feed-post-page__space">{homeVault ? homeVault.name : 'Post'}</span>
          <div className="feed-post-page__head-right">
            {canSummarizePost && onSummarizePost && (
              <button
                type="button"
                className="btn btn--quiet feed-post-page__head-action"
                disabled={summarizingPost}
                aria-label={summarizingPost ? 'Summarizing…' : 'Summarize post'}
                title="Summarize post with AI"
                onClick={onSummarizePost}
              >
                <Icon name="sparkle" size={15} />
                <span className="feed-post-page__head-label">{summarizingPost ? 'Summarizing…' : 'Summarize'}</span>
              </button>
            )}
            {canRefetchFeedPost && onRefetchPost && (
              <button
                type="button"
                className="btn btn--quiet feed-post-page__head-action"
                disabled={isRefetchingPost}
                aria-label={isRefetchingPost ? 'Refetching…' : 'Refetch'}
                title={refetchTitle || 'Refetch latest content and comments'}
                onClick={onRefetchPost}
              >
                <Icon name="sync" size={15} />
                <span className="feed-post-page__head-label">{isRefetchingPost ? 'Refetching…' : 'Refetch'}</span>
              </button>
            )}
            {safeFeedUrl && (
              <a
                className="btn btn--quiet feed-post-page__head-action feed-post-page__original"
                href={safeFeedUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open original"
                title="Open original ↗"
              >
                <Icon name="open" size={15} />
                <span className="feed-post-page__head-label">Original</span>
              </a>
            )}
            {moreControl}
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="note-sheet__head">
      <div className="note-sheet__head-left">
        <VaultField card={card} compact fallback={homeVault ? <span className="note-sheet__space">{homeVault.name}</span> : null} />
        {behind > 0 && (
          <div className="page-tabs" role="tablist" aria-label="Pages">
            {Array.from({ length: behind + 1 }, (_, i) => (
              <button key={i} type="button" role="tab" aria-selected={page === i} className={`page-tabs__tab${page === i ? ' is-on' : ''}`} onClick={() => goTo(i)}>
                {i + 1}
              </button>
            ))}
            {can.edit && page <= storedCount && (
              <button type="button" className="page-tabs__tab" aria-label="Add a page" title="Add a page after the others" onClick={() => goTo(behind + 1)}>
                <Icon name="plus" size={12} />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="note-sheet__head-right">
        {moreControl}
        <button type="button" className="btn btn--quiet note-sheet__done" onClick={onClose}>
          Done
        </button>
      </div>
    </header>
  );
}

/**
 * The entry sheet's "More options" menu. It takes the focus on its first item when it opens and arrow keys move
 * between items, the same as the stream's ContextMenu, so it can be used without a pointer; when it closes with the
 * focus still inside, the focus goes back to the button that opened it instead of being dropped on the page.
 */
function EntryOverflowMenu({
  card,
  homeVault,
  can,
  isFeedReader,
  safeFeedUrl,
  preserveLineBreaks,
  onTogglePreserveLineBreaks,
  page,
  behind,
  showTitle,
  locating,
  style,
  returnFocusTo,
  closeMenu,
  goTo,
  removePage,
  onAddTitle,
  onAttachLocation,
  onShare,
  onSchedule,
  onRemind,
  activeReminderLabel,
  onClose,
  onCloseWithoutSaving,
}: {
  card: NoteCard | TodoCard;
  homeVault: Vault | undefined;
  can: Permissions;
  isFeedReader: boolean;
  safeFeedUrl?: string;
  preserveLineBreaks?: boolean;
  onTogglePreserveLineBreaks?: () => void;
  page: number;
  behind: number;
  showTitle: boolean;
  locating: boolean;
  style: CSSProperties | undefined;
  returnFocusTo: RefObject<HTMLElement | null>;
  closeMenu: () => void;
  goTo: (to: number) => void;
  removePage: () => void;
  onAddTitle: () => void;
  onAttachLocation: () => void;
  onShare: () => void;
  onSchedule: () => void;
  onRemind: () => void;
  activeReminderLabel?: string;
  onClose: () => void;
  onCloseWithoutSaving: () => void;
}) {
  const { locked } = useCards();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const remove = useDeleteCard();
  const { copy, archive, retype, pin } = useEntryActions();
  const toggleViewOnly = useEntryViewOnly(card);
  const templatesOn = useFeature('templates');
  const saveAsTemplate = useSaveAsTemplate();
  const { stackOf, takeOut } = useTakeOut();
  const toast = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const menuItems = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];

  // A layout effect, so on close the focus is handed back before anything opened by the picked item (a dialog, the
  // title field) takes it during the same commit.
  useLayoutEffect(() => {
    const back = returnFocusTo.current;
    menuItems()[0]?.focus();
    return () => {
      if (ref.current?.contains(document.activeElement)) back?.focus();
    };
    // Runs once per opening; the menu is unmounted on close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const items = menuItems();
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = { ArrowDown: i + 1, ArrowUp: (i < 0 ? items.length : i) - 1, Home: 0, End: items.length - 1 }[e.key];
    if (go === undefined) return;
    e.preventDefault();
    items[(go + items.length) % items.length].focus();
  };

  const onLaterPage = page > 0;
  const isTodo = card.type === 'todo';
  const inStack = !!stackOf(card);
  const canRetype = can.edit && !isStack(card);
  const canPin = can.pin && !card.archived && !card.template;
  const canTemplate = can.edit && !isStack(card) && !card.template && templatesOn;
  const canScheduleLater = canScheduleExistingCard(card, homeVault, locked, can.manage, viewOnly);
  const hasOrgGroup = canPin || can.protect || canTemplate || inStack;
  const item = ({ onSelect, ...rest }: OverflowMenuItemProps) => (
    <OverflowMenuItem
      {...rest}
      onSelect={() => {
        closeMenu();
        onSelect();
      }}
    />
  );

  if (isFeedReader) {
    const showLineBreakToggle = card.feed?.platform === 'ptt' && !!onTogglePreserveLineBreaks;
    const showRemind = !viewOnly && !card.archived;
    const hasPrimaryGroup = showLineBreakToggle || canPin || showRemind;
    return (
      <div ref={ref} className="style-menu context-menu note-sheet__menu" role="menu" aria-label="More options" style={style} onKeyDown={onKeyDown}>
        {hasPrimaryGroup && (
          <div className="style-menu__group">
            {showLineBreakToggle &&
              item({
                icon: 'note',
                label: 'Original line breaks',
                checked: !!preserveLineBreaks,
                onSelect: onTogglePreserveLineBreaks,
              })}
            {canPin && item({ icon: 'pin', label: card.pinnedAt ? 'Unpin' : 'Pin', onSelect: () => void pin([card.id], !card.pinnedAt) })}
            {showRemind &&
              item({
                icon: 'bell',
                label: activeReminderLabel ? `Remind (${activeReminderLabel})` : 'Remind…',
                onSelect: () => afterClosing(onRemind),
              })}
          </div>
        )}
        <div className="style-menu__group">
          {item({ icon: 'copy', label: 'Copy', onSelect: () => copy([card.id]) })}
          {item({
            icon: 'link',
            label: safeFeedUrl ? 'Copy original link' : 'Copy link',
            onSelect: () => {
              void writeClipboard(safeFeedUrl ?? entryLink(card.id)).then((ok) => toast(ok ? 'Copied link' : "Couldn't copy here."));
            },
          })}
          {can.share && item({ icon: 'share', label: 'Share', onSelect: () => afterClosing(onShare) })}
        </div>
        {can.manage && (
          <div className="style-menu__group">
            {card.archived &&
              item({
                icon: 'archive',
                label: 'Unarchive',
                onSelect: () => {
                  void archive([card.id], false);
                  onClose();
                },
              })}
            {item({
              icon: 'trash',
              label: 'Move to Trash',
              danger: true,
              onSelect: () => {
                onCloseWithoutSaving();
                remove(card, null);
              },
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={ref} className="style-menu context-menu note-sheet__menu" role="menu" aria-label="More options" style={style} onKeyDown={onKeyDown}>
      {can.edit && (
        <div className="style-menu__group">
          {canRetype &&
            item({
              icon: isTodo ? 'note' : 'todo',
              label: isTodo ? 'Make it a note' : 'Make it a todo',
              onSelect: () => void retype(card.id, isTodo ? 'note' : 'todo'),
            })}
          {!showTitle && item({ icon: 'edit', label: 'Add title', onSelect: onAddTitle })}
          {behind === 0 && item({ icon: 'pages', label: 'Add a page', onSelect: () => goTo(1) })}
          {onLaterPage && item({ icon: 'pages', label: `Take out page ${page + 1}`, onSelect: removePage })}
          {item({
            icon: 'location',
            label: card.location ? 'Update location' : 'Add current location',
            disabled: locating,
            onSelect: onAttachLocation,
          })}
        </div>
      )}
      {hasOrgGroup && (
        <div className="style-menu__group">
          {canPin && item({ icon: 'pin', label: card.pinnedAt ? 'Unpin' : 'Pin', onSelect: () => void pin([card.id], !card.pinnedAt) })}
          {can.protect && item({ icon: 'eye', label: 'View only', checked: !!card.viewOnly, onSelect: toggleViewOnly })}
          {canTemplate && item({ icon: 'template', label: 'Save as template', onSelect: () => saveAsTemplate(card) })}
          {inStack && item({ icon: 'stack', label: 'Take out of the stack', onSelect: () => takeOut(card) })}
        </div>
      )}
      <div className="style-menu__group">
        {item({ icon: 'copy', label: 'Copy', onSelect: () => copy([card.id]) })}
        {item({
          icon: 'link',
          label: 'Copy link',
          onSelect: () => {
            void writeClipboard(entryLink(card.id)).then((ok) => toast(ok ? 'Copied link to entry' : "Couldn't copy here."));
          },
        })}
        {canScheduleLater && item({ icon: 'clock', label: 'Schedule for later', onSelect: () => afterClosing(onSchedule) })}
        {item({
          icon: 'history',
          label: 'Version history',
          title: 'See every version',
          onSelect: () => afterClosing(() => void navigate(`/card/${card.id}/history`)),
        })}
        {can.share && item({ icon: 'share', label: 'Share', onSelect: () => afterClosing(onShare) })}
      </div>
      {can.manage && (
        <div className="style-menu__group">
          {item({
            icon: 'archive',
            label: card.archived ? 'Unarchive' : 'Archive',
            onSelect: () => {
              void archive([card.id], !card.archived);
              onClose();
            },
          })}
          {item({
            icon: 'trash',
            label: 'Move to Trash',
            danger: true,
            onSelect: () => {
              onCloseWithoutSaving();
              remove(card, null);
            },
          })}
        </div>
      )}
    </div>
  );
}

interface OverflowMenuItemProps {
  icon: IconName;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
}

function OverflowMenuItem({ icon, label, onSelect, danger, checked, disabled, title }: OverflowMenuItemProps) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      className={`context-menu__item${danger ? ' context-menu__item--danger' : ''}`}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      <Icon name={icon} size={15} />
      <span>{label}</span>
      {checked && (
        <span className="context-menu__tick" aria-hidden="true">
          <Icon name="check" size={14} />
        </span>
      )}
    </button>
  );
}

/** Compact picker dialog to save an editable copy of a read-only feed post into a note/chat Space. */
function SaveToSpaceDialog({
  destinations,
  onPick,
  onClose,
}: {
  destinations: readonly Vault[];
  onPick: (dest: Vault) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const backdrop = useBackdropClose(() => closeRef.current());
  useDialogFocus(ref);
  useBackToClose(() => closeRef.current());
  useEscapeToClose(() => closeRef.current());
  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={ref} tabIndex={-1} className="dialog dialog--narrow" role="dialog" aria-modal="true" aria-label="Save to Space">
        <div className="dialog__head">
          <h2>Save to Space</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <p className="prose-note">Save an editable copy of this feed post into one of your note spaces.</p>
        <div className="note-sheet__save-list" role="menu" aria-label="Spaces">
          {destinations.map((dest) => (
            <button key={dest.id} type="button" role="menuitem" className="context-menu__item" onClick={() => onPick(dest)}>
              <Icon name={forwardSpaceIcon(dest)} size={15} />
              <span>{dest.name}</span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Over a template's text: that it is one, and a button that starts an entry from it. */
function TemplateNote({ card }: { card: NoteCard | TodoCard }) {
  const use = useStartFromTemplate();
  const viewOnly = useViewOnly();
  return (
    <p className="template-note">
      <Icon name="template" size={16} />
      <span>Template: entries started from it get a copy, its checklists unticked and {'{date}'} filled in.</span>
      {!viewOnly && (
        <button type="button" className="btn btn--primary" onClick={() => void use(card)}>
          Use it
        </button>
      )}
    </p>
  );
}

/** In a stack's sheet: its entries, in order, each opening in its own sheet, plus an inline way to add a new one. */
function StackList({ stack }: { stack: NoteCard }) {
  const { index } = useCards();
  const may = usePermissions();
  const location = useLocation();
  const members = stackEntries(stack, index.byId, stacksOf(index));
  const editable = may(stack).edit && !stack.deleted && !stack.archived;
  return (
    <section className="stack-list" aria-label="In this stack">
      <h3>In this stack</h3>
      {members.length ? (
        <ol>
          {members.map((m) => (
            <li key={m.id}>
              <Link to={cardPath(m)} state={sheetState(location, m, {})}>
                {displayTitle(m)}
              </Link>
            </li>
          ))}
        </ol>
      ) : (
        <p className="prose-note">Nothing yet.</p>
      )}
      {editable && <AddToStack stack={stack} />}
    </section>
  );
}

/** What Discard puts back: everything about an entry its sheet can change. */
const DISCARDED: (keyof NoteCard | keyof TodoCard)[] = [
  'type',
  'title',
  'content',
  'pages',
  'back',
  'tags',
  'color',
  'preview',
  'location',
  'vaultId',
  'status',
  'due',
  'dueTime',
  'start',
  'repeat',
  'waiting',
  'media',
  'batch',
];
const discardFieldValue = (card: NoteCard | TodoCard, k: (typeof DISCARDED)[number]) =>
  k === 'waiting' ? Boolean((card as TodoCard).waiting) : ((card as unknown as Record<string, unknown>)[k] ?? null);
const sameAs = (a: NoteCard | TodoCard, b: NoteCard | TodoCard) =>
  DISCARDED.every((k) => JSON.stringify(discardFieldValue(a, k)) === JSON.stringify(discardFieldValue(b, k)));

/** Builds the patch that restores an entry back to its opened snapshot, including `waiting`, `media`, and `batch`. */
export function buildDiscardPatch(opened: NoteCard | TodoCard) {
  return {
    type: opened.type,
    title: opened.title,
    content: opened.content,
    pages: opened.pages ?? null,
    back: opened.back ?? null,
    tags: opened.tags,
    color: opened.color ?? null,
    preview: opened.preview ?? {},
    location: opened.location ?? null,
    ...(opened.type === 'todo'
      ? {
          status: opened.status,
          due: opened.due,
          dueTime: opened.dueTime ?? null,
          start: opened.start ?? null,
          repeat: opened.repeat ?? null,
          waiting: !!opened.waiting,
        }
      : {
          media: opened.media ?? null,
          batch: opened.batch ?? null,
        }),
  };
}

/** Whether any discardable field changed since the sheet opened. */
export const isDiscardDirty = (current: NoteCard | TodoCard, opened: NoteCard | TodoCard) => !sameAs(current, opened);

/**
 * Discard in an entry's sheet: puts the entry back as it was when the sheet opened, as one action that Undo in its
 * toast takes back. An entry made in this sheet goes to the Trash instead.
 */
function useDiscard(card: NoteCard | TodoCard, fresh: boolean) {
  const { repo } = useCards();
  const { latest, keyring } = useServices();
  const { said } = useUndo();
  const toast = useToast();
  const remove = useDeleteCard();
  const [opened] = useState(card);
  return {
    changed: isDiscardDirty(card, opened),
    run: () => {
      if (fresh) return remove(card, null);
      if (card.vaultId !== opened.vaultId) {
        const snap = latest();
        const orig = snap.vaults.find((v) => v.id === opened.vaultId);
        if (!orig || !canWriteIn(orig, snap.locked) || (orig.encryption && !keyring.key(orig.id))) {
          toast(`Unlock or check access to ${orig?.name ?? 'the original space'} before discarding the space move.`);
          return;
        }
      }
      const action = repo.action();
      // Move back to the original vault BEFORE logging the field restore so moving back into an encrypted vault
      // doesn't wipe the field-restore change-log entry (which would break Undo of Discard).
      if (card.vaultId !== opened.vaultId) void repo.moveToVault(card.id, opened.vaultId);
      // Its words come with the type, so a note turned todo gets back its own title and text.
      void repo.update(card.id, buildDiscardPatch(opened));
      said('Discarded changes', action);
    },
  };
}

function edited(card: NoteCard | TodoCard): string {
  const at = new Date(card.updatedAt);
  const sameDay = toDateKey(at) === toDateKey(new Date());
  return `Edited ${sameDay ? formatClock(card.updatedAt) : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}
