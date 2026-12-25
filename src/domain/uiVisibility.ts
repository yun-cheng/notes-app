/**
 * Pure, cross-platform host-screen chrome & visibility rules aligned to Web Desktop (`spec/ui-visibility.json`).
 *
 * Centralizing these predicates prevents native clients (or new views) from leaving irrelevant host controls
 * (note composer, generic filter/sort/layout bar, call/AI/view-only/archive/history actions, readonly bar)
 * turned on inside specialized spaces such as Feed Spaces, locked spaces, or withheld spaces.
 */

export type FeedDefaultMode = 'for-you' | 'latest';
export type FeedNewsroomMode = 'for-you' | 'briefing' | 'high-signal' | 'visual' | 'explore' | 'stream';
export type FeedReadFilter = 'unread' | 'read' | 'all';

export interface SpaceChromeInput {
  hasSpace?: boolean;
  isFeedSpace?: boolean;
  isAllFeedsView?: boolean;
  isLocked?: boolean;
  isWithheld?: boolean;
  isArchivedView?: boolean;
  isTemplatesView?: boolean;
  isScheduleView?: boolean;
  isBoardView?: boolean;
  viewOnly?: boolean;
  canPost?: boolean;
  isAdmin?: boolean;
  isSharedSpace?: boolean;
  hasPinLock?: boolean;
  hasArchivedInFeedSpace?: boolean;
  feedDefaultMode?: FeedDefaultMode;
  newsroomMode?: FeedNewsroomMode | null;
  aiMcpEnabled?: boolean;
  canOpenAiSession?: boolean;
}

export interface SpaceChromeVisibility {
  showFeedNewsroom: boolean;
  showFeedFilterBar: boolean;
  showGenericFilterBar: boolean;
  showSortMenu: boolean;
  showLayoutMenu: boolean;
  showComposer: boolean;
  showReadOnlyBar: boolean;
  showHeaderRefreshFeedButton: boolean;
  showHeaderFeedSettingsButton: boolean;
  showHeaderCallButtons: boolean;
  showHeaderAiSessionBadge: boolean;
  showHeaderNotifyButton: boolean;
  showHeaderLockButton: boolean;
  showHeaderSpaceMenu: boolean;
  showSpaceMenuSyncFeeds: boolean;
  showSpaceMenuCalls: boolean;
  showSpaceMenuNotify: boolean;
  showSpaceMenuRoomInfo: boolean;
  showSpaceMenuViewOnly: boolean;
  showSpaceMenuArchive: boolean;
  showSpaceMenuTrash: boolean;
  showSpaceMenuHistory: boolean;
  showSpaceMenuAiSession: boolean;
  showDayBadges: boolean;
  allowAsWriteOrImportTarget: boolean;
  defaultFeedReadFilter: FeedReadFilter;
}

export function resolveSpaceChromeVisibility(raw: SpaceChromeInput): SpaceChromeVisibility {
  const hasSpace = raw.hasSpace ?? true;
  const isFeedSpace = Boolean(raw.isFeedSpace);
  const isAllFeedsView = Boolean(raw.isAllFeedsView);
  const isLocked = Boolean(raw.isLocked);
  const isWithheld = Boolean(raw.isWithheld);
  const isArchivedView = Boolean(raw.isArchivedView);
  const isTemplatesView = Boolean(raw.isTemplatesView);
  const isScheduleView = Boolean(raw.isScheduleView);
  const isBoardView = Boolean(raw.isBoardView);
  const viewOnly = Boolean(raw.viewOnly);
  const canPost = raw.canPost ?? true;
  const isAdmin = raw.isAdmin ?? true;
  const isSharedSpace = Boolean(raw.isSharedSpace);
  const hasPinLock = Boolean(raw.hasPinLock);
  const hasArchivedInFeedSpace = Boolean(raw.hasArchivedInFeedSpace);
  const feedDefaultMode: FeedDefaultMode = raw.feedDefaultMode ?? 'for-you';
  const aiMcpEnabled = raw.aiMcpEnabled ?? true;
  const canOpenAiSession = raw.canOpenAiSession ?? true;

  const openReadableSpace = hasSpace && !isLocked && !isWithheld;
  const inFeedSpace = isFeedSpace && openReadableSpace && !isArchivedView && !isTemplatesView && !isScheduleView;
  const showFeedNewsroom = !isLocked && !isWithheld && (isAllFeedsView || inFeedSpace);
  const effectiveNewsroomMode: FeedNewsroomMode =
    raw.newsroomMode ?? (inFeedSpace && feedDefaultMode === 'latest' ? 'stream' : 'for-you');
  const inNewsroomPanel = showFeedNewsroom && effectiveNewsroomMode !== 'stream';
  const inSpaceStream = openReadableSpace && !isArchivedView && !isTemplatesView;
  const inSharedSpaceStream = inSpaceStream && isSharedSpace;
  const effectiveBoardView = isBoardView && !inFeedSpace && !isLocked && !isWithheld && !isTemplatesView && !showFeedNewsroom;
  const hideComposer = isArchivedView || isAllFeedsView || isFeedSpace || isTemplatesView;
  const canRenderNormalDock = !isLocked && !isWithheld && !effectiveBoardView && !isTemplatesView && !showFeedNewsroom && !hideComposer;

  const showGenericFilterBar = !isLocked && !isWithheld && !showFeedNewsroom;

  return {
    showFeedNewsroom,
    showFeedFilterBar: showFeedNewsroom,
    showGenericFilterBar,
    showSortMenu: showGenericFilterBar && !isBoardView,
    showLayoutMenu: showGenericFilterBar && !isScheduleView && !isAllFeedsView,
    showComposer: canRenderNormalDock && !viewOnly && (!hasSpace || canPost),
    showReadOnlyBar: canRenderNormalDock && !viewOnly && hasSpace && !canPost,
    showHeaderRefreshFeedButton: showFeedNewsroom,
    showHeaderFeedSettingsButton: isAllFeedsView && !hasSpace && !viewOnly,
    showHeaderCallButtons: inSpaceStream && !isFeedSpace,
    showHeaderAiSessionBadge: inSpaceStream && !isFeedSpace,
    showHeaderNotifyButton: inSharedSpaceStream && !isFeedSpace,
    showHeaderLockButton: openReadableSpace && hasPinLock,
    showHeaderSpaceMenu: openReadableSpace,
    showSpaceMenuSyncFeeds: inFeedSpace && !viewOnly && isAdmin,
    showSpaceMenuCalls: inSpaceStream && !isFeedSpace,
    showSpaceMenuNotify: inSharedSpaceStream && !isFeedSpace,
    showSpaceMenuRoomInfo: inSharedSpaceStream,
    showSpaceMenuViewOnly: openReadableSpace && !isFeedSpace,
    showSpaceMenuArchive: openReadableSpace && (!isFeedSpace || hasArchivedInFeedSpace),
    showSpaceMenuTrash: openReadableSpace,
    showSpaceMenuHistory: openReadableSpace && !isFeedSpace,
    showSpaceMenuAiSession: openReadableSpace && !isFeedSpace && aiMcpEnabled && canOpenAiSession,
    showDayBadges: !isLocked && !isWithheld && !effectiveBoardView && !isTemplatesView && !inNewsroomPanel,
    allowAsWriteOrImportTarget: openReadableSpace && !isFeedSpace && canPost,
    defaultFeedReadFilter: 'unread',
  };
}
