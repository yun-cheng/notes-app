package dev.notesapp.app

import androidx.activity.compose.BackHandler
import androidx.compose.material.icons.automirrored.outlined.List
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.FileCopy
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import androidx.lifecycle.repeatOnLifecycle
import dev.notesapp.core.Board
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.FeatureFlags
import dev.notesapp.core.FeedCategoryPick
import dev.notesapp.core.FeedDefaultMode
import dev.notesapp.core.FeedDigest
import dev.notesapp.core.FeedFilterRules
import dev.notesapp.core.FeedGenderFilter
import dev.notesapp.core.FeedLabelTrend
import dev.notesapp.core.FeedNewsroomMode
import dev.notesapp.core.FeedReadFilter
import dev.notesapp.core.FeedTimeRange
import dev.notesapp.core.MediaEntry
import dev.notesapp.core.MediaEntry.StreamUnit
import dev.notesapp.core.FeedStories
import dev.notesapp.core.FeedStory
import dev.notesapp.core.RankedFeedItem
import dev.notesapp.core.SpaceChromeInput
import dev.notesapp.core.SpaceEvents
import dev.notesapp.core.SpacePresence
import dev.notesapp.core.SpacePresenceResponse
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.StreamItem
import dev.notesapp.core.StreamLabels
import dev.notesapp.core.UnreadDivider
import dev.notesapp.core.VaultSeen
import dev.notesapp.core.aiSession
import dev.notesapp.core.canOpenTempAi
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.resolveSpaceChromeVisibility
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import androidx.compose.material.icons.outlined.Check
import kotlin.math.abs

private const val PAGE_SIZE = 150
private const val SCROLL_TO_FOOT_PX = 100_000f
private const val BUBBLE_GROUP_WINDOW_MS = 5 * 60_000L

private suspend fun androidx.compose.foundation.lazy.LazyListState.scrollToFoot(rowCount: Int) {
    if (rowCount <= 0) return
    scrollToItem(rowCount - 1)
    scrollBy(SCROLL_TO_FOOT_PX)
}

/**
 * The journal: every note and todo as compact bubbles like a chat, under day badges, with a box to write the next one,
 * as the web app's `journal.tsx`. A filter row narrows it; the sidebar narrows it to a tag or a vault.
 */
