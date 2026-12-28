import Foundation

/// Default view mode configured on a Feed Space (`vault.chat?.feed?.defaultMode`).
public enum FeedDefaultMode: String, Codable, Sendable, Hashable, CaseIterable {
    case forYou = "for-you"
    case latest = "latest"
}

/// Active Feed Newsroom view mode (`FeedNewsroom.tsx`).
public enum FeedNewsroomMode: String, Codable, Sendable, Hashable, CaseIterable {
    case forYou = "for-you"
    case stream = "stream"
    case briefing = "briefing"
    case highSignal = "high-signal"
    case visual = "visual"
    case explore = "explore"

    public var label: String {
        switch self {
        case .forYou: "For You"
        case .stream: "Latest"
        case .briefing: "Briefing & Trends"
        case .highSignal: "High Signal"
        case .visual: "Visual Wall"
        case .explore: "Explore"
        }
    }

    /// What it says when there are posts but none it shows.
    public var nothingFound: String? {
        switch self {
        case .highSignal: "No high-signal (4–5/5) posts yet. Enable Auto-digest in Space Settings to score incoming posts, or switch to For You."
        case .explore: "No fresh exploratory stories match right now. Digest more posts or switch back to For You."
        case .visual: "No photo or visual feed posts yet. Instagram, photo-bearing RSS posts, and visual-tagged items appear here."
        default: nil
        }
    }
}

/// Read-status filter for Feed Spaces and All Feeds (`spec/ui-visibility.json`).
public enum FeedReadFilter: String, Codable, Sendable, Hashable, CaseIterable {
    case unread = "unread"
    case read = "read"
    case all = "all"

    public var label: String {
        switch self {
        case .unread: "Unread"
        case .read: "Read"
        case .all: "All posts"
        }
    }
}

/// Canonical inputs for `resolveSpaceChromeVisibility(_:)`, matching `spec/ui-visibility.json`
/// and Web Desktop's `src/domain/uiVisibility.ts`.
public struct SpaceChromeInput: Sendable, Equatable, Hashable {
    public var hasSpace: Bool
    public var isFeedSpace: Bool
    public var isAllFeedsView: Bool
    public var isLocked: Bool
    public var isWithheld: Bool
    public var isArchivedView: Bool
    public var isTemplatesView: Bool
    public var isScheduleView: Bool
    public var isBoardView: Bool
    public var viewOnly: Bool
    public var canPost: Bool
    public var isAdmin: Bool
    public var isSharedSpace: Bool
    public var hasPinLock: Bool
    public var hasArchivedInFeedSpace: Bool
    public var feedDefaultMode: FeedDefaultMode
    public var newsroomMode: FeedNewsroomMode?
    public var aiMcpEnabled: Bool
    public var canOpenAiSession: Bool

    public init(
        hasSpace: Bool = true,
        isFeedSpace: Bool = false,
        isAllFeedsView: Bool = false,
        isLocked: Bool = false,
        isWithheld: Bool = false,
        isArchivedView: Bool = false,
        isTemplatesView: Bool = false,
        isScheduleView: Bool = false,
        isBoardView: Bool = false,
        viewOnly: Bool = false,
        canPost: Bool = true,
        isAdmin: Bool = true,
        isSharedSpace: Bool = false,
        hasPinLock: Bool = false,
        hasArchivedInFeedSpace: Bool = false,
        feedDefaultMode: FeedDefaultMode = .forYou,
        newsroomMode: FeedNewsroomMode? = nil,
        aiMcpEnabled: Bool = true,
        canOpenAiSession: Bool = true
    ) {
        self.hasSpace = hasSpace
        self.isFeedSpace = isFeedSpace
        self.isAllFeedsView = isAllFeedsView
        self.isLocked = isLocked
        self.isWithheld = isWithheld
        self.isArchivedView = isArchivedView
        self.isTemplatesView = isTemplatesView
        self.isScheduleView = isScheduleView
        self.isBoardView = isBoardView
        self.viewOnly = viewOnly
        self.canPost = canPost
        self.isAdmin = isAdmin
        self.isSharedSpace = isSharedSpace
        self.hasPinLock = hasPinLock
        self.hasArchivedInFeedSpace = hasArchivedInFeedSpace
        self.feedDefaultMode = feedDefaultMode
        self.newsroomMode = newsroomMode
        self.aiMcpEnabled = aiMcpEnabled
        self.canOpenAiSession = canOpenAiSession
    }
}

