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
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.ViewKanban
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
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
        filter.archived -> "Archive"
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
    val scope = model.folderScope
    // Worked out again only when the cards, the filter or the day change, not on every redraw (a pick, a keystroke).
    // Until every card is read, the newest few hundred (`AppModel.preview`); what needs them all waits for the rest.
    val partial = !model.loaded
    var all = remember(model.shown, filter, scope, model.today, model.sharedInto) { Stream.items(model.shown, model.scoped(filter), model.today, model.sharedInto) }
    all = if (searching && query.isNotBlank()) {
        val hits = remember(model.index, model.readySearch, query) { model.searchFor(query).map { it.card.id }.toSet() }
        all.filter { it.card.id in hits }
    } else Stream.foldStacks(all, model.shown.stackOf)
    // Whether the stream reads like a chat, newest at the bottom.
    val chat = filter.sort == StreamFilter.Sort.Written || filter.sort == StreamFilter.Sort.Edited
    val chatRoom = filter.sort == StreamFilter.Sort.Written && filter.board == null && (filter.vaultId?.let { model.vault(it)?.members ?: 1 } ?: 1) > 1
    val liveSharedVault = filter.vaultId?.takeIf { it !in model.lockedVaults }?.let { model.vault(it) }?.takeIf { (it.members ?: 1) > 1 && it.withheld != true }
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
        // The count sits beside the title on a wide screen, as on the web; a phone's bar shows member count for shared vaults.
        TopBar(
            title, openDrawer, status = false, subtitle = subtitle, filters = !space,
            back = if (space) ({ model.page = Page.Journal(StreamFilter(sort = filter.sort)) }) else null,
        ) {
            // Picking, as the web's: Select all and Done in place of the page's buttons.
            if (picked.isNotEmpty()) {
                TextButton(onClick = { picked = all.map { it.card.id }.toSet() }) { Text("Select all") }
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
            SortMenu(filter, setFilter)
            if (openDrawer == null) BoardMenu(filter, setFilter)
        }
        FilterRow(filter, setFilter, { pickDates = "" }, space = false)
        val roomDesc = liveSharedVault?.chat?.description
        if (roomDesc != null && !filter.archived && !filter.template) {
            Text(roomDesc, Modifier.padding(horizontal = 16.dp, vertical = 2.dp), fontSize = 12.sp, color = Theme.muted)
        }
        if (pinnedEntries.isNotEmpty()) {
            val safeIdx = pinnedIndex % pinnedEntries.size
            val currentPin = pinnedEntries[safeIdx]
            val pinPreview = currentPin.author?.name?.let { "$it: ${currentPin.displayTitle}" } ?: currentPin.displayTitle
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
                        model.update(currentPin.id) { it.withPinnedAt(null) }
                        model.say("Unpinned")
                    }, Modifier.size(36.dp)) {
                        Icon(Icons.Outlined.Close, "Unpin", Modifier.size(16.dp), tint = Theme.muted)
                    }
                }
            }
        }
        VoiceBar()
        if (searching) PageSearchField(query, { query = it }) { searching = false; query = "" }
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
                val scope = rememberCoroutineScope()
                val groups = remember(visible) { dayGroups(visible) }
                // Rows in the list, in order, for scrolling to an entry: a header and its entries.
                val rowOf = remember(groups) {
                    val m = mutableMapOf<String, Int>()
                    var i = if (chat && all.size > visible.size) 1 else 0
                    for (g in groups) { i++; for (it in g.second) m[it.card.id] = i++ }
                    m
                }
                val rows = (if (chat && all.size > visible.size) 1 else 0) + groups.sumOf { 1 + it.second.size }
                // Opening the keyboard to write keeps the newest entries in view, as a chat does.
                val typing = androidx.compose.foundation.layout.WindowInsets.isImeVisible
                LaunchedEffect(typing) { if (typing && chat && rows > 0) { list.scrollToItem(rows - 1); list.scrollBy(100_000f) } }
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
                        val row = androidx.compose.runtime.snapshotFlow { latestRowOf[targetId] }.first { it != null }!!
                        list.scrollToItem(row)
                        highlightedEntry = targetId
                        kotlinx.coroutines.delay(2000)
                        if (highlightedEntry == targetId) highlightedEntry = null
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
                        val row = androidx.compose.runtime.snapshotFlow { latestRowOf[kept.key] }.first { it != null }!!
                        KeptPlaces.goTo(list, row, kept)
                    } else if (chat) { list.scrollToItem(rows - 1); list.scrollBy(100_000f) }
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
                    scope.launch {
                        try {
                            val keep = list.layoutInfo.visibleItemsInfo.firstOrNull { (it.key as? String)?.let(latestRowOf::containsKey) == true }
                            val before = list.layoutInfo.totalItemsCount
                            shown += PAGE_SIZE
                            if (chat && keep != null) {
                                // Once the longer list is laid out, with the rows it has now.
                                androidx.compose.runtime.snapshotFlow { list.layoutInfo.totalItemsCount }.first { it != before }
                                latestRowOf[keep.key as String]?.let { row -> list.scrollToItem(row); list.scrollBy(-keep.offset.toFloat()) }
                            }
                        } finally {
                            loadingMore = false
                        }
                    }
                }
                BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                    val bubbleWidth = if (maxWidth < 600.dp) {
                        if (chatRoom) (maxWidth - 32.dp) * 0.86f else maxWidth - 32.dp
                    } else minOf(560.dp, (minOf(maxWidth, 720.dp) - 32.dp) * 0.85f)
                    LazyColumn(Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter), state = list, contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading earlier entries…") }
                        if (chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show earlier entries") } }
                        for ((day, items) in groups) {
                            stickyHeader(key = "day:$day:${items.first().id}") {
                                DayBadge(day, filter.sort) { if (DateKey.isKey(it)) pickDates = it }
                            }
                            itemsIndexed(items, key = { _, it -> it.card.id }) { idx, item ->
                                val prev = if (idx > 0) items[idx - 1] else null
                                val mine = chatRoom && item.card.author?.id == model.accountId
                                val grouped = item.card.author != null &&
                                    prev?.card?.author?.id == item.card.author?.id &&
                                    kotlin.math.abs(item.at - (prev?.at ?: 0L)) <= 5 * 60_000L
                                Column(
                                    Modifier.fillMaxWidth(),
                                    horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    BubbleView(
                                        item.card, bubbleWidth,
                                        picked = item.card.id in picked,
                                        picking = picked.isNotEmpty(),
                                        mine = mine,
                                        grouped = grouped,
                                        highlighted = highlightedEntry == item.card.id,
                                    ) {
                                        picked = if (item.card.id in picked) picked - item.card.id else picked + item.card.id
                                    }
                                    EntryAttachments(item.card)
                                    if (item.card.isStack && item.card.id in model.openStacks) StackCards(item.card, bubbleWidth)
                                }
                            }
                        }
                        if (!chat && all.size > visible.size) item(key = MORE_KEY) { TextButton(onClick = { shown += PAGE_SIZE }, Modifier.fillMaxWidth()) { Text("Show more entries") } }
                        if (!chat && partial) item { LoadingLine(if (all.isEmpty()) "Loading your notes…" else "Loading more entries…") }
                        if (all.isEmpty() && model.loaded) item { EmptyJournal(filter, searching) }
                    }
                    if (!partial) LazyRail(list, all.map { it.day }, all.map { it.card.id }, { dayLabel(it, filter.sort, model) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd)) { index ->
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
                        scope.launch { if (chat) { list.scrollToItem(rows - 1); list.scrollBy(100_000f) } else list.scrollToItem(0) }
                    }
                }
                val activeVault = filter.vaultId?.let { model.vault(it) }
                if (picked.isNotEmpty()) BatchBar(picked, all.map { it.card.id }) { picked = it }
                else if (model.viewOnly) ViewOnlyBar()
                else if (activeVault != null && !activeVault.canPost) {
                    Box(
                        Modifier.fillMaxWidth().background(Theme.surface).padding(horizontal = 16.dp, vertical = 14.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            if (activeVault.chat?.onlyAdminsPost == true && activeVault.role != "viewer") "Only admins can post in this space." else "You have view-only access to this space.",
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
                                entry.author?.name?.let { "$it: ${entry.displayTitle}" } ?: entry.displayTitle,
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
                                    model.update(entry.id) { it.withPinnedAt(null) }
                                    model.say("Unpinned")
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
private fun SortMenu(filter: StreamFilter, set: (StreamFilter) -> Unit) {
    val model = LocalModel.current
    var open by remember { mutableStateOf(false) }
    val groups = model.index.tagGroups.groups
    Box {
        if (filter.board == null) {
            IconButton(onClick = { open = true }) { Icon(Icons.Outlined.SwapVert, StreamLabels.sort(filter.sort, groups), tint = Theme.text) }
            DropdownMenu(open, { open = false }) {
                for ((sort, label) in StreamLabels.sorts) MenuCheck(label, filter.sort == sort) { set(filter.copy(sort = sort)); open = false }
                for (g in groups.filter { it.ordered }) {
                    val s = StreamFilter.Sort.Group(g.id)
                    MenuCheck("By ${g.title.lowercase()}", filter.sort == s) { set(filter.copy(sort = s)); open = false }
                }
                // The board is picked here too, as on the web, where a phone has no room for its own button.
                HorizontalDivider(color = Theme.line)
                Text("Board", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                MenuCheck("Board by todo state", false) { set(filter.copy(board = "state")); open = false }
                for (g in groups.filter { it.members.isNotEmpty() }) MenuCheck("Board by ${g.title.lowercase()}", false) { set(filter.copy(board = g.id)); open = false }
            }
        } else {
            // On the board, in the sort's place: what the columns are, as the web's.
            IconButton(onClick = { open = true }) { Icon(Icons.Outlined.ViewKanban, "Columns", tint = Theme.accent) }
            DropdownMenu(open, { open = false }) {
                Text("Columns", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                MenuCheck("List", false) { set(filter.copy(board = null)); open = false }
                MenuCheck("Todo state", filter.board == "state") { set(filter.copy(board = "state")); open = false }
                for (g in groups.filter { it.members.isNotEmpty() }) MenuCheck(g.title, filter.board == g.id) { set(filter.copy(board = g.id)); open = false }
            }
        }
    }
}

/** List or board, opening a board by todo state, as the web's switch on a computer; a phone has no room for it. */
@Composable
private fun BoardMenu(filter: StreamFilter, set: (StreamFilter) -> Unit) {
    IconButton(onClick = { set(filter.copy(board = if (filter.board == null) "state" else null)) }) {
        Icon(if (filter.board == null) Icons.Outlined.ViewKanban else Icons.AutoMirrored.Outlined.List, if (filter.board == null) "Show as a board" else "Show as a list", tint = Theme.text)
    }
}

@Composable
fun MenuCheck(label: String, checked: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Normal) }, onClick = onClick,
        trailingIcon = { if (checked) Icon(Icons.Outlined.Check, null, tint = Theme.accent) },
    )
}

/**
 * The row under the title bar that narrows the journal, as the web app's `FilterPanel`: a switch between All, Notes,
 * Todos and Stacks, then chips for todo status, when written and what an entry holds, and Templates. A chip in use
 * names its choice and has an × to take it off; the sidebar's tag and vault show as chips too.
 */
@Composable
fun FilterRow(
    filter: StreamFilter, set: (StreamFilter) -> Unit, pickDates: () -> Unit, templates: Boolean = true,
    /** A chip for the space it's narrowed to. A space's own journal has none: it is that space, named in the title. */
    space: Boolean = true,
) {
    val model = LocalModel.current
    Column {
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Segmented(listOf("All" to null, "Notes" to StreamFilter.EntryType.note, "Todos" to StreamFilter.EntryType.todo, "Stacks" to StreamFilter.EntryType.stack), filter.effectiveType) { t -> set(filter.copy(type = t, status = if (t != StreamFilter.EntryType.todo) null else filter.status)) }
            FilterChip(filter.status?.let { StreamLabels.status[it] } ?: "Todos", filter.status != null, { set(filter.copy(status = null)) }) { close ->
                for (s in StreamFilter.TodoStatus.entries) DropdownMenuItem(text = { Text(StreamLabels.status[s]!!) }, onClick = { set(filter.copy(status = s)); close() })
            }
            FilterChip(filter.`when`?.let { StreamLabels.`when`(it, model.today) } ?: "Written", filter.`when` != null, { set(filter.copy(`when` = null)) }) { close ->
                DropdownMenuItem(text = { Text("Written today") }, onClick = { set(filter.copy(`when` = "today")); close() })
                DropdownMenuItem(text = { Text("Past 7 days") }, onClick = { set(filter.copy(`when` = "week")); close() })
                DropdownMenuItem(text = { Text("Past 30 days") }, onClick = { set(filter.copy(`when` = "month")); close() })
                HorizontalDivider()
                DropdownMenuItem(text = { Text("Pick dates…") }, onClick = { close(); pickDates() })
            }
            FilterChip(filter.has?.let { StreamLabels.contains[it] } ?: "Contains", filter.has != null, { set(filter.copy(has = null)) }) { close ->
                for (c in StreamFilter.Contains.entries) DropdownMenuItem(text = { Text(StreamLabels.contains[c]!!) }, onClick = { set(filter.copy(has = c)); close() })
            }
            if (templates) ToggleChip("Templates", filter.template) { set(filter.copy(template = !filter.template)) }
            filter.tagId?.let { SetChip(model.card(it)?.displayTitle ?: "Tag", Icons.Outlined.Label) { set(filter.copy(tagId = null)) } }
            if (space) filter.vaultId?.let { SetChip(model.vault(it)?.name ?: "Space", Icons.Outlined.Inventory2) { set(filter.copy(vaultId = null)) } }
            FolderChip(filter)
            if (filter.archived) SetChip("Archived", Icons.Outlined.Archive) { set(filter.copy(archived = false)) }
        }
        HorizontalDivider(color = Theme.line)
    }
}

/**
 * A view across spaces keeps to the folder picked above the list of spaces: said here, so nothing seems missing, with
 * an × to show every space, as the web's "In Personal ×".
 */
@Composable
fun FolderChip(filter: StreamFilter) {
    val scope = LocalModel.current.folderScope
    if (filter.vaultId == null && scope != null) SetChip("In ${scope.first.label}", Icons.Outlined.Layers) { Settings.chatFolderAs(dev.notesapp.core.FolderTab.ALL) }
}

/** A chip that opens a menu of choices; once one is picked it's tinted, names it, and has an × to take it off. */
@Composable
fun FilterChip(label: String, set: Boolean, clear: () -> Unit, items: @Composable (close: () -> Unit) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50)).background(if (set) Theme.accentSoft else Theme.sunken),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.clickable { open = true }.padding(start = 10.dp, end = if (set) 2.dp else 8.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(label, fontSize = 14.sp, fontWeight = if (set) FontWeight.Medium else FontWeight.Normal, color = if (set) Theme.text else Theme.muted)
                Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(16.dp), tint = if (set) Theme.text else Theme.muted)
            }
            if (set) Icon(Icons.Outlined.Close, "Clear", Modifier.padding(end = 8.dp).size(14.dp).clickable(onClick = clear), tint = Theme.text)
        }
        DropdownMenu(open, { open = false }) { items { open = false } }
    }
}