@OptIn(ExperimentalFoundationApi::class, androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
fun JournalView(initial: StreamFilter, openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    var filter by remember(initial) { mutableStateOf(initial) }
    var searching by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var shown by remember(filter) { mutableIntStateOf(PAGE_SIZE) }
    var picked by remember { mutableStateOf(setOf<String>()) }
    var pickDates by remember { mutableStateOf<String?>(null) }
    val setFilter: (StreamFilter) -> Unit = { f ->
        filter = f
        model.page = Page.Journal(f)
    }

    val f = filter
    val fVaultId = f.vaultId
    val fTagId = f.tagId
    val fStatus = f.status
    val fWhen = f.`when`
    val fBoard = f.board
    val currentVault = fVaultId?.let { model.vault(it) }
    val locked = currentVault?.takeIf { it.id in model.lockedVaults }
    val lockedDisplay = locked?.resolveLockedDisplay(true)
    val title = when {
        f.archived -> if (fVaultId != null && !f.across) {
            val n = lockedDisplay?.name ?: (currentVault?.name ?: "Space")
            if (locked != null) n else "$n · Archive"
        } else "Archive"
        f.template -> "Templates"
        f.feeds && fVaultId == null -> "Feeds"
        f.reminder && fVaultId == null -> "Reminders"
        fVaultId != null -> lockedDisplay?.name ?: (currentVault?.name ?: "Space")
        fTagId != null -> model.card(fTagId)?.displayTitle ?: "Tag"
        // A view across spaces is named by what it shows: Due today, Waiting, a day.
        fStatus != null -> StreamLabels.status[fStatus] ?: "Todos"
        fWhen != null -> StreamLabels.`when`(fWhen, model.today)
        else -> "Journal"
    }
    // On a phone a space fills the screen with a back arrow to the list of spaces.
    val space = openDrawer != null && filter.vaultId != null
    val folderScope = model.folderScope
    // Worked out again only when the cards, the filter or the day change, not on every redraw (a pick, a keystroke).
    // Until every card is read, the newest few hundred (`AppModel.preview`); what needs them all waits for the rest.
    val partial = !model.loaded
    val scheduleView = filter.reminder
    LaunchedEffect(scheduleView) {
        if (scheduleView) model.entryReminders.refresh()
    }
    val needle = if (searching) query.trim().lowercase() else ""
    val visibleScheduled = remember(
        scheduleView,
        model.entryReminders.scheduled,
        filter,
        folderScope,
        model.today,
        model.sharedInto,
        model.vaults,
        model.lockedVaults,
        needle,
    ) {
        if (!scheduleView) emptyList()
        else {
            val scoped = model.scoped(filter)
            val allowed = if (scoped.vaultId == null) scoped.vaultIds else null
            val needsFilter = scoped.has != null || scoped.`when` != null || scoped.tagId != null || needle.isNotEmpty()
            val matchCard = if (needsFilter) {
                Stream.matcher(
                    scoped.copy(`when` = null, reminder = false),
                    model.today,
                    model.sharedInto,
                )
            } else null
            val schedRange = scoped.`when`?.let { dev.notesapp.core.EntryReminders.whenRangeForScheduled(it, model.today) }
            val out = model.entryReminders.scheduled.filter { s ->
                if (scoped.vaultId != null && s.vaultId != scoped.vaultId) return@filter false
                if (scoped.vaultId == null && allowed != null && s.vaultId !in allowed) return@filter false
                val sv = model.vault(s.vaultId)
                if (sv != null && sv.hidden && sv.id in model.lockedVaults) return@filter false
                if (needsFilter) {
                    val decoded = dev.notesapp.core.EntryReminders.decodeScheduledCard(
                        model.repo.keyring,
                        s,
                        s.vaultId in model.lockedVaults,
                    ) ?: return@filter false
                    if (matchCard != null && !matchCard(decoded, null)) return@filter false
                    if (schedRange != null) {
                        val d = DateKey.ofMillis(s.sendAt)
                        if (d < schedRange.first || d > schedRange.second) return@filter false
                    }
                    if (needle.isNotEmpty() && !dev.notesapp.core.EntryReminders.searchableText(decoded).contains(needle)) {
                        return@filter false
                    }
                }
                true
            }
            if (filter.sort == StreamFilter.Sort.Newest) out.reversed() else out
        }
    }
    val openVault = filter.vaultId?.let { model.vault(it) }
    val openReadableVault = openVault?.takeIf { it.id !in model.lockedVaults && !it.isWithheld }
    val openReadableId = openReadableVault?.id
    val isAllFeedsView = filter.feeds
    val isFeedSpace = openReadableVault?.isFeedSpace == true && !filter.archived && !filter.template && !filter.reminder
    val feedSettings = openReadableVault?.chat?.feed
    val feedCalmMode = feedSettings?.calmMode == true
    val feedInteractRev = FeedInteractionsStore.version

    // Feed Space Wave B + visibility contract state: view, board, read status (`Unread` default), time, topic, gender, pinned, saved, sensitive.
    val defaultFeedMode = if (isFeedSpace && feedSettings?.defaultMode == "latest") FeedNewsroomMode.STREAM else FeedNewsroomMode.FOR_YOU
    val feedScopeKey = if (isAllFeedsView) "all-feeds" else (openReadableId ?: "none")
    // What this feed was narrowed to when it was last on screen.
    val keptFilters = remember(openReadableId, isAllFeedsView, model.accountId) { model.feedFilters.of(feedScopeKey) }
    var feedMode by remember(openReadableId, isAllFeedsView, model.accountId, defaultFeedMode) { mutableStateOf(keptFilters.mode ?: defaultFeedMode) }
    val hasArchivedInFeedSpace = remember(openReadableId, openReadableVault?.isFeedSpace, model.shown) {
        openReadableVault?.isFeedSpace == true && openReadableId != null && model.shown.live.any { it.isEntry && it.archived && it.vaultId == openReadableId }
    }
    val chrome = resolveSpaceChromeVisibility(
        SpaceChromeInput(
            hasSpace = openVault != null,
            isFeedSpace = openVault?.isFeedSpace == true,
            isAllFeedsView = isAllFeedsView,
            isLocked = locked != null,
            isWithheld = openVault?.isWithheld == true,
            isArchivedView = filter.archived,
            isTemplatesView = filter.template,
            isScheduleView = scheduleView,
            isBoardView = fBoard != null,
            viewOnly = model.viewOnly,
            canPost = openVault == null || openVault.canPost,
            isAdmin = openVault?.isAdmin == true,
            isSharedSpace = (openVault?.members ?: 1) > 1,
            hasPinLock = openVault?.isPrivate == true,
            hasArchivedInFeedSpace = hasArchivedInFeedSpace,
            feedDefaultMode = FeedDefaultMode.fromWire(feedSettings?.defaultMode),
            newsroomMode = feedMode.takeIf { isFeedSpace || isAllFeedsView },
            aiMcpEnabled = model.isFeatureEnabled(FeatureFlags.AI_MCP),
            canOpenAiSession = openReadableVault?.let { it.aiSession() != null || it.canOpenTempAi } == true,
        ),
    )
    val inFeedView = chrome.showFeedNewsroom
    // Feed views always read top-to-bottom newest-first even if navigated with default `StreamFilter(vaultId = ...)`.
    val effectiveSort = if (inFeedView) StreamFilter.Sort.Newest else filter.sort
    val effectiveBoard = if (inFeedView) null else filter.board
    val effectiveFilter = remember(filter, effectiveSort) {
        if (filter.sort == effectiveSort) filter else filter.copy(sort = effectiveSort)
    }

    var expiryTick by remember(filter.vaultId) { androidx.compose.runtime.mutableLongStateOf(System.currentTimeMillis()) }
    val rawBaseAll = remember(model.shown, effectiveFilter, folderScope, model.today, model.sharedInto, model.entryReminders.reminders, model.lockedVaults) {
        if (effectiveFilter.reminder) {
            val scoped = model.scoped(effectiveFilter)
            val allowed = if (scoped.vaultId == null) scoped.vaultIds else null
            val remIds = HashSet<String>()
            for (r in model.entryReminders.reminders) {
                if (scoped.vaultId != null && r.vaultId != scoped.vaultId) continue
                if (scoped.vaultId == null && allowed != null && r.vaultId !in allowed) continue
                val rv = model.vault(r.vaultId)
                if (rv != null && rv.hidden && rv.id in model.lockedVaults) continue
                remIds.add(r.cardId)
            }
            val remFilter = scoped.copy(reminder = false)
            Stream.items(model.shown, remFilter, model.today, model.sharedInto).filter { it.card.id in remIds }
        } else {
            Stream.items(model.shown, model.scoped(effectiveFilter), model.today, model.sharedInto)
        }
    }
    val vaultById = remember(model.vaults) { model.vaults.associateBy { it.id } }
    val nextExpiryAt = remember(rawBaseAll, vaultById, expiryTick) {
        rawBaseAll.mapNotNull { it.card.effectiveExpiresAt(vaultById[it.card.vaultId]?.chat) }
            .filter { it > expiryTick }
            .minOrNull()
    }
    LaunchedEffect(nextExpiryAt) {
        val target = nextExpiryAt ?: return@LaunchedEffect
        val waitMs = (target - System.currentTimeMillis()).coerceAtLeast(50L)
        kotlinx.coroutines.delay(waitMs)
        expiryTick = System.currentTimeMillis()
        model.pruneExpiredDisappearingIfDue()
    }
    val baseAll = remember(rawBaseAll, vaultById, expiryTick) {
        val now = System.currentTimeMillis()
        rawBaseAll.filterNot { it.card.isExpired(vaultById[it.card.vaultId]?.chat, now) }
    }
    var selectedSourceKey by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.source) }
    var readFilter by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.read ?: chrome.defaultFeedReadFilter) }
    val sessionReadSnapshot = remember(feedScopeKey, model.accountId, model.feedSessionReadVersion, inFeedView) {
        if (inFeedView) model.feedSessionReadSnapshot(feedScopeKey) else emptySet()
    }
    var timeRange by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.time) }
    var timeTick by remember(openReadableId, isAllFeedsView, model.accountId) { androidx.compose.runtime.mutableLongStateOf(System.currentTimeMillis()) }
    var selectedTopic by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf<String?>(null) }
    var genderFilter by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.gender) }
    var pinnedOnly by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.pinnedOnly) }
    var savedOnly by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.savedOnly) }
    var showSensitive by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(false) }
    var readSort by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.readSort) }
    var latestSort by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.latestSort) }
    // All feeds, across spaces, are always newest first.
    val sortsLatest = isFeedSpace && !isAllFeedsView && feedMode == FeedNewsroomMode.STREAM
    // Read posts go by when they were read and saved ones by when they were saved, or by rank: in Latest too.
    val hasReadSort = inFeedView && (savedOnly || readFilter == FeedReadFilter.READ)
    var showNewsroomSheet by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(false) }
    /** The morning briefing is the last 24 hours', on every topic. */
    var morningBriefing by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(false) }
    val feedTopState = remember(openReadableId, isAllFeedsView, model.accountId) { FeedTopCardsState() }
    var refreshingFeed by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(false) }
    var syncingFeeds by remember(openReadableId, model.accountId) { mutableStateOf(false) }
    var feedRefreshSeq by remember(openReadableId, isAllFeedsView, model.accountId) { mutableIntStateOf(0) }
    /** Counts the times a refresh ranked the feed, each of which starts it at the top. */
    var feedRankedSeq by remember(openReadableId, isAllFeedsView, model.accountId) { mutableIntStateOf(0) }
    val readingOnSlack = with(LocalDensity.current) { 40.dp.toPx() }
    val feedReadingOn = remember(openReadableId, isAllFeedsView, model.accountId) { FeedReadingOn(readingOnSlack) }
    // Picked on a post.
    var pickedCategory by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf(keptFilters.category) }
    var pickedTag by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf<String?>(null) }
    if (inFeedView) {
        val now = FeedFilters(
            mode = feedMode.takeIf { it != defaultFeedMode },
            read = readFilter.takeIf { it != chrome.defaultFeedReadFilter },
            source = selectedSourceKey, category = pickedCategory, time = timeRange, gender = genderFilter,
            pinnedOnly = pinnedOnly, savedOnly = savedOnly, readSort = readSort, latestSort = latestSort,
        )
        LaunchedEffect(feedScopeKey, model.accountId, now) { model.feedFilters.keep(feedScopeKey, now) }
    }
    var peekedMuffled by remember(openReadableId, isAllFeedsView, model.accountId) { mutableStateOf<Set<String>>(emptySet()) }
    val feedActionScope = rememberCoroutineScope()

    // Keep active time-filtered cutoffs fresh with a lightweight 60s tick (matching Web #153).
    LaunchedEffect(inFeedView, timeRange) {
        if (!inFeedView || timeRange == FeedTimeRange.ALL) return@LaunchedEffect
        timeTick = System.currentTimeMillis()
        while (true) {
            kotlinx.coroutines.delay(60_000L)
            timeTick = System.currentTimeMillis()
        }
    }

    val openFeedVaultSettings = remember(inFeedView, feedSettings, vaultById, model.lockedVaults) {
        if (!inFeedView) emptyList()
        else if (feedSettings != null) listOf(feedSettings)
        else vaultById.values.mapNotNull { v ->
            if (v.isFeedSpace && v.id !in model.lockedVaults && !v.isWithheld) v.chat?.feed else null
        }
    }
    fun isSourceKeySensitiveInView(sourceKey: String?): Boolean {
        if (sourceKey.isNullOrBlank()) return false
        return openFeedVaultSettings.any { dev.notesapp.core.SpaceFeedSettings.isFeedSourceKeySensitive(sourceKey, it) }
    }

    // Over all feeds a whole site is picked, never one board.
    val isSelectedSourceSensitive = inFeedView && !isAllFeedsView && isSourceKeySensitiveInView(selectedSourceKey)
    val effectiveShowSensitive = showSensitive || isSelectedSourceSensitive
    val hideSensitiveChip = isSelectedSourceSensitive

    val feedCanInteractEarly = inFeedView && !model.viewOnly && (
        (openReadableId != null && model.mayUseFeedAi(openReadableId)) ||
            (isAllFeedsView && vaultById.values.any { it.isFeedSpace && model.mayUseFeedAi(it.id) })
        )
    // Over all feeds, unlocking one brings its posts in, whose summaries are asked for then.
    val feedPrivateSpaces = if (isAllFeedsView) model.unlockedPrivateFeeds else emptyList()
    if (isAllFeedsView) {
        // The topic picked may be from one that has just been locked.
        val readableFeeds = vaultById.values.filter { it.isFeedSpace && !it.isWithheld && it.id !in model.lockedVaults }.mapTo(HashSet()) { it.id }
        var feedsBefore by remember { mutableStateOf<Set<String>>(readableFeeds) }
        LaunchedEffect(readableFeeds) {
            if (!readableFeeds.containsAll(feedsBefore)) {
                selectedTopic = null
                pickedTag = null
                pickedCategory = null
            }
            feedsBefore = readableFeeds
        }
    }
    val feedAutoSummarizeRev = FeedAutoSummarizeCache.version
    val feedSpaceSummaryLang = feedSettings?.summaryLang
    val feedProfileLang = remember(feedAutoSummarizeRev, feedInteractRev, model.accountId, feedCanInteractEarly) {
        if (!feedCanInteractEarly) null
        else {
            FeedAutoSummarizeCache.peekPrefs(model.accountId)?.lang?.takeIf { it.isNotBlank() }
                ?: FeedInteractionsStore.profileOf(model.accountId).lang.trim().takeIf { it.isNotBlank() }
        }
    }

    suspend fun loadSummaries(force: Boolean = false, keepsOrder: () -> Boolean = { false }) {
        if (!inFeedView || !feedCanInteractEarly) return
        FeedInteractionsStore.ensureHydrated(
            accountId = model.accountId,
            api = model.api,
            vaultId = openReadableId,
            spaceSummaryLang = feedSpaceSummaryLang,
            force = force,
            vaultIdOfCard = { cid -> model.index.byId[cid]?.vaultId ?: model.index.lockedCards[cid] },
            isVaultAllowed = model::mayUseFeedAi,
            mayPersist = model::mayKeepFeedAi,
            privateSpaces = { model.unlockedPrivateFeeds },
            keepsOrder = keepsOrder,
        )
    }
    LaunchedEffect(openReadableId, isAllFeedsView, model.accountId, inFeedView, model.viewOnly, feedCanInteractEarly, feedProfileLang, feedSpaceSummaryLang, feedPrivateSpaces) {
        loadSummaries()
    }

    var searchHits by remember { mutableStateOf<Set<String>?>(null) }
    LaunchedEffect(searching, query, model.index, model.photoVision, model.readyPhotoText, model.vaults, inFeedView, effectiveShowSensitive) {
        searchHits = if (searching && query.isNotBlank()) {
            model.searchAsync(query, includeSensitiveFeed = inFeedView && effectiveShowSensitive).mapTo(HashSet()) { it.card.id }
        } else null
    }
    val activeHits = if (searching && query.isNotBlank()) searchHits else null
    var all = remember(baseAll, activeHits, model.shown.stackOf) {
        if (activeHits != null) baseAll.filter { it.card.id in activeHits } else Stream.foldStacks(baseAll, model.shown.stackOf)
    }
    // Whether the stream reads like a chat, newest at the bottom.
    val chat = effectiveSort == StreamFilter.Sort.Written || effectiveSort == StreamFilter.Sort.Edited
    val chatRoom = effectiveSort == StreamFilter.Sort.Written && filter.board == null && openVault != null && openVault.isChatSpace && !openVault.isSavedMessages
    val oneOnOne = remember(openVault, model.shown, model.accountId) { openVault?.let { model.isOneOnOne(it) } == true }
    val liveSharedVault = filter.vaultId?.takeIf { it !in model.lockedVaults }?.let { model.vault(it) }?.takeIf { (it.members ?: 1) > 1 && it.withheld != true }
    LaunchedEffect(liveSharedVault?.id, liveSharedVault?.members, liveSharedVault?.name) {
        val vid = liveSharedVault?.id ?: return@LaunchedEffect
        model.loadSpaceEvents(vid)
    }
    val spaceEvents = if (liveSharedVault != null && effectiveSort == StreamFilter.Sort.Written && !filter.archived && !filter.template && !filter.isNarrowed && !searching) {
        model.spaceEventsCache[liveSharedVault.id].orEmpty()
    } else emptyList()
    if (spaceEvents.isNotEmpty()) {
        all = remember(all, spaceEvents, model.accountId) { SpaceEvents.withEvents(all, spaceEvents, model.accountId) }
    }
    var highlightedEntry by remember { mutableStateOf<String?>(null) }
    var showNotify by remember { mutableStateOf(false) }
    var showRoomInfo by remember { mutableStateOf(false) }
    var showRoomSettings by remember { mutableStateOf(false) }
    var pinnedIndex by remember(filter.vaultId) { mutableIntStateOf(0) }
    var showAllPinned by remember { mutableStateOf(false) }
    val pinnedEntries = remember(filter.vaultId, filter.archived, filter.template, effectiveBoard, model.shown, model.lockedVaults, model.sharedInto, vaultById, expiryTick, isFeedSpace, effectiveShowSensitive, feedSettings) {
        val vid = filter.vaultId
        val now = System.currentTimeMillis()
        if (vid == null || vid in model.lockedVaults || filter.archived || filter.template || effectiveBoard != null) emptyList()
        else model.shown.live
            .filter {
                val homeFeedSettings = vaultById[it.vaultId]?.chat?.feed
                val sensitive = it.feed != null && (
                    dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, feedSettings) ||
                        (homeFeedSettings !== feedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, homeFeedSettings))
                    )
                it.isEntry && !it.archived && !it.template && !it.viewOnce &&
                    !it.isExpired(vaultById[it.vaultId]?.chat, now) &&
                    !(sensitive && !(isFeedSpace && effectiveShowSensitive)) &&
                    it.pinnedAt != null &&
                    (it.vaultId == vid || model.sharedInto[it.id]?.contains(vid) == true)
            }
            .sortedByDescending { it.pinnedAt ?: 0L }
    }
    LaunchedEffect(filter) { model.replyingTo = null }
    val isSharedOpen = openReadableVault != null && (openReadableVault.members ?: 1) > 1
    val isTgOpen = openReadableVault != null && openReadableVault.chat?.telegram != null && !openReadableVault.isSavedMessages
    var spacePresence by remember(openReadableVault?.id, isSharedOpen) { mutableStateOf<SpacePresenceResponse?>(null) }
    var spaceMembers by remember(openReadableVault?.id, isSharedOpen) { mutableStateOf<List<dev.notesapp.core.SpaceMemberItem>>(emptyList()) }
    LaunchedEffect(openReadableVault?.id, isSharedOpen, openReadableVault?.members, openReadableVault?.my_alias) {
        val vid = openReadableVault?.id
        if (!isSharedOpen || vid == null) {
            spaceMembers = emptyList()
            return@LaunchedEffect
        }
        runCatching { model.api.vaultPeople(vid) }.onSuccess { people ->
            spaceMembers = people.members.mapNotNull { m ->
                val handle = dev.notesapp.core.Aliases.mentionHandle(m.name)
                if (handle.length < dev.notesapp.core.Aliases.MIN_ALIAS_LENGTH) null
                else dev.notesapp.core.SpaceMemberItem(
                    id = m.user_id,
                    name = m.name,
                    handle = handle,
                    anonymous = m.anonymous == true,
                    isYou = m.isYou == true || m.user_id == model.accountId,
                )
            }
        }
    }
    val effectiveOneOnOne = oneOnOne && spaceMembers.none { it.anonymous }
    val mentionMap = remember(spaceMembers) { spaceMembers.associateBy { it.handle.lowercase() } }
    LaunchedEffect(openReadableVault?.id, isSharedOpen, model.isLiveActive) {
        val vid = openReadableVault?.id
        if (!isSharedOpen || vid == null || !model.isLiveActive) {
            spacePresence = null
            return@LaunchedEffect
        }
        var backoffMs = 5_000L
        while (true) {
            try {
                spacePresence = model.api.spacePresence(vid)
                backoffMs = 5_000L
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: dev.notesapp.core.ApiError.Status) {
                if (e.code == 403 || e.code == 404) {
                    spacePresence = null
                    break
                }
                backoffMs = minOf(backoffMs * 2, 300_000L)
            } catch (_: Exception) {
                // Transient offline/network error — back off before retrying.
                backoffMs = minOf(backoffMs * 2, 300_000L)
            }
            kotlinx.coroutines.delay(backoffMs)
        }
    }
    val tgPresence = if (isTgOpen) openReadableId?.let { TelegramLiveService.presenceByVault[it] } else null
    val trackRead = openReadableVault != null && (
        (openReadableVault.members ?: 1) > 1 ||
            (openReadableVault.isChatSpace && !openReadableVault.isSavedMessages) ||
            isFeedSpace
        )
    /** From the chip or a post, where the same one again clears it. A category goes with its board or site. */
    fun pickSource(key: String?, toggle: Boolean = true) {
        val picked = if (isAllFeedsView) key?.substringBefore(':') else key
        selectedSourceKey = picked?.takeUnless { toggle && it == selectedSourceKey }
        val board = pickedCategory?.sourceKey ?: return
        if (selectedSourceKey != null && (if (isAllFeedsView) board.substringBefore(':') else board) != selectedSourceKey) pickedCategory = null
    }
    fun pickCategory(pick: FeedCategoryPick, toggle: Boolean = true) {
        pickedCategory = pick.takeUnless { toggle && it == pickedCategory }
        if (!isAllFeedsView && pick.sourceKey != null && selectedSourceKey != pick.sourceKey) selectedSourceKey = null
    }
    LaunchedEffect(model.feedQuickFilter, openReadableId, isAllFeedsView) {
        val pending = model.feedQuickFilter ?: return@LaunchedEffect
        if (inFeedView && (isAllFeedsView || (openReadableId != null && pending.vaultId == openReadableId))) {
            when (pending) {
                is FeedQuickFilter.Source -> pickSource(pending.key, toggle = false)
                is FeedQuickFilter.Category -> pickCategory(pending.pick, toggle = false)
                is FeedQuickFilter.Tag -> pickedTag = pending.tag
            }
            model.feedQuickFilter = null
        }
    }
    val unfilteredAll = all
    val feedCanInteract = feedCanInteractEarly
    LaunchedEffect(openReadableId, feedCanInteract) {
        if (!feedCanInteract) savedOnly = false
    }
    val feedSavedIds = remember(feedInteractRev, model.accountId, feedCanInteract) {
        if (feedCanInteract) FeedInteractionsStore.savedIds(model.accountId) else emptySet()
    }
    val feedCardAiById = remember(feedInteractRev, feedAutoSummarizeRev, model.accountId, feedCanInteract) {
        if (!feedCanInteract) emptyMap()
        else FeedInteractionsStore.cardAiSnapshot(model.accountId)
    }
    val feedSources = remember(inFeedView, isAllFeedsView, unfilteredAll, feedSettings, openReadableVault?.name) {
        if (!inFeedView) emptyList()
        else if (isAllFeedsView) FeedFilterRules.platforms(unfilteredAll.mapNotNullTo(HashSet()) { FeedFilterRules.platformOf(it.card.feed) })
        else FeedFilterRules.sources(unfilteredAll.map { it.card.feed }, openReadableVault?.name, feedSettings)
    }
    val hasPinnedInFeedSpace = remember(inFeedView, isAllFeedsView, unfilteredAll, effectiveShowSensitive, feedSettings, vaultById) {
        inFeedView && !isAllFeedsView && unfilteredAll.any { item ->
            val c = item.card
            if (c.pinnedAt == null) return@any false
            val f = c.feed
            if (!effectiveShowSensitive && f != null) {
                val homeFeed = vaultById[c.vaultId]?.chat?.feed
                val sensitive = dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, feedSettings) ||
                    (homeFeed !== feedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, homeFeed))
                if (sensitive) return@any false
            }
            true
        }
    }
    val showGenderFilter = remember(inFeedView, genderFilter, openFeedVaultSettings, unfilteredAll) {
        inFeedView && (
            genderFilter != FeedGenderFilter.ALL ||
                openFeedVaultSettings.any { !it.dcardBoards.isNullOrEmpty() } ||
                unfilteredAll.any { it.card.feed?.platform.equals("dcard", ignoreCase = true) == true }
            )
    }
    val hasSavedInSpace = remember(feedCanInteract, unfilteredAll, feedSavedIds, vaultById, model.viewOnly, effectiveShowSensitive, feedSettings) {
        feedCanInteract && feedSavedIds.isNotEmpty() && unfilteredAll.any { item ->
            val c = item.card
            if (c.id !in feedSavedIds) return@any false
            if (!FeedInteractionsStore.canInteractWithFeedCard(c, vaultById[c.vaultId], model.viewOnly)) return@any false
            if (!effectiveShowSensitive && c.feed != null) {
                val homeFeed = vaultById[c.vaultId]?.chat?.feed
                val sensitive = dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, feedSettings) ||
                    (homeFeed !== feedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, homeFeed))
                if (sensitive) return@any false
            }
            true
        }
    }
    val hasSensitiveBoards = inFeedView && openFeedVaultSettings.any { !it.sensitiveSources.isNullOrEmpty() }
    var sensitiveHiddenCount = 0
    var hiddenReadCount = 0
    var pendingReadSweepCount = 0
    var storyByPrimary: Map<String, FeedStory> = emptyMap()
    // Whether the filters leave any post, shown in this view or not.
    var hasFeedPosts = false
    var feedTopics = emptyList<FeedLabelTrend>()
    // Posts the other filters leave, of which none has the topic picked.
    var noneOnTopic = false
    if (!inFeedView) {
        // Hide sensitive feed posts across Archive, Tags, Reminders, Today, and non-feed spaces.
        all = remember(unfilteredAll, vaultById, feedSettings) {
            unfilteredAll.filterNot { item ->
                val f = item.card.feed ?: return@filterNot false
                val homeFeedSettings = vaultById[item.card.vaultId]?.chat?.feed
                dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, homeFeedSettings) ||
                    (feedSettings != null && feedSettings !== homeFeedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, feedSettings))
            }
        }
    } else {
        val feedFiltered = remember(
            unfilteredAll,
            pickedCategory,
            pickedTag,
            isAllFeedsView,
            selectedSourceKey,
            readFilter,
            sessionReadSnapshot,
            model.readFeedIds,
            timeRange,
            timeTick,
            genderFilter,
            pinnedOnly,
            savedOnly,
            feedSavedIds,
            effectiveShowSensitive,
            feedSettings,
            vaultById,
        ) {
            val timeMs = dev.notesapp.core.FeedDisplay.feedTimeRangeMs(timeRange)
            val cutoff = if (timeMs > 0L) timeTick - timeMs else 0L
            var hiddenSensitive = 0
            val preRead = ArrayList<StreamItem>(unfilteredAll.size)
            for (item in unfilteredAll) {
                val c = item.card
                val sourceKey = FeedDigest.feedSourceKey(c.feed)
                val picked = selectedSourceKey
                if (picked != null && (if (isAllFeedsView) FeedFilterRules.platformOf(c.feed) else sourceKey) != picked) continue
                if (pickedCategory != null && !FeedFilterRules.matches(pickedCategory, dev.notesapp.core.FeedDisplay.parseFeedTitle(c.feed, c.title).first, sourceKey)) continue
                if (!FeedFilterRules.matchesTag(pickedTag, c.feed) { "${c.title} ${Doc.plainText(c.content)}" }) continue
                if (cutoff > 0L && c.createdAt < cutoff) continue
                if (pinnedOnly && (c.pinnedAt == null || c.pinnedAt!! <= 0L)) continue
                if (!FeedFilterRules.matchesGender(genderFilter, c.feed)) continue
                if (savedOnly && c.id !in feedSavedIds) continue
                val homeFeedSettings = vaultById[c.vaultId]?.chat?.feed
                val isSensitive = dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, feedSettings) ||
                    (homeFeedSettings !== feedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, homeFeedSettings))
                if (isSensitive && !effectiveShowSensitive) {
                    val matchesRead = readFilter == FeedReadFilter.ALL ||
                        (savedOnly && readFilter == FeedReadFilter.UNREAD) ||
                        if (readFilter == FeedReadFilter.UNREAD) !(c.id in sessionReadSnapshot && c.id in model.readFeedIds)
                        else c.id in model.readFeedIds
                    if (matchesRead) hiddenSensitive++
                    continue
                }
                preRead.add(item)
            }
            var hiddenRead = 0
            var pendingSweep = 0
            for (item in preRead) {
                val cid = item.card.id
                if (cid in model.readFeedIds) {
                    if (!savedOnly && cid in sessionReadSnapshot) hiddenRead++
                    else if (!savedOnly && readFilter == FeedReadFilter.UNREAD) pendingSweep++
                }
            }
            // Bypass default `unread` auto-hide while viewing Saved posts so saved read posts stay visible,
            // and only hide posts read BEFORE the current session/refresh so opening a post never yanks it on Back.
            val kept = when {
                !savedOnly && readFilter == FeedReadFilter.UNREAD && hiddenRead > 0 ->
                    preRead.filterNot { it.card.id in sessionReadSnapshot && it.card.id in model.readFeedIds }
                readFilter == FeedReadFilter.READ ->
                    preRead.filter { it.card.id in model.readFeedIds }
                else -> preRead
            }
            Triple(kept, hiddenSensitive, hiddenRead to pendingSweep)
        }
        // Of the posts the other filters leave: 2 weeks', the most in the last 7 days first.
        feedTopics = remember(feedFiltered, feedCardAiById, feedSettings, vaultById) {
            val shown = feedFiltered.first.map { it.card }.filter {
                dev.notesapp.core.FeedDisplay.feedMuteReason(it, feedSettings ?: vaultById[it.vaultId]?.chat?.feed) == null
            }
            FeedDigest.computeLabelTrends(shown, feedCardAiById, System.currentTimeMillis(), 7 * 86_400_000L).take(30)
        }
        all = remember(feedFiltered, selectedTopic, feedCardAiById.takeIf { selectedTopic != null }) {
            val topic = selectedTopic?.let(FeedDigest::feedLabelKey) ?: return@remember feedFiltered.first
            feedFiltered.first.filter { item -> feedCardAiById[item.card.id]?.labels.orEmpty().any { FeedDigest.feedLabelKey(it) == topic } }
        }
        noneOnTopic = all.isEmpty() && feedFiltered.first.isNotEmpty()
        sensitiveHiddenCount = feedFiltered.second
        hiddenReadCount = feedFiltered.third.first
        pendingReadSweepCount = feedFiltered.third.second

        hasFeedPosts = all.isNotEmpty()
        val byRank = hasReadSort && readSort == FeedReadSort.RANK
        val sortTimes = if (!hasReadSort || byRank) null else remember(savedOnly, feedInteractRev, model.readFeedIds, model.accountId) {
            if (savedOnly) FeedInteractionsStore.savedTimes(model.accountId) else model.feedReadTimes
        }
        if (feedMode != FeedNewsroomMode.STREAM && all.isNotEmpty()) {
            val explicitProfileRev = FeedInteractionsStore.explicitProfileVersion
            val ordersRev = FeedOrders.generation
            // Kept as it was when opened or refreshed, so nothing moves while it's read or liked.
            val snap = remember(openReadableId, model.accountId, explicitProfileRev, feedRefreshSeq, ordersRev) {
                FeedInteractionsStore.rankingSnapshotOf(model.accountId, openReadableId)
            }
            val view = listOf(
                feedMode, readFilter, readSort, savedOnly, pinnedOnly, timeRange, selectedSourceKey, selectedTopic, genderFilter,
                pickedCategory, pickedTag, effectiveShowSensitive, query.trim(), snap.nowMs,
            ).joinToString("|")
            val ready = !feedCanInteract || FeedInteractionsStore.isHydrated(model.accountId, openReadableId)
            val orderKey = "${model.accountId}:${openReadableId ?: "all"}"
            // Taken as the order is made, so scrolling past a post moves nothing until the feed is ranked again.
            val lowersPassed = feedMode == FeedNewsroomMode.FOR_YOU && sortTimes == null
            val passes = remember(orderKey, view, ready, ordersRev, lowersPassed) {
                if (!lowersPassed) emptyMap() else FeedOrders.passes(orderKey, view) {
                    FeedPassStore.toRank(
                        model.accountId, model.readFeedIds,
                        FeedInteractionsStore.savedIds(model.accountId), FeedInteractionsStore.votesSnapshot(model.accountId),
                    )
                }
            }
            val ranking = remember(all, feedMode, snap, feedCardAiById, vaultById, feedSettings, selectedTopic, passes) {
                val (muted, shown) = all.map { it.card }.partition { c ->
                    dev.notesapp.core.FeedDisplay.feedMuteReason(c, feedSettings ?: vaultById[c.vaultId]?.chat?.feed) != null
                }
                FeedStories.of(
                    shown, feedCardAiById, snap.profile, snap.votes, snap.nowMs,
                    FeedStories.Options(
                        highSignalOnly = feedMode == FeedNewsroomMode.HIGH_SIGNAL,
                        explore = feedMode == FeedNewsroomMode.EXPLORE,
                        picksFromOutside = feedMode == FeedNewsroomMode.FOR_YOU && selectedTopic == null,
                        vectors = FeedInteractionsStore.vectorsSnapshot(model.accountId),
                        passes = passes,
                    ),
                ) to muted
            }
            val stories = remember(ranking, view, ready) { FeedOrders.keep(orderKey, view, ranking.first, ready, passes) }
            val byId = remember(all) { all.associateBy { it.card.id } }
            all = remember(stories, ranking, byId, sortTimes, feedMode) {
                val ordered = if (sortTimes == null) stories else FeedStories.byTime(stories, sortTimes)
                val ids = when (feedMode) {
                    FeedNewsroomMode.VISUAL -> {
                        val wall = stories.flatMap { it.items }.filter { FeedStories.isVisual(it.card, it.ai) }
                        (if (sortTimes == null) wall else wall.sortedByDescending { sortTimes[it.card.id] ?: 0L }).map { it.card.id }
                    }
                    FeedNewsroomMode.FOR_YOU -> ordered.map { it.primary.card.id } + ranking.second.map { it.id }
                    else -> ordered.map { it.primary.card.id }
                }
                ids.mapNotNull { byId[it] }
            }
            if (feedMode != FeedNewsroomMode.VISUAL) {
                storyByPrimary = remember(stories) { stories.associateBy { it.primary.card.id } }
            }
        } else if (sortTimes != null) {
            // A stable sort, so those of the same moment keep the order they had.
            all = remember(all, sortTimes) { all.sortedByDescending { sortTimes[it.card.id] ?: 0L } }
        } else if (byRank || sortsLatest && latestSort == FeedLatestSort.HOT) {
            all = remember(all) {
                val byId = all.associateBy { it.card.id }
                FeedStories.byHeat(all.map { it.card }, System.currentTimeMillis()).mapNotNull { byId[it.id] }
            }
        } else if (sortsLatest && latestSort == FeedLatestSort.OLDEST) {
            all = remember(all) { all.sortedWith(compareBy({ it.card.createdAt }, { it.card.id })) }
        }
    }

    /** Refresh and Sync feeds: the posts read go, and the rest are ranked by what's known here, from the top. */
    fun rankFeedFromTheTop(accId: String) {
        model.refreshFeedSessionReadSnapshot(feedScopeKey)
        FeedInteractionsStore.refreshRankingSnapshot(accId, openReadableId)
        FeedSignalCollector.startPassRound(accId) { isAllFeedsView || model.index.byId[it]?.vaultId == openReadableId }
        timeTick = System.currentTimeMillis()
        feedRankedSeq++
        feedRefreshSeq++
        model.feedRefreshes++
        feedReadingOn.start()
    }

    /** Then by what the server says, unless someone is already reading: then that counts the next time. */
    suspend fun rankFeedByServer(accId: String) {
        FeedSignalCollector.settle(accId, model.api, model.scope)
        if (model.accountId != accId) return
        var ranks = false
        loadSummaries(force = true) {
            // A post being opened as the answer comes hasn't taken the feed off the screen yet.
            val readsOn = feedReadingOn.isFurtherDown() || model.page is Page.FeedPost
            ranks = !readsOn
            readsOn
        }
        if (ranks && model.accountId == accId) feedRankedSeq++
    }

    fun handleRefreshFeedView() {
        if (refreshingFeed) return
        val accId = model.accountId
        val cleared = pendingReadSweepCount
        refreshingFeed = true
        feedActionScope.launch {
            try {
                try {
                    model.sync?.sync()
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (_: Exception) {
                }
                if (model.accountId != accId) return@launch
                rankFeedFromTheTop(accId)
                val failed = model.sync?.status?.value?.couldNotSync == true
                model.say(
                    when {
                        failed -> "Couldn't check for new posts. Showing what's on this device."
                        cleared > 0 -> "Refreshed feed · cleared $cleared read"
                        else -> "Feed refreshed"
                    },
                )
                rankFeedByServer(accId)
            } finally {
                if (model.accountId == accId) refreshingFeed = false
            }
        }
    }

    fun handleSyncFeedSpace() {
        val vid = openReadableId ?: return
        if (syncingFeeds || model.viewOnly || openReadableVault?.isAdmin != true) return
        val accId = model.accountId
        syncingFeeds = true
        feedActionScope.launch {
            try {
                val feeds = model.api.listSpaceFeeds(vid)
                if (model.accountId != accId) return@launch
                val active = feeds.filter { !it.paused && it.kind != "push" }
                var imported = 0
                var failed = 0
                for (feedItem in active) {
                    if (model.accountId != accId) return@launch
                    try {
                        imported += model.api.syncSpaceFeedNow(vid, feedItem.id).imported
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        failed++
                    }
                }
                if (model.accountId != accId) return@launch
                try {
                    model.sync?.sync()
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (_: Exception) {
                }
                if (model.accountId != accId) return@launch
                rankFeedFromTheTop(accId)
                val msg = when {
                    failed > 0 && imported == 0 -> "Could not sync ${if (failed == active.size) "feeds" else "$failed of ${active.size} feeds"}."
                    imported > 0 -> "Synced ${active.size} ${if (active.size == 1) "feed" else "feeds"} · $imported new ${if (imported == 1) "post" else "posts"}"
                    else -> "Feeds are up to date"
                }
                model.say(msg)
                rankFeedByServer(accId)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                if (model.accountId == accId) model.say(dev.notesapp.core.PttFeeds.friendlyError(e, "Could not sync feeds."))
            } finally {
                if (model.accountId == accId) syncingFeeds = false
            }
        }
    }
    // Sync live #1 For You post to the Feed Space sidebar preview when unfiltered & non-sensitive.
    val topForYouCandidateId = remember(
        isFeedSpace,
        feedMode,
        effectiveSort,
        filter.isNarrowed,
        searching,
        selectedSourceKey,
        readFilter,
        timeRange,
        selectedTopic,
        pinnedOnly,
        pickedCategory,
        pickedTag,
        genderFilter,
        savedOnly,
        effectiveShowSensitive,
        all,
        model.readFeedIds,
        feedSettings,
    ) {
        if (
            !isFeedSpace ||
            feedMode != FeedNewsroomMode.FOR_YOU ||
            effectiveSort != StreamFilter.Sort.Newest ||
            filter.isNarrowed ||
            searching ||
            selectedSourceKey != null ||
            readFilter == FeedReadFilter.READ ||
            timeRange != FeedTimeRange.ALL ||
            selectedTopic != null ||
            pinnedOnly ||
            pickedCategory != null ||
            pickedTag != null ||
            genderFilter != FeedGenderFilter.ALL ||
            savedOnly ||
            effectiveShowSensitive
        ) null
        else {
            val eligible = all.map { it.card }.filter { c ->
                !c.viewOnce && !c.isService && dev.notesapp.core.FeedDisplay.feedMuteReason(c, feedSettings) == null
            }
            (eligible.firstOrNull { it.id !in model.readFeedIds } ?: eligible.firstOrNull())?.id
        }
    }
    LaunchedEffect(openReadableId, model.accountId, topForYouCandidateId, isFeedSpace, feedMode) {
        if (isFeedSpace && feedMode == FeedNewsroomMode.FOR_YOU && openReadableId != null && topForYouCandidateId != null) {
            FeedInteractionsStore.rememberTopFeedCard(model.accountId, openReadableId, topForYouCandidateId)
        }
    }
    // Snapshot unread boundary once upon entering an unfiltered written-order chat space, before `markVaultSeen` advances it.
    val unreadScopeKey = if (trackRead && openReadableId != null && !filter.isNarrowed && effectiveSort == StreamFilter.Sort.Written && filter.board == null && !searching && !filter.archived && !filter.template) {
        "${model.accountId}:$openReadableId"
    } else null
    var unreadSnapKey by remember { mutableStateOf<String?>(null) }
    var unreadSnapVisit by remember { mutableIntStateOf(0) }
    var unreadSnapDivider by remember { mutableStateOf<UnreadDivider?>(null) }
    var unreadDismissed by remember { mutableIntStateOf(0) }
    if (unreadSnapKey != unreadScopeKey) {
        if (unreadScopeKey == null) {
            unreadSnapKey = null
            unreadSnapVisit++
            unreadSnapDivider = null
        } else if (unfilteredAll.isNotEmpty() && openReadableVault != null) {
            val prevSeen = model.vaultSeen[openReadableVault.id]
            val isShared = (openReadableVault.members ?: 1) > 1
            unreadSnapKey = unreadScopeKey
            unreadSnapVisit++
            unreadSnapDivider = VaultSeen.unreadDivider(unfilteredAll, prevSeen, isShared, model.accountId, openReadableVault, vaultById)
        }
    }
    val activeUnreadDivider = if (unreadScopeKey != null && unreadSnapKey == unreadScopeKey && unreadDismissed != unreadSnapVisit) {
        unreadSnapDivider
    } else null
    // Mark a shared/Telegram/Feed space (or any space manually marked unread) read on open, and advance as new messages arrive
    // without wiping a manual "Mark as unread" flag set while the space is already open.
    val reportedReadRef = remember { arrayOf<Any?>("", 0L) }
    LaunchedEffect(openReadableVault?.id, isSharedOpen, isTgOpen, trackRead, unfilteredAll.size, unfilteredAll.firstOrNull()?.card?.createdAt, unfilteredAll.lastOrNull()?.card?.createdAt, if (inFeedView) model.cardsVersion else 0, model.feedRefreshes) {
        val vid = openReadableVault?.id
        if (vid == null) {
            model.spaceVisit = dev.notesapp.core.SpaceVisit()
            return@LaunchedEffect
        }
        val newest = VaultSeen.newestOf(unfilteredAll.asSequence().map { it.card }, encrypted = openVault?.isEncrypted == true)
        val latestAt = newest.at
        val (visit, seen) = model.spaceVisit.update(
            vaultId = vid,
            newest = newest,
            counts = trackRead || newest.feedAt > 0L,
            markedUnread = model.isVaultManuallyUnread(vid),
            refreshes = model.feedRefreshes,
            revisitedAt = model.revisitedAt(vid),
            now = System.currentTimeMillis(),
        )
        model.spaceVisit = visit
        if (seen != null) model.markVaultSeen(vid, seen.at, seen.feedAt)
        if (isSharedOpen && latestAt > 0L) {
            if (reportedReadRef[0] != vid || latestAt > (reportedReadRef[1] as Long)) {
                reportedReadRef[0] = vid
                reportedReadRef[1] = latestAt
                model.reportVaultRead(vid, latestAt)
            }
        }
        if (isTgOpen) {
            val maxTgId = all.mapNotNull { it.card.telegram?.id?.toInt() }.maxOrNull() ?: 0
            if (maxTgId > 0) TelegramLiveService.markRead(model, vid, maxTgId)
        }
    }
    val visible = remember(all, chat, shown) { if (chat) all.takeLast(shown) else all.take(shown) }

    val (presenceLabel, presenceOnline) = remember(liveSharedVault, spacePresence, isTgOpen, tgPresence) {
        when {
            liveSharedVault != null -> SpacePresence.headerPresence(liveSharedVault, spacePresence)
            isTgOpen -> SpacePresence.telegramPresenceLabel(tgPresence)
            else -> "" to false
        }
    }
    val shownCount = remember(all, visibleScheduled, effectiveBoard) {
        if (effectiveBoard == Board.STATE) all.count { it.card.type == CardType.todo } else all.size + visibleScheduled.size
    }
    LaunchedEffect(locked?.id, locked?.hidden) {
        if (locked != null) {
            searching = false
            query = ""
            picked = emptySet()
            if (locked.hidden) {
                model.page = Page.Journal(StreamFilter(vaultId = model.homeSpace))
            }
        }
    }
    val formattedCount = remember(shownCount) { formatCount(shownCount) }
    val (subtitle, showCountPill) = when {
        locked != null -> null to false
        picked.isNotEmpty() -> (if (openDrawer == null && !partial) "of $formattedCount" else null) to false
        presenceLabel.isNotEmpty() -> (if (openDrawer == null && !partial) "$presenceLabel · $formattedCount" else presenceLabel) to false
        openDrawer == null && !partial -> formattedCount to true
        else -> null to false
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        val inSpaceId = if (!filter.across) filter.vaultId else null
        val compact = openDrawer != null
        val avatarKind = openVault?.let { resolveSpaceAvatarKind(it, locked = locked != null, hasTelegram = !tgPresence?.avatarUrl.isNullOrBlank()) }
        // A locked space's header keeps only the icon its locked display chooses, never a face or monogram.
        val hasAvatar = when (avatarKind) {
            SpaceAvatarKind.LockIcon, is SpaceAvatarKind.CustomIcon -> true
            SpaceAvatarKind.Telegram, SpaceAvatarKind.Peer, SpaceAvatarKind.Monogram -> locked == null
            SpaceAvatarKind.Disguise, SpaceAvatarKind.Badge, null -> false
        }
        val headerAvatar: (@Composable () -> Unit)? = if (picked.isEmpty() && !filter.archived && !filter.template && openVault != null && hasAvatar) {
            {
                SpaceAvatar(
                    vault = openVault,
                    fallbackIcon = Icons.Outlined.ChatBubbleOutline,
                    size = 26.dp,
                    online = locked == null && presenceOnline,
                    telegramAvatar = if (locked != null) null else tgPresence?.avatarUrl,
                    locked = locked != null,
                )
            }
        } else null
        // Wide screens show count (and presence) beside the title; compact phones stack presence below it.
        TopBar(
            if (picked.isEmpty()) title else "${picked.size} selected",
            openDrawer, status = false, subtitle = subtitle, filters = false,
            back = when {
                filter.archived && inSpaceId != null -> spaceBackAction(model, inSpaceId)
                space -> ({ model.page = Page.Journal(StreamFilter(sort = filter.sort)) })
                else -> null
            },
            search = if (searching && locked == null) TopBarSearch(query, "Search $title", { query = it }) { searching = false; query = "" } else null,
            leading = headerAvatar,
            subtitleColor = if (presenceOnline && picked.isEmpty()) OnlineGreen else null,
            stackedSubtitle = compact && presenceLabel.isNotEmpty() && picked.isEmpty(),
            countPill = showCountPill,
            onTitleClick = if (liveSharedVault != null && picked.isEmpty()) ({ showRoomInfo = true }) else null,
        ) {
            // Picking, as the web's: Select all and Done in place of the page's buttons.
            if (picked.isNotEmpty()) {
                TextButton(onClick = { picked = all.map { it.card.id }.filterNot(SpaceEvents::isEventLine).toSet() }) { Text("Select all") }
                androidx.compose.material3.OutlinedButton(onClick = { picked = emptySet() }) { Text("Done") }
                return@TopBar
            }
            SyncBadge()
            if (locked == null && openVault?.isWithheld != true) ViewOnlyIndicator()
            if (filter.template && locked == null && !model.viewOnly && (openVault == null || openVault.isWritableTarget(model.lockedVaults))) {
                Row(
                    Modifier
                        .padding(end = 4.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.accentSoft)
                        .then(if (compact) Modifier.semantics { contentDescription = "New template" } else Modifier)
                        .clickable(role = Role.Button) { createTemplate(model, filter) }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Add, null, Modifier.size(15.dp), tint = Theme.accent)
                    Text(
                        if (compact) "New" else "New template",
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Theme.accent,
                        maxLines = 1,
                    )
                }
            }
            val hasActiveCall = openReadableVault != null && model.calls.activeCallForVault(openReadableVault.id) != null
            val isSharedOrGroup = openReadableVault != null && ((openReadableVault.members ?: 1) > 1 || openReadableVault.chat?.telegram != null)
            val canCall = chrome.showHeaderCallButtons && openReadableVault != null && !model.viewOnly && (isSharedOrGroup || hasActiveCall)
            if (chrome.showHeaderRefreshFeedButton) {
                IconButton(
                    onClick = { handleRefreshFeedView() },
                    enabled = !refreshingFeed,
                ) {
                    Icon(
                        Icons.Outlined.Refresh,
                        if (refreshingFeed) "Refreshing feed…" else "Refresh feed",
                        tint = if (refreshingFeed) Theme.muted else Theme.text,
                    )
                }
            }
            if (canCall && (!compact || hasActiveCall)) {
                SpaceCallButtons(openReadableVault!!)
            }
            val sharedControlsInMenu = compact && inSpaceId != null && liveSharedVault != null
            val notifySilenced = liveSharedVault?.notify?.isMuted() == true
            if (liveSharedVault != null && !sharedControlsInMenu && chrome.showHeaderNotifyButton) {
                IconButton(onClick = { showNotify = true }) {
                    Icon(
                        if (notifySilenced) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                        "Notifications: ${liveSharedVault.notify?.describe() ?: "All messages"}",
                        tint = if (notifySilenced) Theme.muted else Theme.text,
                    )
                }
            }
            if (liveSharedVault != null && !sharedControlsInMenu && !chrome.showFeedNewsroom && chrome.showSpaceMenuRoomInfo) {
                IconButton(onClick = { showRoomInfo = true }) {
                    Icon(Icons.Outlined.Info, "About this space", tint = Theme.text)
                }
            }
            if (openReadableVault != null && chrome.showHeaderAiSessionBadge) {
                AiSessionBadge(openReadableVault)
            }
            if (openReadableVault != null && chrome.showHeaderLockButton) {
                IconButton(onClick = { model.lockNow(openReadableVault.id) }) {
                    Icon(Icons.Outlined.Lock, "Lock space", tint = Theme.text)
                }
            }
            if (chrome.showHeaderFeedSettingsButton) {
                IconButton(onClick = {
                    model.settingsRoute = SettingsRoute.Feeds
                    model.page = Page.Settings
                }) {
                    Icon(Icons.Outlined.Settings, "Feed settings", tint = Theme.text)
                }
            }
            if (locked == null && openVault?.isWithheld != true) {
                IconButton(onClick = { searching = !searching; if (!searching) query = "" }) { Icon(Icons.Outlined.Search, "Search", tint = Theme.text) }
            }
            if (inSpaceId != null && chrome.showHeaderSpaceMenu) {
                SpaceMenuButton(
                    inSpaceId,
                    here = if (filter.archived) SpacePlace.Archive else null,
                    includeCalls = compact && canCall && !hasActiveCall,
                    notifySilenced = notifySilenced,
                    onNotify = if (sharedControlsInMenu && chrome.showSpaceMenuNotify) ({ showNotify = true }) else null,
                    onRoomInfo = if ((sharedControlsInMenu || chrome.showFeedNewsroom) && chrome.showSpaceMenuRoomInfo) ({ showRoomInfo = true }) else null,
                    isTemplatesView = filter.template,
                    hasArchivedInFeedSpace = hasArchivedInFeedSpace,
                    onSyncFeeds = if (chrome.showSpaceMenuSyncFeeds) ({ handleSyncFeedSpace() }) else null,
                    syncingFeeds = syncingFeeds,
                )
            }
        }
        if (chrome.showGenericFilterBar) {
            FilterRow(
                filter, setFilter, { pickDates = "" },
                mode = if (filter.archived) FilterRowMode.Archive else FilterRowMode.Journal,
                space = filter.vaultId == null || filter.across,
                end = {
                    Row(Modifier.padding(end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (chrome.showSortMenu || fBoard != null) SortOrColumnsMenu(filter, setFilter, compact = compact)
                        if (chrome.showLayoutMenu) LayoutMenu(if (filter.board != null && !filter.template) SpaceLayout.Board else SpaceLayout.List, filter, compact = compact, onlyLists = filter.archived || filter.template || filter.reminder)
                    }
                },
            )
        }
        val roomDesc = liveSharedVault?.chat?.description
        if (roomDesc != null && !filter.archived && !filter.template && !filter.reminder) {
            Text(roomDesc, Modifier.padding(horizontal = 16.dp, vertical = 2.dp), fontSize = 12.sp, color = Theme.muted)
        }
        if (chrome.showFeedFilterBar) {
            FeedSpaceFilterBar(
                feedMode = feedMode,
                onModeChange = { next ->
                    // The briefing opens over the posts rather than in their place.
                    if (next == FeedNewsroomMode.BRIEFING) {
                        morningBriefing = false
                        showNewsroomSheet = true
                    } else {
                        feedMode = next
                    }
                },
                canOpenBriefing = feedCanInteract && (openReadableVault != null || isAllFeedsView),
                allFeeds = isAllFeedsView,
                sources = feedSources,
                selectedSourceKey = selectedSourceKey,
                onSelectSource = { pickSource(it, toggle = false) },
                readFilter = readFilter,
                onReadFilterChange = { next ->
                    readFilter = next
                    model.refreshFeedSessionReadSnapshot(feedScopeKey)
                    FeedOrders.forgetAll()
                },
                timeRange = timeRange,
                onTimeRangeChange = if (isAllFeedsView) null else ({ next ->
                    timeRange = next
                    timeTick = System.currentTimeMillis()
                }),
                topics = feedTopics,
                selectedTopic = selectedTopic,
                onSelectTopic = { selectedTopic = it },
                category = pickedCategory?.let { FeedFilterRules.categoryLabel(it, openReadableVault?.name) },
                onClearCategory = { pickedCategory = null },
                tag = pickedTag,
                onClearTag = { pickedTag = null },
                showGenderFilter = showGenderFilter,
                genderFilter = genderFilter,
                onGenderChange = { genderFilter = it },
                showPinnedChip = hasPinnedInFeedSpace || pinnedOnly,
                pinnedOnly = pinnedOnly,
                onTogglePinned = { pinnedOnly = !pinnedOnly },
                showSavedChip = hasSavedInSpace || savedOnly,
                savedOnly = savedOnly,
                onToggleSaved = { savedOnly = !savedOnly },
                readSort = readSort,
                onReadSortChange = { readSort = it },
                latestSort = latestSort,
                onLatestSortChange = if (sortsLatest) ({ latestSort = it }) else null,
                showSensitiveChip = !hideSensitiveChip && (hasSensitiveBoards || showSensitive || sensitiveHiddenCount > 0),
                showSensitive = showSensitive,
                onToggleSensitive = { showSensitive = !showSensitive },
                onClearAll = {
                    selectedSourceKey = null
                    readFilter = chrome.defaultFeedReadFilter
                    model.refreshFeedSessionReadSnapshot(feedScopeKey)
                    timeRange = FeedTimeRange.ALL
                    selectedTopic = null
                    genderFilter = FeedGenderFilter.ALL
                    pinnedOnly = false
                    savedOnly = false
                    showSensitive = false
                    pickedCategory = null
                    pickedTag = null
                },
            )
            if (showNewsroomSheet && (openReadableVault != null || isAllFeedsView)) {
                val newsroomCards = remember(unfilteredAll, feedSettings, vaultById) {
                    unfilteredAll.mapNotNull { item ->
                        val c = item.card
                        val f = c.feed ?: return@mapNotNull null
                        val homeFeed = vaultById[c.vaultId]?.chat?.feed
                        val sensitive = dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, feedSettings) ||
                            (homeFeed !== feedSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(f, homeFeed))
                        if (sensitive) null else c
                    }
                }
                FeedNewsroomSheet(
                    vault = openReadableVault,
                    cards = newsroomCards,
                    initialWindowKey = if (morningBriefing) "24h" else "7d",
                    initialLabel = if (morningBriefing) null else selectedTopic,
                    onDismiss = { showNewsroomSheet = false },
                    onOpenCard = { cid ->
                        model.index.byId[cid]?.let { c -> model.openFeedPost(c) }
                    },
                    onFilterLabel = { lbl ->
                        selectedTopic = lbl
                    },
                )
            }
        }
        if (openReadableVault != null && !filter.archived && !filter.template && !filter.reminder) {
            val allCards = remember(all) { all.map { it.card } }
            SpaceCallBanner(openReadableVault.id)
            LiveLocationBanner(openReadableVault.id, allCards)
            SpaceTranslateBar(openReadableVault, allCards)
        }
        if (pinnedEntries.isNotEmpty()) {
            val safeIdx = pinnedIndex % pinnedEntries.size
            val currentPin = pinnedEntries[safeIdx]
            val pinRev = Translations.revision
            val pinText = remember(currentPin.id, currentPin.updatedAt, pinRev) {
                Translations.translatedSnippetForCard(currentPin, model) ?: currentPin.displayTitle
            }
            val pinPreview = if (oneOnOne) pinText else (currentPin.author?.name?.let { "$it: $pinText" } ?: pinText)
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(Theme.surface)
                    .border(1.dp, Theme.line, RoundedCornerShape(10.dp)),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.width(3.dp).height(44.dp).background(Theme.accent))
                Row(
                    Modifier
                        .weight(1f)
                        .clickable {
                            model.jumpToEntry = currentPin.id to ((model.jumpToEntry?.second ?: 0) + 1)
                            if (pinnedEntries.size > 1) pinnedIndex = (safeIdx + 1) % pinnedEntries.size
                        }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.PushPin, null, Modifier.size(15.dp), tint = Theme.accent)
                    Column(Modifier.weight(1f)) {
                        Text(
                            if (pinnedEntries.size > 1) "Pinned message ${safeIdx + 1} of ${pinnedEntries.size}" else "Pinned message",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.accent,
                            maxLines = 1,
                        )
                        Text(pinPreview, fontSize = 13.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (pinnedEntries.size > 1) {
                    IconButton(onClick = { showAllPinned = true }, Modifier.size(36.dp)) {
                        Icon(Icons.AutoMirrored.Outlined.List, "View all pinned messages", Modifier.size(18.dp), tint = Theme.muted)
                    }
                }
                if (model.canPin(currentPin)) {
                    IconButton(onClick = {
                        model.togglePin(currentPin, false)
                    }, Modifier.size(36.dp)) {
                        Icon(Icons.Outlined.Close, "Unpin", Modifier.size(16.dp), tint = Theme.muted)
                    }
                }
            }
        }
        VoiceBar()
        // Back stops picking, then closes search, before leaving the page (Compose BackHandlers run LIFO).
        BackHandler(searching) { searching = false; query = "" }
        BackHandler(picked.isNotEmpty()) { picked = emptySet() }
        when {
            locked != null -> UnlockView(locked, Modifier.weight(1f).navigationBarsPadding().imePadding())
            openVault?.isWithheld == true -> Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("This space is waiting for access.", color = Theme.muted, textAlign = TextAlign.Center)
            }
            // A search, a filter or a board needs every card: it waits for them, rather than showing too few.
            partial && (searching || filter.isFiltered || filter.board != null) -> LoadingNotes(Modifier.weight(1f))
            searching && query.isNotBlank() && model.readySearch == null -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { Text("Searching…", color = Theme.muted) }
            filter.template -> TemplateGallery(
                items = all,
                filter = filter,
                searching = searching,
                picked = picked,
                onPickedChange = { picked = it },
                modifier = Modifier.weight(1f),
            )
            fBoard != null && !chrome.showFeedNewsroom -> Box(Modifier.weight(1f).navigationBarsPadding().imePadding()) { BoardView(f, fBoard) }
            else -> {
                val list = rememberLazyListState()
                if (inFeedView) {
                    LaunchedEffect(list) { snapshotFlow { !list.canScrollBackward }.collect { model.feedAtTop = it } }
                    DisposableEffect(list) { onDispose { model.feedAtTop = true } }
                }
                if (inFeedView) {
                    // A new filter or sort, and a refresh, start at the top: the list would otherwise stay on the post it was at, with what the filter let in above it.
                    val narrowedBy = listOf(
                        feedMode, readFilter, readSort, latestSort, savedOnly, pinnedOnly, timeRange, selectedSourceKey, selectedTopic,
                        genderFilter, pickedCategory, pickedTag, showSensitive, feedRankedSeq,
                    )
                    val lastNarrowedBy = remember(list, feedScopeKey, model.accountId) { arrayOf(narrowedBy) }
                    SideEffect {
                        if (lastNarrowedBy[0] != narrowedBy) list.requestScrollToItem(0)
                        lastNarrowedBy[0] = narrowedBy
                    }
                }
                val listScope = rememberCoroutineScope()
                val scrollGate = rememberLazyListScrollGate(list)
                // Sorted by read time, saved time or rank, posts are no longer in the order of their days.
                val showDayHeaders = chrome.showDayBadges && !hasReadSort
                val groups = remember(visible, hasReadSort) { if (hasReadSort) listOf("" to visible) else dayGroups(visible) }
                val wallColumns = if (inFeedView && feedMode == FeedNewsroomMode.VISUAL) wallColumns() else 0
                val dayUnits = remember(groups, wallColumns) {
                    groups.map { (day, items) ->
                        day to if (wallColumns > 0) items.chunked(wallColumns).map { StreamUnit.Batch("wall", it) } else MediaEntry.groupBatches(items)
                    }
                }
                val feedCards = remember(inFeedView, unfilteredAll) { if (inFeedView) unfilteredAll.map { it.card } else emptyList() }
                val topCards = if (inFeedView) {
                    rememberFeedTopCards(
                        feedTopState, openReadableId, feedMode, selectedTopic, feedCards,
                    )
                } else null
                // Always there, if empty: one that came once the posts had would be above the top.
                val hasTopCards = topCards != null
                val scheduledOnTop = scheduleView && visibleScheduled.isNotEmpty() && filter.sort == StreamFilter.Sort.Newest
                val scheduledRowCount = if (scheduleView && visibleScheduled.isNotEmpty()) 1 + visibleScheduled.size else 0
                val hasMoreHeader = chat && all.size > visible.size
                // Rows in the list, in order, for scrolling to an entry: optional day header and its units (mapping every batched card ID too).
                val rowOf = remember(dayUnits, showDayHeaders, hasMoreHeader, scheduledOnTop, scheduledRowCount, hasTopCards) {
                    val m = mutableMapOf<String, Int>()
                    var i = (if (hasMoreHeader) 1 else 0) + (if (scheduledOnTop) scheduledRowCount else 0) + (if (hasTopCards) 1 else 0)
                    for (g in dayUnits) {
                        if (showDayHeaders) i++
                        for (u in g.second) {
                            when (u) {
                                is StreamUnit.Single -> m[u.item.card.id] = i++
                                is StreamUnit.Batch -> {
                                    for (it in u.items) m[it.card.id] = i
                                    i++
                                }
                            }
                        }
                    }
                    m
                }
                val rows = (if (hasMoreHeader) 1 else 0) + scheduledRowCount + (if (hasTopCards) 1 else 0) + dayUnits.sumOf { (if (showDayHeaders) 1 else 0) + it.second.size }
                val latestRowOf by androidx.compose.runtime.rememberUpdatedState(rowOf)
                val latestRows by androidx.compose.runtime.rememberUpdatedState(rows)
                if (inFeedView) {
                    DisposableEffect(list, feedReadingOn) {
                        feedReadingOn.attach(list) { key -> (key as? String)?.let { latestRowOf[it] } }
                        onDispose { feedReadingOn.detach(list) }
                    }
                    LaunchedEffect(list, feedReadingOn) {
                        snapshotFlow { list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset }.collect { feedReadingOn.follow() }
                    }
                }
                // Posts on screen for 1.5 s that then leave past the top unopened: For You lowers them from the next refresh.
                val feedPostById = remember(rowOf, visible) {
                    if (inFeedView) visible.mapNotNull { it.card.takeIf { c -> c.feed != null } }.associateBy { it.id } else emptyMap()
                }
                val feedPostRows = remember(rowOf, feedPostById) { rowOf.keys.filter { it in feedPostById } }
                val latestFeedPostById by androidx.compose.runtime.rememberUpdatedState(feedPostById)
                val latestFeedPostRows by androidx.compose.runtime.rememberUpdatedState(feedPostRows)
                val latestOpenVault by androidx.compose.runtime.rememberUpdatedState(openReadableVault)
                val latestVaultById by androidx.compose.runtime.rememberUpdatedState(vaultById)
                val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
                LaunchedEffect(
                    openReadableId,
                    isAllFeedsView,
                    model.accountId,
                    inFeedView,
                    feedMode,
                    feedCanInteract,
                    selectedSourceKey,
                    readFilter,
                    timeRange,
                    selectedTopic,
                    pinnedOnly,
                    genderFilter,
                    savedOnly,
                    showSensitive,
                    pickedCategory,
                    pickedTag,
                    feedRefreshSeq,
                    lifecycle,
                ) {
                    if (!inFeedView || feedMode == FeedNewsroomMode.STREAM || feedMode == FeedNewsroomMode.VISUAL || !feedCanInteract) return@LaunchedEffect
                    if (savedOnly || pinnedOnly || readFilter == FeedReadFilter.READ) return@LaunchedEffect
                    val accId = model.accountId
                    val api = model.api
                    // Started again each time the app comes back: time away from it isn't time on screen.
                    lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
                        val tracker = FeedPassTracker()
                        try {
                            snapshotFlow {
                                val info = list.layoutInfo
                                val vh = (info.viewportEndOffset - info.viewportStartOffset).coerceAtLeast(1)
                                val onScreen = HashMap<String, Boolean>()
                                var firstRow = -1
                                for (itemInfo in info.visibleItemsInfo) {
                                    val itemTop = maxOf(itemInfo.offset, info.viewportStartOffset)
                                    val itemBot = minOf(itemInfo.offset + itemInfo.size, info.viewportEndOffset)
                                    val visPx = itemBot - itemTop
                                    if (visPx <= 0) continue
                                    if (firstRow < 0) firstRow = itemInfo.index
                                    val id = itemInfo.key as? String ?: continue
                                    if (id in latestFeedPostById) onScreen[id] = visPx * 100 >= itemInfo.size * 40 || visPx * 100 >= vh * 50
                                }
                                Triple(firstRow, onScreen, latestFeedPostRows)
                            }.collect { (firstRow, onScreen, postRows) ->
                                for (id in tracker.look(postRows, onScreen, System.currentTimeMillis()) { (latestRowOf[it] ?: Int.MAX_VALUE) < firstRow }) {
                                    val c = latestFeedPostById[id] ?: continue
                                    FeedSignalCollector.trackPassed(
                                        accountId = accId,
                                        card = c,
                                        vault = latestOpenVault ?: latestVaultById[c.vaultId],
                                        viewOnly = model.viewOnly,
                                        read = id in model.readFeedIds,
                                        mayStore = model.mayKeepFeedAi(c.vaultId),
                                        api = api,
                                        scope = model.scope,
                                    )
                                }
                            }
                        } finally {
                            // The app may not be back to send what's waiting.
                            model.scope.launch(kotlinx.coroutines.Dispatchers.IO) { FeedSignalCollector.flushNow(accId, api) }
                        }
                    }
                }
                // Opening the keyboard to write keeps the newest entries in view, as a chat does.
                val typing = androidx.compose.foundation.layout.WindowInsets.isImeVisible
                LaunchedEffect(typing) {
                    if (typing && chat) scrollGate.withLock { list.scrollToFoot(latestRows) }
                }
                LaunchedEffect(model.lastSaved) {
                    val id = model.lastSaved ?: return@LaunchedEffect
                    if (latestRowOf[id] == null) return@LaunchedEffect
                    // Wait for first layout through the single serialized gate, then animate outside the lock so
                    // user drags/jumps can preempt multi-frame animations cleanly via LazyListState's MutatorMutex.
                    scrollGate.awaitFirstLayout()
                    latestRowOf[id]?.let { list.animateScrollToItem(it) }
                }
                LaunchedEffect(model.jumpToEntry) {
                    val targetId = model.jumpToEntry?.first ?: return@LaunchedEffect
                    val at = all.indexOfFirst { it.card.id == targetId }
                    if (at >= 0) {
                        val need = if (chat) all.size - at else at + 1
                        if (need > shown) shown = minOf(all.size, need + 20)
                        val row = withTimeoutOrNull(2_000) {
                            snapshotFlow { latestRowOf[targetId] }.first { it != null }
                        }
                        if (row != null) {
                            scrollGate.withLock { latestRowOf[targetId]?.let { list.scrollToItem(it) } }
                            highlightedEntry = targetId
                            kotlinx.coroutines.delay(2000)
                            if (highlightedEntry == targetId) highlightedEntry = null
                        }
                    } else if (model.card(targetId) != null) {
                        model.openEntry = targetId
                    }
                }
                var settled by remember(filter) { mutableStateOf(false) }
                LaunchedEffect(filter) { kotlinx.coroutines.delay(600); settled = true }
                // Where it was left (`KeptPlaces`), or the unread divider on open, drawn far enough to reach it; else a chat opens at its newest entry.
                val placeKey = "${model.accountId} journal $filter"
                LaunchedEffect(filter, rows > 0) {
                    if (rows == 0) return@LaunchedEffect
                    val hasExplicitTarget =
                        (model.lastSaved != null && latestRowOf[model.lastSaved] != null) ||
                            (model.jumpToEntry?.first?.let { id -> all.any { it.card.id == id } } == true)
                    if (!hasExplicitTarget) {
                        val unreadTarget = activeUnreadDivider?.beforeId
                        val unreadAt = unreadTarget?.let { id -> all.indexOfFirst { it.card.id == id } } ?: -1
                        if (unreadTarget != null && unreadAt >= 0) {
                            val need = if (chat) all.size - unreadAt else unreadAt + 1
                            if (need > shown) shown = minOf(all.size, need + PAGE_SIZE / 2)
                            val row = withTimeoutOrNull(2_000) {
                                snapshotFlow { latestRowOf[unreadTarget] }.first { it != null }
                            }
                            if (row != null) scrollGate.withLock { latestRowOf[unreadTarget]?.let { list.scrollToItem(it) } }
                        } else {
                            val kept = KeptPlaces.place(placeKey)
                            val at = kept?.let { k -> all.indexOfFirst { it.card.id == k.key } } ?: -1
                            if (kept != null && at >= 0) {
                                val need = if (chat) all.size - at else at + 1
                                if (need > shown) shown = minOf(all.size, need + PAGE_SIZE / 2)
                                val row = withTimeoutOrNull(2_000) {
                                    snapshotFlow { latestRowOf[kept.key] }.first { it != null }
                                }
                                if (row != null) scrollGate.withLock { latestRowOf[kept.key]?.let { KeptPlaces.goTo(list, it, kept) } }
                            } else if (chat) scrollGate.withLock { list.scrollToFoot(latestRows) }
                        }
                    }
                    KeptPlaces.follow(placeKey, list, chat) { it is String && latestRowOf.containsKey(it) }
                }
                // More are drawn as their button comes into view, as the web's: scrolling goes on into them. Not while
                // the list opens (drawn from its top for a moment), and, in a chat, keeping the entry at the top where
                // it is, as they come in above it.
                val nearMore by remember(list) { derivedStateOf { list.layoutInfo.visibleItemsInfo.any { it.key == MORE_KEY } } }
                // Again after each is drawn and the place kept, while the button is still in view. Run apart from this
                // effect, which drawing more starts again: cancelled midway, the place wasn't kept, the button stayed in
                // view, and it drew on and on to the first entry.
                var loadingMore by remember { mutableStateOf(false) }
                LaunchedEffect(nearMore, settled, loadingMore) {
                    if (!nearMore || !settled || loadingMore) return@LaunchedEffect
                    loadingMore = true
                    listScope.launch {
                        try {
                            val keep = list.layoutInfo.visibleItemsInfo.firstOrNull { (it.key as? String)?.let(latestRowOf::containsKey) == true }
                            val before = list.layoutInfo.totalItemsCount
                            shown += PAGE_SIZE
                            if (chat && keep != null) {
                                // Once the longer list is laid out, with the rows it has now.
                                withTimeoutOrNull(2_000) {
                                    snapshotFlow { list.layoutInfo.totalItemsCount }.first { it != before }
                                }
                                latestRowOf[keep.key as String]?.let {
                                    scrollGate.withLock {
                                        latestRowOf[keep.key as String]?.let { row ->
                                            list.scrollToItem(row)
                                            list.scrollBy(-keep.offset.toFloat())
                                        }
                                    }
                                }
                            }
                        } finally {
                            loadingMore = false
                        }
                    }
                }
                // Scroll-anchor stability: keep what's being read in a chat steady while entries or media load above,
                // and stay at the newest end when already at the foot (matching the web's `useHoldPlace`).
                var anchorKey by remember(filter) { mutableStateOf<String?>(null) }
                var anchorOffset by remember(filter) { mutableIntStateOf(0) }
                var anchorAtFoot by remember(filter) { mutableStateOf(chat) }
                val footThresholdPx = with(LocalDensity.current) { 40.dp.toPx() }
                LaunchedEffect(list, chat, filter) {
                    snapshotFlow {
                        val info = list.layoutInfo
                        val vis = info.visibleItemsInfo
                        if (vis.isEmpty()) Triple<String?, Int, Boolean>(null, 0, chat)
                        else {
                            val last = vis.last()
                            val atFoot = chat && last.index >= info.totalItemsCount - 1 && (last.offset + last.size - info.viewportEndOffset) <= footThresholdPx
                            val firstEntry = vis.firstOrNull { (it.key as? String)?.let(latestRowOf::containsKey) == true }
                            Triple(firstEntry?.key as? String, firstEntry?.offset ?: 0, atFoot)
                        }
                    }.collect { (k, off, atFoot) ->
                        anchorKey = k
                        anchorOffset = off
                        anchorAtFoot = atFoot
                    }
                }
                LaunchedEffect(rows, dayUnits) {
                    if (!chat || !settled || loadingMore || rows <= 0) return@LaunchedEffect
                    if (anchorAtFoot) {
                        scrollGate.withLock {
                            if (!settled || loadingMore || !anchorAtFoot) return@withLock
                            list.scrollToFoot(latestRows)
                        }
                    } else {
                        val k = anchorKey ?: return@LaunchedEffect
                        val savedOffset = anchorOffset
                        if (latestRowOf[k] == null) return@LaunchedEffect
                        scrollGate.withLock {
                            if (!settled || loadingMore || anchorAtFoot || anchorKey != k) return@withLock
                            val refreshedRow = latestRowOf[k] ?: return@withLock
                            val current = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == k }
                            if (current == null || abs(current.offset - savedOffset) > 2) {
                                list.scrollToItem(refreshedRow, -savedOffset)
                            }
                        }
                    }
                }
                val tgScroll = openVault?.id?.let { TelegramLiveService.scrollState[it] }
                val tgChatId = openVault?.chat?.telegram?.chat
                // Tell TelegramLiveService which coming media messages are currently on screen so they download first.
                LaunchedEffect(list, tgChatId, dayUnits) {
                    val cid = tgChatId ?: return@LaunchedEffect
                    val byId = model.index.byId
                    snapshotFlow {
                        val vis = list.layoutInfo.visibleItemsInfo
                        val mid = (list.layoutInfo.viewportStartOffset + list.layoutInfo.viewportEndOffset) / 2
                        vis.sortedBy { abs((it.offset + it.size / 2) - mid) }
                            .mapNotNull { info ->
                                val key = info.key as? String ?: return@mapNotNull null
                                val c = byId[key] ?: return@mapNotNull null
                                val tg = c.telegram
                                if (tg != null && tg.chat == cid && tg.coming != null) tg.id else null
                            }
                    }.collect { ids ->
                        if (ids.isNotEmpty()) TelegramLiveService.wantFiles(cid, ids)
                    }
                }
                // Auto-fetch earlier 50 messages from Telegram when approaching the top of an "As I scroll" linked chat.
                val nearTopForTg by remember(list) {
                    derivedStateOf {
                        val first = list.layoutInfo.visibleItemsInfo.firstOrNull()?.index ?: Int.MAX_VALUE
                        first <= 12
                    }
                }
                val hiddenAboveCount = if (chat) maxOf(0, all.size - visible.size) else 0
                LaunchedEffect(nearTopForTg, hiddenAboveCount, tgScroll?.complete, tgScroll?.loading, openVault?.id) {
                    val vid = openVault?.id ?: return@LaunchedEffect
                    if (chat && nearTopForTg && hiddenAboveCount < dev.notesapp.core.TelegramImport.SCROLL_PAGE && tgScroll != null && !tgScroll.complete && !tgScroll.loading) {
                        TelegramLiveService.askForEarlier(model, vid)
                    }
                }
                var openStories by androidx.compose.runtime.saveable.rememberSaveable(openReadableId, model.accountId) { mutableStateOf(emptyList<String>()) }
                val feedCard: @Composable (dev.notesapp.core.Card, RankedFeedItem?, FeedCardPlace) -> Unit = { card, ranked, place ->
                    val cardVault = openReadableVault ?: vaultById[card.vaultId]
                    val allowCardAi = FeedInteractionsStore.canInteractWithFeedCard(
                        card,
                        cardVault,
                        model.viewOnly,
                    )
                    val cardAi = if (allowCardAi) {
                        val rawAi = feedCardAiById[card.id]
                        if (rawAi != null && rawAi.lang.isNotBlank()) {
                            val expectedLang = dev.notesapp.core.FeedDigest.resolveFeedCardSummaryLang(
                                spaceSummaryLang = cardVault?.chat?.feed?.summaryLang,
                                profileLang = feedProfileLang,
                                deviceLang = FeedAutoSummarizeCache.canonicalDeviceLang(),
                                card = card,
                            )
                            if (dev.notesapp.core.TranslationCore.sameLanguageCode(rawAi.lang, expectedLang)) rawAi else null
                        } else rawAi
                    } else null
                    FeedPostCard(
                        card = card,
                        vault = cardVault,
                        isRead = card.id in model.readFeedIds,
                        liveCommentCount = model.liveFeedCommentCounts[card.id],
                        onOpen = {
                            FeedSignalCollector.markEngaged(model.accountId, card.id)
                            model.openFeedPost(card)
                        },
                        onOpenComments = {
                            FeedSignalCollector.markEngaged(model.accountId, card.id)
                            model.openFeedPost(card, atComments = true)
                        },
                        onFilterSource = { FeedDigest.feedSourceKey(card.feed).takeIf { it.isNotEmpty() }?.let { pickSource(it) } },
                        onFilterCategory = { pickCategory(FeedCategoryPick(it, FeedDigest.feedSourceKey(card.feed).takeIf(String::isNotEmpty))) },
                        onFilterTag = { tag -> pickedTag = tag.takeUnless { it.equals(pickedTag, ignoreCase = true) } },
                        onFilterTopic = { topic ->
                            val same = selectedTopic?.let { FeedDigest.feedLabelKey(it) == FeedDigest.feedLabelKey(topic) } == true
                            selectedTopic = topic.takeUnless { same }
                        },
                        aiSummary = cardAi,
                        allowAiExpand = allowCardAi,
                        onExpandSummary = {
                            FeedSignalCollector.track(
                                accountId = model.accountId,
                                card = card,
                                vault = cardVault,
                                viewOnly = model.viewOnly,
                                signal = "expand_summary",
                                api = model.api,
                                scope = model.scope,
                            )
                        },
                        ranked = ranked,
                        place = place,
                        onSelect = if (place == FeedCardPlace.LATEST) ({ picked = setOf(card.id) }) else null,
                        sayTakenBack = feedMode == FeedNewsroomMode.STREAM,
                    )
                }
                BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                    val colWidth = minOf(maxWidth, 720.dp) - 32.dp
                    val bubbleWidth = if (chatRoom) colWidth * 0.85f else colWidth
                    LazyColumn(Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter), state = list, contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(0.dp)) {
                        if (chat && tgScroll != null && !tgScroll.complete && tgScroll.loading && hiddenAboveCount == 0) {
                            item(key = "tg-earlier-spinner") { LoadingLine("Getting earlier messages from Telegram…") }
                        }
                        if (chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading earlier entries…") }
                        if (chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show earlier entries") } }
                        if (scheduledOnTop) {
                            item(key = "hdr-scheduled") {
                                Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                                    Text(
                                        "Scheduled",
                                        Modifier
                                            .clip(RoundedCornerShape(50))
                                            .background(Theme.sunken)
                                            .padding(horizontal = 12.dp, vertical = 4.dp),
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = Theme.muted,
                                    )
                                }
                            }
                            items(visibleScheduled, key = { "sched:${it.id}" }) { schedItem ->
                                ScheduledBubbleItem(
                                    item = schedItem,
                                    maxWidth = bubbleWidth,
                                    mine = chatRoom,
                                    showSpace = filter.vaultId == null,
                                )
                            }
                        }
                        val loadFailure = if (inFeedView && feedCanInteractEarly && feedMode != FeedNewsroomMode.STREAM) FeedInteractionsStore.loadFailureOf(model.accountId, openReadableId) else null
                        if (loadFailure != null) item(key = "feed-load-failure") {
                            FeedLoadFailure(loadFailure) { feedActionScope.launch { loadSummaries() } }
                        }
                        if (topCards != null) item(key = "feed-top-cards") {
                            FeedTopCardsView(topCards, feedTopState, openReadableId, feedCards) {
                                morningBriefing = true
                                showNewsroomSheet = true
                            }
                        }
                        for ((day, units) in dayUnits) {
                            if (showDayHeaders) {
                                item(key = "day:$day:${units.first().id}") {
                                    DayBadge(
                                        day = day,
                                        sort = effectiveSort,
                                        pick = if (chrome.showGenericFilterBar) {
                                            { if (DateKey.isKey(it)) pickDates = it }
                                        } else null,
                                    )
                                }
                            }
                            itemsIndexed(units, key = { _, u ->
                                when (u) {
                                    is StreamUnit.Single -> u.item.card.id
                                    is StreamUnit.Batch -> u.id
                                }
                            }) { idx, unit ->
                                val lead = when (unit) {
                                    is StreamUnit.Single -> unit.item
                                    is StreamUnit.Batch -> unit.items.first()
                                }
                                val tail = when (unit) {
                                    is StreamUnit.Single -> unit.item
                                    is StreamUnit.Batch -> unit.items.last()
                                }
                                val prev = if (idx > 0) when (val p = units[idx - 1]) {
                                    is StreamUnit.Single -> p.item
                                    is StreamUnit.Batch -> p.items.last()
                                } else null
                                val next = if (idx + 1 < units.size) when (val n = units[idx + 1]) {
                                    is StreamUnit.Single -> n.item
                                    is StreamUnit.Batch -> n.items.first()
                                } else null
                                val isUnreadStart = activeUnreadDivider != null && when (unit) {
                                    is StreamUnit.Single -> unit.item.card.id == activeUnreadDivider.beforeId
                                    is StreamUnit.Batch -> unit.items.any { it.card.id == activeUnreadDivider.beforeId }
                                }
                                val service = lead.card.isService
                                val mine = chatRoom && !service && SpacePresence.isOwnAuthor(lead.card.author?.id, model.accountId, openVault)
                                val grouped = !isUnreadStart && chat && prev != null && !service && !prev.card.isService &&
                                    prev.card.author?.id == lead.card.author?.id &&
                                    abs(lead.at - prev.at) <= BUBBLE_GROUP_WINDOW_MS
                                val groupedNext = chat && next != null && !service && !next.card.isService &&
                                    next.card.author?.id == tail.card.author?.id &&
                                    abs(next.at - tail.at) <= BUBBLE_GROUP_WINDOW_MS
                                androidx.compose.runtime.CompositionLocalProvider(
                                    LocalOneOnOne provides effectiveOneOnOne,
                                    LocalSpacePresence provides spacePresence,
                                    LocalTelegramPresence provides tgPresence,
                                    LocalSpaceMembers provides mentionMap,
                                ) {
                                    // The ranked views' posts are one surface, with lines between.
                                    val onSurface = inFeedView && feedMode != FeedNewsroomMode.STREAM && wallColumns == 0
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .then(
                                                if (onSurface) Modifier.feedSurface(first = lead === visible.first(), last = tail === visible.last(), feedEdgeToEdge())
                                                else Modifier.padding(top = if (grouped) 1.5.dp else 4.dp, bottom = if (groupedNext) 1.5.dp else 4.dp),
                                            ),
                                        horizontalAlignment = if (service) Alignment.CenterHorizontally else if (mine) Alignment.End else Alignment.Start,
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        if (isUnreadStart) {
                                            UnreadDividerBar(activeUnreadDivider!!.label)
                                        }
                                        when (unit) {
                                            is StreamUnit.Single -> {
                                                val item = unit.item
                                                if (item.card.isService) {
                                                    ServiceLineView(
                                                        item.card, item.at,
                                                        picked = item.card.id in picked,
                                                        picking = picked.isNotEmpty(),
                                                    ) {
                                                        if (!SpaceEvents.isEventLine(item.card.id)) {
                                                            picked = if (item.card.id in picked) picked - item.card.id else picked + item.card.id
                                                        }
                                                    }
                                                } else if (inFeedView && item.card.feed != null && picked.isEmpty()) {
                                                    val cardVault = openReadableVault ?: vaultById[item.card.vaultId]
                                                    val muteReason = dev.notesapp.core.FeedDisplay.feedMuteReason(item.card, cardVault?.chat?.feed)
                                                    val story = storyByPrimary[item.card.id]
                                                    if (muteReason != null && item.card.id !in peekedMuffled) {
                                                        FeedMuffledRow(muteReason, item.card.feed?.author, onSurface) { peekedMuffled = peekedMuffled + item.card.id }
                                                    } else if (story != null && (story.ribbon != null || story.exploratory)) {
                                                        FeedStoryCard(
                                                            story = story,
                                                            open = story.id in openStories,
                                                            onToggle = { openStories = if (story.id in openStories) openStories - story.id else openStories + story.id },
                                                        ) { ranked, place -> feedCard(ranked.card, ranked, place) }
                                                    } else {
                                                        feedCard(item.card, story?.primary, if (feedMode == FeedNewsroomMode.STREAM) FeedCardPlace.LATEST else FeedCardPlace.ALONE)
                                                    }
                                                } else if (inFeedView && item.card.feed != null) {
                                                    val id = item.card.id
                                                    val hidden = dev.notesapp.core.FeedDisplay.feedMuteReason(item.card, (openReadableVault ?: vaultById[item.card.vaultId])?.chat?.feed)
                                                    FeedPickableCard(id in picked, onSurface, onPick = { picked = if (id in picked) picked - id else picked + id }) {
                                                        if (hidden != null && id !in peekedMuffled) FeedMuffledRow(hidden, item.card.feed?.author, onSurface) {}
                                                        else feedCard(item.card, null, if (feedMode == FeedNewsroomMode.STREAM) FeedCardPlace.LATEST else FeedCardPlace.ALONE)
                                                    }
                                                } else if (MediaEntry.isPureMedia(item.card)) {
                                                    MediaBubbleView(
                                                        item.card, bubbleWidth,
                                                        picked = item.card.id in picked,
                                                        picking = picked.isNotEmpty(),
                                                        mine = mine,
                                                        grouped = grouped,
                                                        groupedNext = groupedNext,
                                                        highlighted = highlightedEntry == item.card.id,
                                                    ) {
                                                        picked = if (item.card.id in picked) picked - item.card.id else picked + item.card.id
                                                    }
                                                } else {
                                                    BubbleView(
                                                        item.card, bubbleWidth,
                                                        picked = item.card.id in picked,
                                                        picking = picked.isNotEmpty(),
                                                        mine = mine,
                                                        grouped = grouped,
                                                        groupedNext = groupedNext,
                                                        highlighted = highlightedEntry == item.card.id,
                                                    ) {
                                                        picked = if (item.card.id in picked) picked - item.card.id else picked + item.card.id
                                                    }
                                                }
                                                if (item.card.isStack && item.card.id in model.openStacks) StackCards(item.card, bubbleWidth)
                                            }
                                            is StreamUnit.Batch -> if (wallColumns > 0) {
                                                FeedWallRow(unit.items, wallColumns) { feedCard(it, null, FeedCardPlace.WALL) }
                                            } else {
                                                MediaBatchBubbleView(
                                                    unit.items, bubbleWidth,
                                                    picked = picked,
                                                    picking = picked.isNotEmpty(),
                                                    mine = mine,
                                                    grouped = grouped,
                                                    groupedNext = groupedNext,
                                                    highlightedId = highlightedEntry,
                                                ) { cid ->
                                                    picked = if (cid in picked) picked - cid else picked + cid
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if (scheduleView && visibleScheduled.isNotEmpty() && !scheduledOnTop) {
                            item(key = "hdr-scheduled") {
                                Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                                    Text(
                                        "Scheduled",
                                        Modifier
                                            .clip(RoundedCornerShape(50))
                                            .background(Theme.sunken)
                                            .padding(horizontal = 12.dp, vertical = 4.dp),
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = Theme.muted,
                                    )
                                }
                            }
                            items(visibleScheduled, key = { "sched:${it.id}" }) { schedItem ->
                                ScheduledBubbleItem(
                                    item = schedItem,
                                    maxWidth = bubbleWidth,
                                    mine = chatRoom,
                                    showSpace = filter.vaultId == null,
                                )
                            }
                        }
                        if (!chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show more entries") } }
                        if (!chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading more entries…") }
                        if (all.isEmpty() && visibleScheduled.isEmpty() && model.loaded) {
                            item {
                                when {
                                    inFeedView && hasFeedPosts && feedMode.nothingFound != null -> Text(
                                        feedMode.nothingFound.orEmpty(),
                                        Modifier.fillMaxWidth().padding(vertical = 36.dp, horizontal = 24.dp),
                                        color = Theme.muted,
                                        fontSize = 14.sp,
                                        textAlign = TextAlign.Center,
                                    )
                                    inFeedView && !effectiveShowSensitive && !savedOnly && sensitiveHiddenCount > 0 -> {
                                        Column(
                                            Modifier.fillMaxWidth().padding(vertical = 36.dp, horizontal = 24.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Text(
                                                "$sensitiveHiddenCount ${if (sensitiveHiddenCount == 1) "post from sensitive boards is" else "posts from sensitive boards are"} hidden.",
                                                color = Theme.muted,
                                                fontSize = 14.sp,
                                            )
                                            androidx.compose.material3.OutlinedButton(onClick = { showSensitive = true }) {
                                                Text("Show sensitive")
                                            }
                                        }
                                    }
                                    inFeedView && readFilter == FeedReadFilter.UNREAD && hiddenReadCount > 0 -> {
                                        Column(
                                            Modifier.fillMaxWidth().padding(vertical = 36.dp, horizontal = 24.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Text(
                                                "You’re all caught up ($hiddenReadCount read ${if (hiddenReadCount == 1) "post" else "posts"}).",
                                                color = Theme.muted,
                                                fontSize = 14.sp,
                                            )
                                            androidx.compose.material3.OutlinedButton(onClick = { readFilter = FeedReadFilter.READ }) {
                                                Text("Show read posts")
                                            }
                                        }
                                    }
                                    inFeedView -> {
                                        val hasFeedFilters = selectedSourceKey != null ||
                                            readFilter != chrome.defaultFeedReadFilter ||
                                            timeRange != FeedTimeRange.ALL ||
                                            selectedTopic != null ||
                                            genderFilter != FeedGenderFilter.ALL ||
                                            pinnedOnly ||
                                            savedOnly ||
                                            pickedCategory != null ||
                                            pickedTag != null
                                        Column(
                                            Modifier.fillMaxWidth().padding(vertical = 36.dp, horizontal = 24.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            if (searching) {
                                                Text("Nothing found", fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text)
                                            }
                                            Text(
                                                when {
                                                    searching -> "Try other words."
                                                    readFilter == FeedReadFilter.READ -> "No read posts yet."
                                                    pickedTag != null -> if (isAllFeedsView) "No synced posts are tagged #$pickedTag." else "No synced posts in this Space are tagged #$pickedTag."
                                                    noneOnTopic -> "No posts labeled #$selectedTopic match your current filters."
                                                    hasFeedFilters -> "No feed posts match the current filters."
                                                    isAllFeedsView -> "No feed posts yet. Create a Feed Space from + New space → From a feed source to subscribe to PTT, Dcard, RSS, or social feeds."
                                                    else -> "No feed posts yet. Add or sync a feed source in this space’s settings to start reading."
                                                },
                                                color = Theme.muted,
                                                fontSize = 14.sp,
                                                textAlign = TextAlign.Center,
                                            )
                                            if (!hasFeedFilters && !searching && !model.viewOnly && openReadableVault?.isAdmin == true) {
                                                androidx.compose.material3.Button(onClick = {
                                                    model.page = Page.SpaceSettings(openReadableVault.id, SpaceSettingsSection.Feeds)
                                                }) {
                                                    Text("Manage feed sources")
                                                }
                                            }
                                            if (hasFeedFilters && !searching) {
                                                androidx.compose.material3.OutlinedButton(onClick = {
                                                    selectedSourceKey = null
                                                    readFilter = chrome.defaultFeedReadFilter
                                                    model.refreshFeedSessionReadSnapshot(feedScopeKey)
                                                    timeRange = FeedTimeRange.ALL
                                                    selectedTopic = null
                                                    genderFilter = FeedGenderFilter.ALL
                                                    pinnedOnly = false
                                                    savedOnly = false
                                                    showSensitive = false
                                                    pickedCategory = null
                                                    pickedTag = null
                                                }) {
                                                    Text("Clear filters")
                                                }
                                            }
                                        }
                                    }
                                    else -> EmptyJournal(filter, searching)
                                }
                            }
                        }
                    }
                    val railDays = remember(all) { all.map { it.day } }
                    val railIds = remember(all) { all.map { it.card.id } }
                    if (!partial && showDayHeaders) LazyRail(list, railDays, railIds, { dayLabel(it, effectiveSort, model) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd), scrollGate = scrollGate) { index ->
                        // Past those drawn: draw on to it, as the web's.
                        val need = if (chat) all.size - index else index + 1
                        if (need > shown) shown = minOf(all.size, need + PAGE_SIZE / 2)
                    }
                    // A round button back to the newest entries, as the web's `ScrollJump`: once the list is more than
                    // 400 dp from the end it opens at (the foot in a chat, the top otherwise), just above the box.
                    val awayPx = with(LocalDensity.current) { 400.dp.toPx() }
                    val away by remember(chat, awayPx) {
                        derivedStateOf {
                            val info = list.layoutInfo
                            val shownRows = info.visibleItemsInfo
                            if (shownRows.isEmpty()) return@derivedStateOf false
                            // Rows not drawn are taken as tall as those drawn, on average.
                            val rowSize = shownRows.sumOf { it.size }.toFloat() / shownRows.size
                            if (chat) {
                                val last = shownRows.last()
                                (info.totalItemsCount - 1 - last.index) * rowSize + (last.offset + last.size - info.viewportEndOffset) > awayPx
                            } else list.firstVisibleItemIndex * rowSize + list.firstVisibleItemScrollOffset > awayPx
                        }
                    }
                    // A feed only being read has neither button.
                    if (!inFeedView || !model.viewOnly && picked.isEmpty()) Column(
                        // end = 48.dp clears the LazyRail drawn along the end edge.
                        Modifier.align(Alignment.BottomEnd).padding(end = 48.dp, bottom = 10.dp).zIndex(11f),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (inFeedView && (away || pendingReadSweepCount > 0 || refreshingFeed)) {
                            FeedRefreshButton(pendingReadSweepCount, refreshingFeed) { handleRefreshFeedView() }
                        }
                        if (away) ScrollJump(chat) {
                            listScope.launch {
                                scrollGate.withLock {
                                    if (chat) list.scrollToFoot(latestRows) else list.scrollToItem(0)
                                }
                            }
                        }
                    }
                }
                val typingText = remember(spacePresence, tgPresence) {
                    val sharedTyping = spacePresence?.typing?.takeIf { it.isNotEmpty() }?.let { SpacePresence.formatTyping(it) }.orEmpty()
                    if (sharedTyping.isNotEmpty()) sharedTyping
                    else tgPresence?.typing?.takeIf { it.isNotEmpty() }?.let { SpacePresence.formatTelegramTyping(it) }.orEmpty()
                }
                if (picked.isEmpty() && !model.viewOnly && typingText.isNotEmpty()) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(typingText, fontSize = 12.sp, color = Theme.muted, fontWeight = FontWeight.Medium)
                    }
                }
                when {
                    picked.isNotEmpty() -> BatchBar(picked, all.map { it.card.id }) { picked = it }
                    chrome.showFeedNewsroom -> Unit
                    model.viewOnly -> ViewOnlyBar()
                    chrome.showReadOnlyBar && openVault != null -> {
                        Box(
                            Modifier.fillMaxWidth().background(Theme.surface).navigationBarsPadding().padding(horizontal = 16.dp, vertical = 14.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                if (openVault.chat?.onlyAdminsPost == true && openVault.role != "viewer") "Only admins can post in this space." else "You have view-only access to this space.",
                                fontSize = 13.sp,
                                color = Theme.muted,
                            )
                        }
                    }
                    chrome.showComposer -> JournalBox(
                        filter,
                        onSent = { unreadDismissed = unreadSnapVisit },
                        typingVaultId = if (isSharedOpen) openReadableVault?.id else null,
                        telegramTypingVaultId = if (isTgOpen) openReadableVault?.id else null,
                        members = spaceMembers,
                        vaultAlias = openReadableVault?.my_alias,
                    )
                }
            }
        }
    }
    pickDates?.let { start -> DatesDialog(filter, start.ifEmpty { null }, setFilter) { pickDates = null } }
    if (showNotify && liveSharedVault != null) VaultNotifyDialog(liveSharedVault.id) { showNotify = false }
    if (showRoomInfo && liveSharedVault != null) {
        RoomInfoSheet(
            vault = liveSharedVault,
            presence = spacePresence,
            members = spaceMembers,
            onDismiss = { showRoomInfo = false },
            onOpenNotify = { showNotify = true },
            onOpenSettings = { showRoomSettings = true },
        )
    }
    if (showRoomSettings && liveSharedVault != null) {
        androidx.compose.ui.window.Dialog(
            onDismissRequest = { showRoomSettings = false },
            properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        ) {
            SyncDialogSystemBars()
            // Dialog draws edge-to-edge without the main window's top banner, so TopBar needs full status-bar padding.
            androidx.compose.runtime.CompositionLocalProvider(LocalUnderBanner provides false) {
                VaultDetail(liveSharedVault.id) { showRoomSettings = false }
            }
        }
    }
    if (showAllPinned && pinnedEntries.isNotEmpty()) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { showAllPinned = false },
            title = { Text("Pinned messages (${pinnedEntries.size})") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (entry in pinnedEntries) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(Theme.sunken)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                if (!oneOnOne && entry.author?.name != null) "${entry.author?.name}: ${entry.displayTitle}" else entry.displayTitle,
                                Modifier
                                    .weight(1f)
                                    .clickable {
                                        showAllPinned = false
                                        model.jumpToEntry = entry.id to ((model.jumpToEntry?.second ?: 0) + 1)
                                    },
                                fontSize = 14.sp,
                                color = Theme.text,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (model.canPin(entry)) {
                                TextButton(onClick = {
                                    model.togglePin(entry, false)
                                    if (pinnedEntries.size <= 1) showAllPinned = false
                                }) { Text("Unpin") }
                            }
                        }
                    }
                }
            },
            containerColor = Theme.raised,
            confirmButton = { TextButton(onClick = { showAllPinned = false }) { Text("Done") } },
        )
    }
}