/// Canonical visibility output for every host-screen UI element, matching `spec/ui-visibility.json`
/// and Web Desktop's `src/domain/uiVisibility.ts`.
public struct SpaceChromeVisibility: Sendable, Equatable, Hashable {
    public let showFeedNewsroom: Bool
    public let showFeedFilterBar: Bool
    public let showGenericFilterBar: Bool
    public let showSortMenu: Bool
    public let showLayoutMenu: Bool
    public let showComposer: Bool
    public let showReadOnlyBar: Bool
    public let showHeaderRefreshFeedButton: Bool
    public let showHeaderFeedSettingsButton: Bool
    public let showHeaderCallButtons: Bool
    public let showHeaderAiSessionBadge: Bool
    public let showHeaderNotifyButton: Bool
    public let showHeaderLockButton: Bool
    public let showHeaderSpaceMenu: Bool
    public let showSpaceMenuSyncFeeds: Bool
    public let showSpaceMenuCalls: Bool
    public let showSpaceMenuNotify: Bool
    public let showSpaceMenuRoomInfo: Bool
    public let showSpaceMenuViewOnly: Bool
    public let showSpaceMenuArchive: Bool
    public let showSpaceMenuTrash: Bool
    public let showSpaceMenuHistory: Bool
    public let showSpaceMenuAiSession: Bool
    public let showDayBadges: Bool
    public let allowAsWriteOrImportTarget: Bool
    public let defaultFeedReadFilter: FeedReadFilter

    public init(
        showFeedNewsroom: Bool,
        showFeedFilterBar: Bool,
        showGenericFilterBar: Bool,
        showSortMenu: Bool,
        showLayoutMenu: Bool,
        showComposer: Bool,
        showReadOnlyBar: Bool,
        showHeaderRefreshFeedButton: Bool,
        showHeaderFeedSettingsButton: Bool,
        showHeaderCallButtons: Bool,
        showHeaderAiSessionBadge: Bool,
        showHeaderNotifyButton: Bool,
        showHeaderLockButton: Bool,
        showHeaderSpaceMenu: Bool,
        showSpaceMenuSyncFeeds: Bool,
        showSpaceMenuCalls: Bool,
        showSpaceMenuNotify: Bool,
        showSpaceMenuRoomInfo: Bool,
        showSpaceMenuViewOnly: Bool,
        showSpaceMenuArchive: Bool,
        showSpaceMenuTrash: Bool,
        showSpaceMenuHistory: Bool,
        showSpaceMenuAiSession: Bool,
        showDayBadges: Bool,
        allowAsWriteOrImportTarget: Bool,
        defaultFeedReadFilter: FeedReadFilter
    ) {
        self.showFeedNewsroom = showFeedNewsroom
        self.showFeedFilterBar = showFeedFilterBar
        self.showGenericFilterBar = showGenericFilterBar
        self.showSortMenu = showSortMenu
        self.showLayoutMenu = showLayoutMenu
        self.showComposer = showComposer
        self.showReadOnlyBar = showReadOnlyBar
        self.showHeaderRefreshFeedButton = showHeaderRefreshFeedButton
        self.showHeaderFeedSettingsButton = showHeaderFeedSettingsButton
        self.showHeaderCallButtons = showHeaderCallButtons
        self.showHeaderAiSessionBadge = showHeaderAiSessionBadge
        self.showHeaderNotifyButton = showHeaderNotifyButton
        self.showHeaderLockButton = showHeaderLockButton
        self.showHeaderSpaceMenu = showHeaderSpaceMenu
        self.showSpaceMenuSyncFeeds = showSpaceMenuSyncFeeds
        self.showSpaceMenuCalls = showSpaceMenuCalls
        self.showSpaceMenuNotify = showSpaceMenuNotify
        self.showSpaceMenuRoomInfo = showSpaceMenuRoomInfo
        self.showSpaceMenuViewOnly = showSpaceMenuViewOnly
        self.showSpaceMenuArchive = showSpaceMenuArchive
        self.showSpaceMenuTrash = showSpaceMenuTrash
        self.showSpaceMenuHistory = showSpaceMenuHistory
        self.showSpaceMenuAiSession = showSpaceMenuAiSession
        self.showDayBadges = showDayBadges
        self.allowAsWriteOrImportTarget = allowAsWriteOrImportTarget
        self.defaultFeedReadFilter = defaultFeedReadFilter
    }
}