@Composable
fun ToggleChip(label: String, on: Boolean, toggle: () -> Unit) {
    Text(
        label, Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50)).background(if (on) Theme.accentSoft else Theme.sunken).clickable(onClick = toggle).padding(horizontal = 10.dp, vertical = 4.dp),
        fontSize = 14.sp, fontWeight = if (on) FontWeight.Medium else FontWeight.Normal, color = if (on) Theme.text else Theme.muted,
    )
}

/** A chip for a part of the filter set elsewhere (the sidebar's tag or vault), with an × to take it off. */
@Composable
fun SetChip(label: String, icon: ImageVector, clear: () -> Unit) {
    Row(
        Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50)).background(Theme.accentSoft).padding(horizontal = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(14.dp), tint = Theme.text)
        Text(label, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
        Icon(Icons.Outlined.Close, "Clear", Modifier.size(14.dp).clickable(onClick = clear), tint = Theme.text)
    }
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
        Text(if (searching) "Nothing found" else if (filter.isFiltered) "Nothing here" else "Nothing yet", fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
        Text(if (searching) "Try other words." else if (filter.isFiltered) "No entries match this filter." else "Write a note below, or [] for a todo.", color = Theme.muted)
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

/** Picks a day or a range of days, as the web app's `DatesDialog`: a first press picks a day, the next the other end. */
@Composable
fun DatesDialog(filter: StreamFilter, startDay: String?, set: (StreamFilter) -> Unit, dismiss: () -> Unit) {
    val model = LocalModel.current
    var month by remember { mutableStateOf(DateKey.monthKey(startDay ?: DateKey.today())) }
    var from by remember { mutableStateOf<String?>(null) }
    var to by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        val w = filter.`when`
        if (startDay != null) from = startDay
        else if (w != null && (DateKey.isKey(w) || Stream.dayRange(w) != null)) {
            val (a, b) = Stream.whenRange(w, model.today)
            from = a; to = if (b == a) null else b; month = DateKey.monthKey(a)
        }
    }
    val days = remember(model.index) { model.index.live.filter { it.isEntry }.map(Stream::entryDay).toSet() }
    val range = from?.let { f -> val e = to ?: f; minOf(f, e)..maxOf(f, e) }
    Sheet(dismiss) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            MonthHeader(month) { month = it }
            MonthGrid(month, days, range) { day -> if (from == null || to != null) { from = day; to = null } else to = day }
            Text(from?.let { StreamLabels.`when`(Stream.daysWhen(it, to ?: it), model.today) } ?: "Pick a day, then another for a range.", fontSize = 14.sp, color = Theme.muted)
            Row(Modifier.fillMaxWidth()) {
                TextButton(onClick = dismiss) { Text("Cancel") }
                Spacer(Modifier.weight(1f))
                androidx.compose.material3.Button(onClick = { from?.let { set(filter.copy(`when` = Stream.daysWhen(it, to ?: it))) }; dismiss() }, enabled = from != null) { Text("Show") }
            }
        }
    }
}