private fun dayGroups(items: List<StreamItem>): List<Pair<String, List<StreamItem>>> {
    val out = mutableListOf<Pair<String, MutableList<StreamItem>>>()
    for (item in items) {
        if (out.lastOrNull()?.first == item.day) out.last().second.add(item) else out.add(item.day to mutableListOf(item))
    }
    return out
}

@Composable
fun MenuCheck(label: String, checked: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Normal) }, onClick = onClick,
        trailingIcon = { if (checked) Icon(Icons.Outlined.Check, null, tint = Theme.accent) },
    )
}

/** What a day (or a group sort's tag) is called, on its badge and on the rail. */
private fun dayLabel(day: String, sort: StreamFilter.Sort, model: AppModel): String = when {
    sort is StreamFilter.Sort.Group -> model.card(day)?.displayTitle ?: "No tag"
    day.isEmpty() -> "No due date"
    else -> DateKey.relativeDay(day, model.today)
}

/** A day's badge over its entries, pinned under the title bar while they scroll past. Pressing it opens the date picker there when [pick] is non-null. */
@Composable
fun DayBadge(
    day: String,
    sort: StreamFilter.Sort,
    alignment: Alignment = Alignment.Center,
    pick: ((String) -> Unit)? = null,
) {
    val model = LocalModel.current
    val label = dayLabel(day, sort, model)
    Box(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 2.dp), contentAlignment = alignment) {
        Text(
            label,
            Modifier
                .shadow(2.dp, RoundedCornerShape(50))
                .clip(RoundedCornerShape(50))
                .background(Theme.sunken)
                .then(if (pick != null) Modifier.clickable { pick(day) } else Modifier)
                .padding(horizontal = 10.dp, vertical = 2.dp),
            fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted,
        )
    }
}