/// Resolves the canonical host-screen chrome visibility from `spec/ui-visibility.json`.
/// Every Apple host screen (`JournalView`, `SpaceMenuButton`, target vault pickers) derives its
/// chrome directly from this function so Web Desktop, Android, and Apple never diverge.
public func resolveSpaceChromeVisibility(_ input: SpaceChromeInput = SpaceChromeInput()) -> SpaceChromeVisibility {
    let openReadableSpace = input.hasSpace && !input.isLocked && !input.isWithheld
    let inFeedSpace =
        input.isFeedSpace &&
        openReadableSpace &&
        !input.isArchivedView &&
        !input.isTemplatesView &&
        !input.isScheduleView
    let showFeedNewsroom = !input.isLocked && !input.isWithheld && (input.isAllFeedsView || inFeedSpace)
    let effectiveNewsroomMode: FeedNewsroomMode =
        input.newsroomMode ?? (inFeedSpace && input.feedDefaultMode == .latest ? .stream : .forYou)
    let inNewsroomPanel = showFeedNewsroom && effectiveNewsroomMode != .stream
    let inSpaceStream = openReadableSpace && !input.isArchivedView && !input.isTemplatesView
    let inSharedSpaceStream = inSpaceStream && input.isSharedSpace

    // Feed Spaces always open in Newsroom/Feed view even if a stale board parameter is present.
    let effectiveBoardView =
        input.isBoardView &&
        !inFeedSpace &&
        !input.isLocked &&
        !input.isWithheld &&
        !input.isTemplatesView &&
        !showFeedNewsroom

    let hideComposer = input.isArchivedView || input.isAllFeedsView || input.isFeedSpace || input.isTemplatesView
    let canRenderNormalDock =
        !input.isLocked &&
        !input.isWithheld &&
        !effectiveBoardView &&
        !input.isTemplatesView &&
        !showFeedNewsroom &&
        !hideComposer

    let showGenericFilterBar = !input.isLocked && !input.isWithheld && !showFeedNewsroom
    let showSortMenu = showGenericFilterBar && !input.isBoardView
    let showLayoutMenu = showGenericFilterBar && !input.isScheduleView && !input.isAllFeedsView

    let showComposer = canRenderNormalDock && !input.viewOnly && (!input.hasSpace || input.canPost)
    let showReadOnlyBar = canRenderNormalDock && !input.viewOnly && input.hasSpace && !input.canPost

    let showHeaderRefreshFeedButton = showFeedNewsroom
    let showHeaderFeedSettingsButton = input.isAllFeedsView && !input.hasSpace && !input.viewOnly
    let showHeaderCallButtons = inSpaceStream && !input.isFeedSpace
    let showHeaderAiSessionBadge = inSpaceStream && !input.isFeedSpace
    let showHeaderNotifyButton = inSharedSpaceStream && !input.isFeedSpace
    let showHeaderLockButton = openReadableSpace && input.hasPinLock
    let showHeaderSpaceMenu = openReadableSpace

    let showSpaceMenuSyncFeeds = inFeedSpace && !input.viewOnly && input.isAdmin
    let showSpaceMenuCalls = showHeaderCallButtons
    let showSpaceMenuNotify = inSharedSpaceStream && !input.isFeedSpace
    let showSpaceMenuRoomInfo = inSharedSpaceStream
    let showSpaceMenuViewOnly = openReadableSpace && !input.isFeedSpace
    let showSpaceMenuArchive = openReadableSpace && (!input.isFeedSpace || input.hasArchivedInFeedSpace)
    let showSpaceMenuTrash = openReadableSpace
    let showSpaceMenuHistory = openReadableSpace && !input.isFeedSpace
    let showSpaceMenuAiSession = openReadableSpace && !input.isFeedSpace && input.aiMcpEnabled && input.canOpenAiSession

    let showDayBadges =
        !input.isLocked &&
        !input.isWithheld &&
        !effectiveBoardView &&
        !input.isTemplatesView &&
        !inNewsroomPanel

    let allowAsWriteOrImportTarget = openReadableSpace && !input.isFeedSpace && input.canPost

    return SpaceChromeVisibility(
        showFeedNewsroom: showFeedNewsroom,
        showFeedFilterBar: showFeedNewsroom,
        showGenericFilterBar: showGenericFilterBar,
        showSortMenu: showSortMenu,
        showLayoutMenu: showLayoutMenu,
        showComposer: showComposer,
        showReadOnlyBar: showReadOnlyBar,
        showHeaderRefreshFeedButton: showHeaderRefreshFeedButton,
        showHeaderFeedSettingsButton: showHeaderFeedSettingsButton,
        showHeaderCallButtons: showHeaderCallButtons,
        showHeaderAiSessionBadge: showHeaderAiSessionBadge,
        showHeaderNotifyButton: showHeaderNotifyButton,
        showHeaderLockButton: showHeaderLockButton,
        showHeaderSpaceMenu: showHeaderSpaceMenu,
        showSpaceMenuSyncFeeds: showSpaceMenuSyncFeeds,
        showSpaceMenuCalls: showSpaceMenuCalls,
        showSpaceMenuNotify: showSpaceMenuNotify,
        showSpaceMenuRoomInfo: showSpaceMenuRoomInfo,
        showSpaceMenuViewOnly: showSpaceMenuViewOnly,
        showSpaceMenuArchive: showSpaceMenuArchive,
        showSpaceMenuTrash: showSpaceMenuTrash,
        showSpaceMenuHistory: showSpaceMenuHistory,
        showSpaceMenuAiSession: showSpaceMenuAiSession,
        showDayBadges: showDayBadges,
        allowAsWriteOrImportTarget: allowAsWriteOrImportTarget,
        defaultFeedReadFilter: .unread
    )
}

/// Returns whether `vault` may appear as a write, move, forward, share, or import destination
/// per `spec/ui-visibility.json` (`allowAsWriteOrImportTarget`).
public func isWriteOrImportTarget(_ vault: Vault, lockedVaults: Set<String>) -> Bool {
    resolveSpaceChromeVisibility(
        SpaceChromeInput(
            hasSpace: true,
            isFeedSpace: vault.isFeedSpace,
            isLocked: lockedVaults.contains(vault.id),
            isWithheld: vault.isWithheld,
            canPost: vault.canPost
        )
    ).allowAsWriteOrImportTarget
}
