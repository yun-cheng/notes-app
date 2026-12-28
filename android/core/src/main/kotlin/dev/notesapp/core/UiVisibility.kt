package dev.notesapp.core

/**
 * Pure, cross-platform host-screen chrome & visibility rules aligned to Web Desktop (`spec/ui-visibility.json`).
 *
 * Centralizing these predicates prevents Android views from leaving irrelevant host controls
 * (note composer, readonly bar, generic filter/sort/layout bar, call/AI/notify/view-only/archive/history actions)
 * enabled inside specialized spaces such as Feed Spaces, All Feeds, locked spaces, or withheld spaces.
 */
enum class FeedDefaultMode(val wire: String) {
    FOR_YOU("for-you"),
    LATEST("latest"),
    ;

    companion object {
        fun fromWire(raw: String?): FeedDefaultMode =
            if (raw == "latest") LATEST else FOR_YOU
    }
}

enum class FeedNewsroomMode(val wire: String, val label: String) {
    FOR_YOU("for-you", "For You"),
    STREAM("stream", "Latest"),
    BRIEFING("briefing", "Briefing & Trends"),
    HIGH_SIGNAL("high-signal", "High Signal"),
    VISUAL("visual", "Visual Wall"),
    EXPLORE("explore", "Explore"),
    ;

    /** What it says when there are posts but none it shows. */
    val nothingFound: String?
        get() = when (this) {
            HIGH_SIGNAL -> "No high-signal (4–5/5) posts yet. Enable Auto-digest in Space Settings to score incoming posts, or switch to For You."
            EXPLORE -> "No fresh exploratory stories match right now. Digest more posts or switch back to For You."
            VISUAL -> "No photo or visual feed posts yet. Instagram, photo-bearing RSS posts, and visual-tagged items appear here."
            else -> null
        }

    companion object {
        fun fromWire(raw: String?): FeedNewsroomMode? = when (raw) {
            "for-you" -> FOR_YOU
            "briefing" -> BRIEFING
            "high-signal" -> HIGH_SIGNAL
            "visual" -> VISUAL
            "explore" -> EXPLORE
            "stream" -> STREAM
            else -> null
        }
    }
}

enum class FeedReadFilter(val wire: String, val label: String) {
    UNREAD("unread", "Unread"),
    READ("read", "Read"),
    ALL("all", "All posts"),
    ;

    companion object {
        fun fromWire(raw: String?): FeedReadFilter = when (raw) {
            "read" -> READ
            "all" -> ALL
            else -> UNREAD
        }
    }
}

data class SpaceChromeInput(
    val hasSpace: Boolean = true,
    val isFeedSpace: Boolean = false,
    val isAllFeedsView: Boolean = false,
    val isLocked: Boolean = false,
    val isWithheld: Boolean = false,
    val isArchivedView: Boolean = false,
    val isTemplatesView: Boolean = false,
    val isScheduleView: Boolean = false,
    val isBoardView: Boolean = false,
    val viewOnly: Boolean = false,
    val canPost: Boolean = true,
    val isAdmin: Boolean = true,
    val isSharedSpace: Boolean = false,
    val hasPinLock: Boolean = false,
    val hasArchivedInFeedSpace: Boolean = false,
    val feedDefaultMode: FeedDefaultMode = FeedDefaultMode.FOR_YOU,
    val newsroomMode: FeedNewsroomMode? = null,
    val aiMcpEnabled: Boolean = true,
    val canOpenAiSession: Boolean = true,
)

data class SpaceChromeVisibility(
    val showFeedNewsroom: Boolean,
    val showFeedFilterBar: Boolean,
    val showGenericFilterBar: Boolean,
    val showSortMenu: Boolean,
    val showLayoutMenu: Boolean,
    val showComposer: Boolean,
    val showReadOnlyBar: Boolean,
    val showHeaderRefreshFeedButton: Boolean,
    val showHeaderFeedSettingsButton: Boolean,
    val showHeaderCallButtons: Boolean,
    val showHeaderAiSessionBadge: Boolean,
    val showHeaderNotifyButton: Boolean,
    val showHeaderLockButton: Boolean,
    val showHeaderSpaceMenu: Boolean,
    val showSpaceMenuSyncFeeds: Boolean,
    val showSpaceMenuCalls: Boolean,
    val showSpaceMenuNotify: Boolean,
    val showSpaceMenuRoomInfo: Boolean,
    val showSpaceMenuViewOnly: Boolean,
    val showSpaceMenuArchive: Boolean,
    val showSpaceMenuTrash: Boolean,
    val showSpaceMenuHistory: Boolean,
    val showSpaceMenuAiSession: Boolean,
    val showDayBadges: Boolean,
    val allowAsWriteOrImportTarget: Boolean,
    val defaultFeedReadFilter: FeedReadFilter,
)