/** Horizontal "N unread messages" separator shown above the first unread entry when opening a chat space. */
@Composable
private fun UnreadDividerBar(label: String) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        androidx.compose.material3.HorizontalDivider(Modifier.weight(1f), color = Theme.accent.copy(alpha = 0.45f))
        Text(
            label,
            Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(Theme.accentSoft)
                .padding(horizontal = 10.dp, vertical = 2.dp),
            fontSize = 11.5.sp, lineHeight = 16.sp,
            fontWeight = FontWeight.SemiBold,
            color = Theme.accent,
        )
        androidx.compose.material3.HorizontalDivider(Modifier.weight(1f), color = Theme.accent.copy(alpha = 0.45f))
    }
}

/** A quiet line in a list, saying what's still being read. */
@Composable
private fun LoadingLine(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(vertical = 10.dp), color = Theme.muted, fontSize = 13.sp, textAlign = TextAlign.Center)
}

/** In place of what needs every card, while they're read at launch. */
@Composable
fun LoadingNotes(modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().padding(top = 60.dp), contentAlignment = Alignment.TopCenter) {
        Text("Loading your notes…", color = Theme.muted)
    }
}

private fun createTemplate(model: AppModel, filter: StreamFilter) {
    val targetVault = filter.vaultId ?: model.quickNotesVault?.id ?: model.mainVault?.id
    val targetVaultObj = targetVault?.let { model.vault(it) }
    when {
        targetVault != null && targetVault in model.lockedVaults -> model.say("Unlock the space first.")
        targetVaultObj != null && !targetVaultObj.isWritableTarget(model.lockedVaults) -> model.say("You can't post in this space.")
        else -> model.perform { repo ->
            val created = repo.createEntry(
                todo = false,
                title = "",
                content = Doc.empty,
                tags = listOfNotNull(filter.tagId),
                vaultId = targetVault,
                extra = jobj("template" to j(true)),
            )
            model.openEntry = created.id
        }
    }
}