@Composable
fun MonthHeader(month: String, set: (String) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = { set(DateKey.addMonths(month, -1)) }) { Icon(Icons.Outlined.ChevronLeft, "Previous month", tint = Theme.text) }
        Text(DateKey.formatMonth(month), Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        IconButton(onClick = { set(DateKey.addMonths(month, 1)) }) { Icon(Icons.Outlined.ChevronRight, "Next month", tint = Theme.text) }
    }
}

val weekStart: DayOfWeek
    get() = when (Settings.weekStart) {
        "sunday" -> DayOfWeek.SUNDAY
        "monday" -> DayOfWeek.MONDAY
        else -> WeekFields.of(Locale.getDefault()).firstDayOfWeek
    }

/** Six weeks of a month, each day a button, days with something marked by a dot. */
@Composable
fun MonthGrid(month: String, marked: Set<String>, selected: ClosedRange<String>?, pick: (String) -> Unit) {
    val days = DateKey.monthGrid(month, weekStart)
    val today = DateKey.today()
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (i in 0 until 7) Text(weekStart.plus(i.toLong()).getDisplayName(DayStyle.NARROW, Locale.getDefault()), Modifier.width(38.dp), fontSize = 12.sp, color = Theme.muted, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        }
        for (row in 0 until 6) Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (day in days.subList(row * 7, row * 7 + 7)) {
                val inMonth = DateKey.monthKey(day) == month
                val on = selected?.contains(day) == true
                Column(
                    Modifier.size(38.dp).clip(RoundedCornerShape(8.dp)).background(if (on) Theme.accentSoft else Color.Transparent).clickable { pick(day) },
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
                ) {
                    Text("${day.takeLast(2).toInt()}", color = if (inMonth) Theme.text else Theme.muted.copy(alpha = 0.6f), fontWeight = if (day == today) FontWeight.Bold else FontWeight.Normal, fontSize = 15.sp)
                    Box(Modifier.size(4.dp).clip(RoundedCornerShape(50)).background(if (day in marked) Theme.accent else Color.Transparent))
                }
            }
        }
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