fun resolveSpaceChromeVisibility(input: SpaceChromeInput = SpaceChromeInput()): SpaceChromeVisibility {
    val openReadableSpace = input.hasSpace && !input.isLocked && !input.isWithheld
    val inFeedSpace = input.isFeedSpace && openReadableSpace && !input.isArchivedView && !input.isTemplatesView && !input.isScheduleView
    val showFeedNewsroom = !input.isLocked && !input.isWithheld && (input.isAllFeedsView || inFeedSpace)
    val effectiveNewsroomMode = input.newsroomMode
        ?: if (inFeedSpace && input.feedDefaultMode == FeedDefaultMode.LATEST) FeedNewsroomMode.STREAM else FeedNewsroomMode.FOR_YOU
    val inNewsroomPanel = showFeedNewsroom && effectiveNewsroomMode != FeedNewsroomMode.STREAM
    val inSpaceStream = openReadableSpace && !input.isArchivedView && !input.isTemplatesView
    val inSharedSpaceStream = inSpaceStream && input.isSharedSpace
    val effectiveBoardView = input.isBoardView && !inFeedSpace && !input.isLocked && !input.isWithheld && !input.isTemplatesView && !showFeedNewsroom
    val hideComposer = input.isArchivedView || input.isAllFeedsView || input.isFeedSpace || input.isTemplatesView
    val canRenderNormalDock = !input.isLocked && !input.isWithheld && !effectiveBoardView && !input.isTemplatesView && !showFeedNewsroom && !hideComposer

    val showGenericFilterBar = !input.isLocked && !input.isWithheld && !showFeedNewsroom

    return SpaceChromeVisibility(
        showFeedNewsroom = showFeedNewsroom,
        showFeedFilterBar = showFeedNewsroom,
        showGenericFilterBar = showGenericFilterBar,
        showSortMenu = showGenericFilterBar && !input.isBoardView,
        showLayoutMenu = showGenericFilterBar && !input.isScheduleView && !input.isAllFeedsView,
        showComposer = canRenderNormalDock && !input.viewOnly && (!input.hasSpace || input.canPost),
        showReadOnlyBar = canRenderNormalDock && !input.viewOnly && input.hasSpace && !input.canPost,
        showHeaderRefreshFeedButton = showFeedNewsroom,
        showHeaderFeedSettingsButton = input.isAllFeedsView && !input.hasSpace && !input.viewOnly,
        showHeaderCallButtons = inSpaceStream && !input.isFeedSpace,
        showHeaderAiSessionBadge = inSpaceStream && !input.isFeedSpace,
        showHeaderNotifyButton = inSharedSpaceStream && !input.isFeedSpace,
        showHeaderLockButton = openReadableSpace && input.hasPinLock,
        showHeaderSpaceMenu = openReadableSpace,
        showSpaceMenuSyncFeeds = inFeedSpace && !input.viewOnly && input.isAdmin,
        showSpaceMenuCalls = inSpaceStream && !input.isFeedSpace,
        showSpaceMenuNotify = inSharedSpaceStream && !input.isFeedSpace,
        showSpaceMenuRoomInfo = inSharedSpaceStream,
        showSpaceMenuViewOnly = openReadableSpace && !input.isFeedSpace,
        showSpaceMenuArchive = openReadableSpace && (!input.isFeedSpace || input.hasArchivedInFeedSpace),
        showSpaceMenuTrash = openReadableSpace,
        showSpaceMenuHistory = openReadableSpace && !input.isFeedSpace,
        showSpaceMenuAiSession = openReadableSpace && !input.isFeedSpace && input.aiMcpEnabled && input.canOpenAiSession,
        showDayBadges = !input.isLocked && !input.isWithheld && !effectiveBoardView && !input.isTemplatesView && !inNewsroomPanel,
        allowAsWriteOrImportTarget = openReadableSpace && !input.isFeedSpace && input.canPost,
        defaultFeedReadFilter = FeedReadFilter.UNREAD,
    )
}

/** Whether this vault may be offered as a write, move, forward, share, or import destination. */
fun Vault.isWritableTarget(lockedVaults: Set<String>): Boolean =
    resolveSpaceChromeVisibility(
        SpaceChromeInput(
            hasSpace = true,
            isFeedSpace = isFeedSpace,
            isLocked = id in lockedVaults,
            isWithheld = isWithheld,
            canPost = canPost,
        ),
    ).allowAsWriteOrImportTarget