@Composable
private fun TemplateGallery(
    items: List<StreamItem>,
    filter: StreamFilter,
    searching: Boolean,
    picked: Set<String>,
    onPickedChange: (Set<String>) -> Unit,
    modifier: Modifier = Modifier,
) {
    val model = LocalModel.current
    val galleryColumns = if (LocalCompactLayout.current) 1 else 2
    Column(modifier.fillMaxWidth()) {
        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
            LazyVerticalGrid(
                columns = GridCells.Fixed(galleryColumns),
                modifier = Modifier
                    .fillMaxHeight()
                    .widthIn(max = 840.dp)
                    .fillMaxWidth()
                    .then(if (picked.isEmpty() && !model.viewOnly) Modifier.navigationBarsPadding().imePadding() else Modifier),
                contentPadding = PaddingValues(16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (items.isEmpty() && model.loaded) {
                    item(span = { GridItemSpan(maxLineSpan) }) {
                        EmptyTemplates(filter, searching)
                    }
                } else {
                    gridItems(items, key = { it.card.id }) { item ->
                        TemplateCard(
                            card = item.card,
                            picked = item.card.id in picked,
                            picking = picked.isNotEmpty(),
                        ) {
                            onPickedChange(if (item.card.id in picked) picked - item.card.id else picked + item.card.id)
                        }
                    }
                }
            }
        }
        when {
            picked.isNotEmpty() -> BatchBar(picked, items.map { it.card.id }, onPickedChange)
            model.viewOnly -> ViewOnlyBar()
        }
    }
}

