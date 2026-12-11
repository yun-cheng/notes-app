package dev.notesapp.app

import androidx.activity.compose.BackHandler
import androidx.compose.material.icons.automirrored.outlined.List
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import dev.notesapp.core.CardSearch
import dev.notesapp.core.DateKey
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.StreamItem
import dev.notesapp.core.StreamLabels
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.time.DayOfWeek
import java.time.format.TextStyle as DayStyle
import java.time.temporal.WeekFields
import java.util.Locale
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.Check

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
    var filter by remember { mutableStateOf(initial) }
    var searching by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var shown by remember(filter) { mutableIntStateOf(PAGE_SIZE) }
    var picked by remember { mutableStateOf(setOf<String>()) }
    var pickDates by remember { mutableStateOf<String?>(null) }
    val setFilter: (StreamFilter) -> Unit = { f ->
        filter = f
        model.page = Page.Journal(f)
    }

    val title = when {
        filter.archived -> if (filter.vaultId != null && !filter.across) "${model.vault(filter.vaultId!!)?.name ?: "Space"} · Archive" else "Archive"
        filter.template -> "Templates"
        filter.vaultId != null -> model.vault(filter.vaultId!!)?.name ?: "Space"
        filter.tagId != null -> model.card(filter.tagId!!)?.displayTitle ?: "Tag"
        // A view across spaces is named by what it shows: Due today, Waiting, a day.
        filter.status != null -> StreamLabels.status[filter.status!!] ?: "Todos"
        filter.`when` != null -> StreamLabels.`when`(filter.`when`!!, model.today)
        else -> "Journal"
    }
    // On a phone a space is the whole screen, as a chat is: its title bar goes back to the list of spaces, and has
    // room for its name rather than Tags and spaces and the account's picture.
    val space = openDrawer != null && filter.vaultId != null
    val folderScope = model.folderScope
    // Worked out again only when the cards, the filter or the day change, not on every redraw (a pick, a keystroke).
    // Until every card is read, the newest few hundred (`AppModel.preview`); what needs them all waits for the rest.
    val partial = !model.loaded
    val baseAll = remember(model.shown, filter, folderScope, model.today, model.sharedInto) { Stream.items(model.shown, model.scoped(filter), model.today, model.sharedInto) }
    val searchHits = if (searching && query.isNotBlank()) remember(model.index, model.readySearch, model.photoVision, model.readyPhotoText, query) {
        model.searchFor(query).map { it.card.id }.toSet()
    } else null
    var all = remember(baseAll, searchHits, model.shown.stackOf) {
        if (searchHits != null) baseAll.filter { it.card.id in searchHits } else Stream.foldStacks(baseAll, model.shown.stackOf)
    }
    // Whether the stream reads like a chat, newest at the bottom.
    val chat = filter.sort == StreamFilter.Sort.Written || filter.sort == StreamFilter.Sort.Edited
    val openVault = filter.vaultId?.let { model.vault(it) }
    val chatRoom = filter.sort == StreamFilter.Sort.Written && filter.board == null && openVault != null && openVault.isChatSpace && !openVault.isSavedMessages
    val oneOnOne = remember(openVault, model.shown, model.accountId) { openVault?.let { model.isOneOnOne(it) } == true }
    val liveSharedVault = filter.vaultId?.takeIf { it !in model.lockedVaults }?.let { model.vault(it) }?.takeIf { (it.members ?: 1) > 1 && it.withheld != true }
    LaunchedEffect(liveSharedVault?.id, liveSharedVault?.members, liveSharedVault?.name) {
        val vid = liveSharedVault?.id ?: return@LaunchedEffect
        model.loadSpaceEvents(vid)
    }
    val spaceEvents = if (liveSharedVault != null && filter.sort == StreamFilter.Sort.Written && !filter.archived && !filter.template && !filter.isNarrowed && !searching) {
        model.spaceEventsCache[liveSharedVault.id].orEmpty()
    } else emptyList()
    if (spaceEvents.isNotEmpty()) {
        all = remember(all, spaceEvents, model.accountId) { dev.notesapp.core.SpaceEvents.withEvents(all, spaceEvents, model.accountId) }
    }
    var highlightedEntry by remember { mutableStateOf<String?>(null) }
    var showNotify by remember { mutableStateOf(false) }
    var showRoomInfo by remember { mutableStateOf(false) }
    var pinnedIndex by remember(filter.vaultId) { mutableIntStateOf(0) }
    var showAllPinned by remember { mutableStateOf(false) }
    val pinnedEntries = remember(filter.vaultId, filter.archived, filter.template, filter.board, model.shown, model.lockedVaults, model.sharedInto) {
        val vid = filter.vaultId
        if (vid == null || vid in model.lockedVaults || filter.archived || filter.template || filter.board != null) emptyList()
        else model.shown.live
            .filter { it.isEntry && !it.archived && !it.template && it.pinnedAt != null && (it.vaultId == vid || model.sharedInto[it.id]?.contains(vid) == true) }
            .sortedByDescending { it.pinnedAt ?: 0L }
    }
    LaunchedEffect(filter) { model.replyingTo = null }
    // Mark the open shared vault read up to its newest entry.
    LaunchedEffect(liveSharedVault?.id, all.size, all.lastOrNull()?.card?.createdAt) {
        val vault = liveSharedVault ?: return@LaunchedEffect
        val latestAt = all.maxOfOrNull { it.card.createdAt } ?: 0L
        if (latestAt > 0L) model.markVaultSeen(vault.id, latestAt)
    }
    val visible = if (chat) all.takeLast(shown) else all.take(shown)
    val locked = filter.vaultId?.takeIf { it in model.lockedVaults }?.let { model.vault(it) }

    val memberLabel = liveSharedVault?.members?.let { "$it members" }
    val subtitle = when {
        picked.isNotEmpty() -> if (openDrawer == null && !partial) "of ${all.size}" else null
        memberLabel != null -> if (openDrawer == null && !partial) "$memberLabel · ${all.size}" else memberLabel
        openDrawer == null && !partial -> "${all.size}"
        else -> null
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        val inSpaceId = if (!filter.across) filter.vaultId else null
        val compact = openDrawer != null
        // The count sits beside the title on a wide screen, as on the web; a phone's bar shows member count for shared vaults.
        TopBar(
            title, openDrawer, status = false, subtitle = subtitle, filters = false,
            back = when {
                filter.archived && inSpaceId != null -> spaceBackAction(model, inSpaceId)
                space -> ({ model.page = Page.Journal(StreamFilter(sort = filter.sort)) })
                else -> null
            },
            search = if (searching) TopBarSearch(query, "Search $title", { query = it }) { searching = false; query = "" } else null,
        ) {
            // Picking, as the web's: Select all and Done in place of the page's buttons.
            if (picked.isNotEmpty()) {
                TextButton(onClick = { picked = all.map { it.card.id }.filterNot(dev.notesapp.core.SpaceEvents::isEventLine).toSet() }) { Text("Select all") }
                androidx.compose.material3.OutlinedButton(onClick = { picked = emptySet() }) { Text("Done") }
                return@TopBar
            }
            SyncBadge()
            IconButton(onClick = { model.viewOnly = !model.viewOnly }) {
                Icon(Icons.Outlined.Visibility, if (model.viewOnly) "Turn off view only" else "View only", tint = if (model.viewOnly) Theme.accent else Theme.muted)
            }
            if (liveSharedVault != null) {
                val silenced = liveSharedVault.notify?.isMuted() ?: false
                IconButton(onClick = { showNotify = true }) {
                    Icon(
                        if (silenced) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                        "Notifications: ${liveSharedVault.notify?.describe() ?: "All messages"}",
                        tint = if (silenced) Theme.muted else Theme.text,
                    )
                }
                IconButton(onClick = { showRoomInfo = true }) {
                    Icon(Icons.Outlined.Info, "About this space", tint = Theme.text)
                }
            }
            IconButton(onClick = { searching = !searching; if (!searching) query = "" }) { Icon(Icons.Outlined.Search, "Search", tint = Theme.text) }
            if (inSpaceId != null) {
                SpaceMenuButton(inSpaceId, here = if (filter.archived) SpacePlace.Archive else null)
            }
        }
        FilterRow(
            filter, setFilter, { pickDates = "" },
            mode = if (filter.archived) FilterRowMode.Archive else FilterRowMode.Journal,
            space = filter.vaultId == null || filter.across,
            end = {
                Row(Modifier.padding(end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    SortOrColumnsMenu(filter, setFilter, compact = compact)
                    LayoutMenu(if (filter.board != null) SpaceLayout.Board else SpaceLayout.List, filter, compact = compact, onlyLists = filter.archived || filter.template)
                }
            },
        )
        val roomDesc = liveSharedVault?.chat?.description
        if (roomDesc != null && !filter.archived && !filter.template) {
            Text(roomDesc, Modifier.padding(horizontal = 16.dp, vertical = 2.dp), fontSize = 12.sp, color = Theme.muted)
        }
        if (pinnedEntries.isNotEmpty()) {
            val safeIdx = pinnedIndex % pinnedEntries.size
            val currentPin = pinnedEntries[safeIdx]
            val pinPreview = if (oneOnOne) currentPin.displayTitle else (currentPin.author?.name?.let { "$it: ${currentPin.displayTitle}" } ?: currentPin.displayTitle)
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
        // Back closes the search, and then stops picking, before it leaves the page.
        BackHandler(searching) { searching = false; query = "" }
        BackHandler(picked.isNotEmpty()) { picked = emptySet() }
        when {
            locked != null -> UnlockView(locked, Modifier.weight(1f))
            // A search, a filter or a board needs every card: it waits for them, rather than showing too few.
            partial && (searching || filter.isFiltered || filter.board != null) -> LoadingNotes(Modifier.weight(1f))
            searching && query.isNotBlank() && model.readySearch == null -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { Text("Searching…", color = Theme.muted) }
            filter.board != null -> Box(Modifier.weight(1f)) { BoardView(filter, filter.board!!) }
            else -> {
                val list = rememberLazyListState()
                val listScope = rememberCoroutineScope()
                val groups = remember(visible) { dayGroups(visible) }
                val dayUnits = remember(groups) { groups.map { (day, items) -> day to dev.notesapp.core.MediaEntry.groupBatches(items) } }
                // Rows in the list, in order, for scrolling to an entry: a header and its units (mapping every batched card ID too).
                val rowOf = remember(dayUnits) {
                    val m = mutableMapOf<String, Int>()
                    var i = if (chat && all.size > visible.size) 1 else 0
                    for (g in dayUnits) {
                        i++
                        for (u in g.second) {
                            when (u) {
                                is dev.notesapp.core.MediaEntry.StreamUnit.Single -> m[u.item.card.id] = i++
                                is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> {
                                    for (it in u.items) m[it.card.id] = i
                                    i++
                                }
                            }
                        }
                    }
                    m
                }
                val rows = (if (chat && all.size > visible.size) 1 else 0) + dayUnits.sumOf { 1 + it.second.size }
                // Opening the keyboard to write keeps the newest entries in view, as a chat does.
                val typing = androidx.compose.foundation.layout.WindowInsets.isImeVisible
                LaunchedEffect(typing) { if (typing && chat) list.scrollToFoot(rows) }
                LaunchedEffect(model.lastSaved) { model.lastSaved?.let { id -> rowOf[id]?.let { list.animateScrollToItem(it) } } }
                // More are drawn as their button comes into view, as the web's: scrolling goes on into them. Not while
                // the list opens (drawn from its top for a moment), and, in a chat, keeping the entry at the top where
                // it is, as they come in above it.
                val latestRowOf by androidx.compose.runtime.rememberUpdatedState(rowOf)
                LaunchedEffect(model.jumpToEntry) {
                    val targetId = model.jumpToEntry?.first ?: return@LaunchedEffect
                    val at = all.indexOfFirst { it.card.id == targetId }
                    if (at >= 0) {
                        val need = if (chat) all.size - at else at + 1
                        if (need > shown) shown = minOf(all.size, need + 20)
                        val row = kotlinx.coroutines.withTimeoutOrNull(2_000) {
                            androidx.compose.runtime.snapshotFlow { latestRowOf[targetId] }.first { it != null }
                        }
                        if (row != null) {
                            list.scrollToItem(row)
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
                // Where it was left (`KeptPlaces`), drawn far enough to reach it; else a chat opens at its newest entry,
                // at the foot. From then on, where it is is kept.
                val placeKey = "${model.accountId} journal $filter"
                LaunchedEffect(filter, rows > 0) {
                    if (rows == 0) return@LaunchedEffect
                    val kept = KeptPlaces.place(placeKey)
                    val at = kept?.let { k -> all.indexOfFirst { it.card.id == k.key } } ?: -1
                    if (kept != null && at >= 0) {
                        val need = if (chat) all.size - at else at + 1
                        if (need > shown) shown = minOf(all.size, need + PAGE_SIZE / 2)
                        val row = kotlinx.coroutines.withTimeoutOrNull(2_000) {
                            androidx.compose.runtime.snapshotFlow { latestRowOf[kept.key] }.first { it != null }
                        }
                        if (row != null) KeptPlaces.goTo(list, row, kept)
                    } else if (chat) list.scrollToFoot(rows)
                    KeptPlaces.follow(placeKey, list, chat) { it is String && latestRowOf.containsKey(it) }
                }
                val nearMore by remember(list) { androidx.compose.runtime.derivedStateOf { list.layoutInfo.visibleItemsInfo.any { it.key == MORE_KEY } } }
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
                                kotlinx.coroutines.withTimeoutOrNull(2_000) {
                                    androidx.compose.runtime.snapshotFlow { list.layoutInfo.totalItemsCount }.first { it != before }
                                }
                                latestRowOf[keep.key as String]?.let { row -> list.scrollToItem(row); list.scrollBy(-keep.offset.toFloat()) }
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
                    androidx.compose.runtime.snapshotFlow {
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
                        list.scrollToFoot(rows)
                    } else {
                        val k = anchorKey ?: return@LaunchedEffect
                        val newRow = latestRowOf[k] ?: return@LaunchedEffect
                        val current = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == k }
                        if (current == null || kotlin.math.abs(current.offset - anchorOffset) > 2) {
                            list.scrollToItem(newRow, -anchorOffset)
                        }
                    }
                }
                val tgScroll = openVault?.id?.let { TelegramLiveService.scrollState[it] }
                val tgChatId = openVault?.chat?.telegram?.chat
                // Tell TelegramLiveService which coming media messages are currently on screen so they download first.
                LaunchedEffect(list, tgChatId, dayUnits) {
                    val cid = tgChatId ?: return@LaunchedEffect
                    val byId = model.index.byId
                    androidx.compose.runtime.snapshotFlow {
                        val vis = list.layoutInfo.visibleItemsInfo
                        val mid = (list.layoutInfo.viewportStartOffset + list.layoutInfo.viewportEndOffset) / 2
                        vis.sortedBy { kotlin.math.abs((it.offset + it.size / 2) - mid) }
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
                    androidx.compose.runtime.derivedStateOf {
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
                BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                    val bubbleWidth = (minOf(maxWidth, 720.dp) - 32.dp) * 0.85f
                    LazyColumn(Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter), state = list, contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(0.dp)) {
                        if (chat && tgScroll != null && !tgScroll.complete && tgScroll.loading && hiddenAboveCount == 0) {
                            item(key = "tg-earlier-spinner") { LoadingLine("Getting earlier messages from Telegram…") }
                        }
                        if (chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading earlier entries…") }
                        if (chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show earlier entries") } }
                        for ((day, units) in dayUnits) {
                            stickyHeader(key = "day:$day:${units.first().id}") {
                                DayBadge(day, filter.sort) { if (DateKey.isKey(it)) pickDates = it }
                            }
                            itemsIndexed(units, key = { _, u ->
                                when (u) {
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Single -> u.item.card.id
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> u.id
                                }
                            }) { idx, unit ->
                                val lead = when (unit) {
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Single -> unit.item
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> unit.items.first()
                                }
                                val tail = when (unit) {
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Single -> unit.item
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> unit.items.last()
                                }
                                val prev = if (idx > 0) when (val p = units[idx - 1]) {
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Single -> p.item
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> p.items.last()
                                } else null
                                val next = if (idx + 1 < units.size) when (val n = units[idx + 1]) {
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Single -> n.item
                                    is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> n.items.first()
                                } else null
                                val service = lead.card.isService
                                val mine = chatRoom && !service && lead.card.author?.id == model.accountId
                                val grouped = chat && prev != null && !service && !prev.card.isService &&
                                    prev.card.author?.id == lead.card.author?.id &&
                                    kotlin.math.abs(lead.at - prev.at) <= BUBBLE_GROUP_WINDOW_MS
                                val groupedNext = chat && next != null && !service && !next.card.isService &&
                                    next.card.author?.id == tail.card.author?.id &&
                                    kotlin.math.abs(next.at - tail.at) <= BUBBLE_GROUP_WINDOW_MS
                                androidx.compose.runtime.CompositionLocalProvider(LocalOneOnOne provides oneOnOne) {
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(top = if (grouped) 1.5.dp else 4.dp, bottom = if (groupedNext) 1.5.dp else 4.dp),
                                        horizontalAlignment = if (service) Alignment.CenterHorizontally else if (mine) Alignment.End else Alignment.Start,
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        when (unit) {
                                            is dev.notesapp.core.MediaEntry.StreamUnit.Single -> {
                                                val item = unit.item
                                                if (item.card.isService) {
                                                    ServiceLineView(
                                                        item.card, item.at,
                                                        picked = item.card.id in picked,
                                                        picking = picked.isNotEmpty(),
                                                    ) {
                                                        if (!dev.notesapp.core.SpaceEvents.isEventLine(item.card.id)) {
                                                            picked = if (item.card.id in picked) picked - item.card.id else picked + item.card.id
                                                        }
                                                    }
                                                } else if (dev.notesapp.core.MediaEntry.isPureMedia(item.card)) {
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
                                            is dev.notesapp.core.MediaEntry.StreamUnit.Batch -> {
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
                        if (!chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show more entries") } }
                        if (!chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading more entries…") }
                        if (all.isEmpty() && model.loaded) item { EmptyJournal(filter, searching) }
                    }
                    val railDays = remember(all) { all.map { it.day } }
                    val railIds = remember(all) { all.map { it.card.id } }
                    if (!partial) LazyRail(list, railDays, railIds, { dayLabel(it, filter.sort, model) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd)) { index ->
                        // Past those drawn: draw on to it, as the web's.
                        val need = if (chat) all.size - index else index + 1
                        if (need > shown) shown = minOf(all.size, need + PAGE_SIZE / 2)
                    }
                    // A round button back to the newest entries, as the web's `ScrollJump`: once the list is more than
                    // 400 dp from the end it opens at (the foot in a chat, the top otherwise), just above the box.
                    val awayPx = with(androidx.compose.ui.platform.LocalDensity.current) { 400.dp.toPx() }
                    val away by remember(chat, awayPx) {
                        androidx.compose.runtime.derivedStateOf {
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
                    if (away) ScrollJump(chat, Modifier.align(Alignment.BottomEnd).padding(end = 14.dp, bottom = 10.dp).zIndex(11f)) {
                        listScope.launch { if (chat) list.scrollToFoot(rows) else list.scrollToItem(0) }
                    }
                }
                if (picked.isNotEmpty()) BatchBar(picked, all.map { it.card.id }) { picked = it }
                else if (model.viewOnly) ViewOnlyBar()
                else if (openVault != null && !openVault.canPost) {
                    Box(
                        Modifier.fillMaxWidth().background(Theme.surface).padding(horizontal = 16.dp, vertical = 14.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            if (openVault.chat?.onlyAdminsPost == true && openVault.role != "viewer") "Only admins can post in this space." else "You have view-only access to this space.",
                            fontSize = 13.sp,
                            color = Theme.muted,
                        )
                    }
                }
                else JournalBox(filter)
            }
        }
    }
    pickDates?.let { start -> DatesDialog(filter, start.ifEmpty { null }, setFilter) { pickDates = null } }
    if (showNotify && liveSharedVault != null) VaultNotifyDialog(liveSharedVault.id) { showNotify = false }
    if (showRoomInfo && liveSharedVault != null) {
        androidx.compose.ui.window.Dialog(
            onDismissRequest = { showRoomInfo = false },
            properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false),
        ) {
            VaultDetail(liveSharedVault.id) { showRoomInfo = false }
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

/** A day's badge over its entries, pinned under the title bar while they scroll past. Pressing it opens the date picker there. */
/** What a day (or a group sort's tag) is called, on its badge and on the rail. */
fun dayLabel(day: String, sort: StreamFilter.Sort, model: AppModel): String = when {
    sort is StreamFilter.Sort.Group -> model.card(day)?.displayTitle ?: "No tag"
    day.isEmpty() -> "No due date"
    else -> DateKey.relativeDay(day, model.today)
}

@Composable
fun DayBadge(day: String, sort: StreamFilter.Sort, pick: (String) -> Unit) {
    val model = LocalModel.current
    val label = dayLabel(day, sort, model)
    Box(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 2.dp), contentAlignment = Alignment.Center) {
        Text(
            label,
            Modifier.shadow(2.dp, RoundedCornerShape(50)).clip(RoundedCornerShape(50)).background(Theme.sunken).clickable { pick(day) }.padding(horizontal = 10.dp, vertical = 2.dp),
            fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted,
        )
    }
}

/** A quiet line in a list, saying what's still being read. */
@Composable
fun LoadingLine(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(vertical = 10.dp), color = Theme.muted, fontSize = 13.sp, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
}

/** In place of what needs every card, while they're read at launch. */
@Composable
fun LoadingNotes(modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().padding(top = 60.dp), contentAlignment = Alignment.TopCenter) {
        Text("Loading your notes…", color = Theme.muted)
    }
}

@Composable
fun EmptyJournal(filter: StreamFilter, searching: Boolean) {
    Column(Modifier.fillMaxWidth().padding(top = 60.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(if (searching) Icons.Outlined.Search else Icons.Outlined.ChatBubbleOutline, null, Modifier.size(40.dp), tint = Theme.muted)
        Text(if (searching) "Nothing found" else if (filter.isNarrowed) "Nothing here" else "Nothing yet", fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
        Text(if (searching) "Try other words." else if (filter.isNarrowed) "No entries match this filter." else "Write a note below, or [] for a todo.", color = Theme.muted)
    }
}

/** A page's search field, a row under the title bar. */
@Composable
fun PageSearchField(query: String, set: (String) -> Unit, placeholder: String = "Search", close: () -> Unit) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().heightIn(min = 40.dp).clip(RoundedCornerShape(10.dp)).background(Theme.surface).border(1.dp, Theme.accent, RoundedCornerShape(10.dp)).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Theme.muted)
        BasicTextField(
            query, set, Modifier.weight(1f).focusRequester(focus), singleLine = true, textStyle = TextStyle(color = Theme.text, fontSize = 16.sp), cursorBrush = SolidColor(Theme.accent),
            decorationBox = { inner -> if (query.isEmpty()) Text(placeholder, color = Theme.muted, fontSize = 16.sp); inner() },
        )
        Icon(Icons.Outlined.Close, "Close search", Modifier.size(18.dp).clickable(onClick = close), tint = Theme.muted)
    }
}

/** In the writing box's place while view only is on, as the web's: says so, with a way back to writing. */
@Composable
fun ViewOnlyBar() {
    val model = LocalModel.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).clip(RoundedCornerShape(20.dp)).background(Theme.surface)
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
private fun ScrollJump(down: Boolean, modifier: Modifier, jump: () -> Unit) {
    androidx.compose.material3.Surface(
        onClick = jump,
        modifier = modifier.size(38.dp),
        shape = androidx.compose.foundation.shape.CircleShape,
        color = Theme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, Theme.line),
        shadowElevation = 3.dp,
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(
                if (down) Icons.Outlined.ArrowDownward else Icons.Outlined.ArrowUpward,
                if (down) "Scroll to bottom" else "Scroll to top",
                Modifier.size(20.dp),
                tint = Theme.muted,
            )
        }
    }
}

/** The key of the button for more entries at the end of what's drawn, which draws them as it comes into view. */
private const val MORE_KEY = "more"