@Composable
private fun EmptyTemplates(filter: StreamFilter, searching: Boolean) {
    Column(Modifier.fillMaxWidth().padding(top = 60.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(if (searching) Icons.Outlined.Search else Icons.Outlined.FileCopy, null, Modifier.size(40.dp), tint = Theme.muted)
        val heading = when {
            searching -> "Nothing found"
            filter.copy(template = false).isNarrowed -> "No matching templates"
            else -> "No templates yet"
        }
        val hint = when {
            searching -> "Try other words."
            filter.copy(template = false).isNarrowed -> "No templates match this filter."
            else -> "Create a template above or save any entry as a template from its menu."
        }
        Text(heading, fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
        Text(hint, color = Theme.muted, textAlign = TextAlign.Center)
    }
}

@Composable
private fun EmptyJournal(filter: StreamFilter, searching: Boolean) {
    Column(Modifier.fillMaxWidth().padding(top = 60.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(if (searching) Icons.Outlined.Search else Icons.Outlined.ChatBubbleOutline, null, Modifier.size(40.dp), tint = Theme.muted)
        val heading = when {
            searching -> "Nothing found"
            filter.isNarrowed -> "Nothing here"
            else -> "Nothing yet"
        }
        val hint = when {
            searching -> "Try other words."
            filter.reminder && (filter.has != null || filter.`when` != null || filter.tagId != null) -> "No scheduled messages or reminders match these filters."
            filter.reminder -> "No scheduled messages or reminders yet. Long-press any entry to set a reminder, or long-press Send to schedule a message."
            filter.isNarrowed -> "No entries match this filter."
            else -> "Write a note below, or [] for a todo."
        }
        Text(heading, fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
        Text(hint, color = Theme.muted)
    }
}

/** A page's search field, a row under the title bar. */
@Composable
fun PageSearchField(
    query: String,
    set: (String) -> Unit,
    placeholder: String = "Search",
    showCloseWhenEmpty: Boolean = true,
    close: () -> Unit,
) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().heightIn(min = 40.dp).clip(RoundedCornerShape(10.dp)).background(Theme.surface).border(1.dp, Theme.accent, RoundedCornerShape(10.dp)).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Theme.muted)
        BasicTextField(
            query, set, Modifier.weight(1f).focusRequester(focus), singleLine = true, textStyle = TextStyle(color = Theme.text, fontSize = 16.sp), cursorBrush = SolidColor(Theme.accent),
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (query.isEmpty()) Text(placeholder, color = Theme.muted, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    inner()
                }
            },
        )
        if (showCloseWhenEmpty || query.isNotEmpty()) {
            Icon(Icons.Outlined.Close, "Close search", Modifier.size(18.dp).clickable(onClick = close), tint = Theme.muted)
        }
    }
}

/** In the writing box's place while view only is on, as the web's: says so, with a way back to writing. */
@Composable
private fun ViewOnlyBar() {
    val model = LocalModel.current
    Row(
        Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 12.dp, vertical = 8.dp).clip(RoundedCornerShape(20.dp)).background(Theme.surface)
            .border(1.dp, Theme.line, RoundedCornerShape(20.dp)).padding(horizontal = 14.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(Icons.Outlined.Visibility, null, Modifier.size(20.dp), tint = Theme.muted)
        Text("View only. Entries can be read and copied, not changed.", Modifier.weight(1f), color = Theme.muted, fontSize = 15.sp)
        TextButton(onClick = { model.viewOnly = false }) { Text("Turn off") }
    }
}

/** The round button back to the end the journal opens at, as the web's `ScrollJump`. */
@Composable
private fun ScrollJump(down: Boolean, jump: () -> Unit) = RoundOverList(
    if (down) Icons.Outlined.ArrowDownward else Icons.Outlined.ArrowUpward,
    if (down) "Scroll to bottom" else "Scroll to top",
    onClick = jump,
)

/** Refresh within reach of the thumb, with a dot while posts read since the last one wait to go. */
@Composable
private fun FeedRefreshButton(reads: Int, refreshing: Boolean, refresh: () -> Unit) = Box {
    val hides = if (reads > 0) "hide $reads read ${if (reads == 1) "post" else "posts"}" else "scroll to top"
    RoundOverList(Icons.Outlined.Refresh, "Refresh feed & $hides", enabled = !refreshing, onClick = refresh)
    if (reads > 0) Box(Modifier.align(Alignment.TopEnd).zIndex(1f).size(9.dp).background(Theme.accent, androidx.compose.foundation.shape.CircleShape))
}

@Composable
private fun RoundOverList(icon: ImageVector, description: String, enabled: Boolean = true, onClick: () -> Unit) {
    androidx.compose.material3.Surface(
        onClick = onClick,
        modifier = Modifier.size(38.dp),
        enabled = enabled,
        shape = androidx.compose.foundation.shape.CircleShape,
        color = Theme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, Theme.line),
        shadowElevation = 3.dp,
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, description, Modifier.size(20.dp), tint = if (enabled) Theme.muted else Theme.muted.copy(alpha = 0.5f))
        }
    }
}

/** The key of the button for more entries at the end of what's drawn, which draws them as it comes into view. */
private const val MORE_KEY = "more"
