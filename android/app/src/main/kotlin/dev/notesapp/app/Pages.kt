package dev.notesapp.app

import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.widthIn

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.CardSearch
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.FolderTab
import dev.notesapp.core.Markdown
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.str
import java.io.File
import java.time.Instant
import kotlinx.coroutines.launch

/**
 * What's been moved to the Trash, as the web app's: its photos and files first, then entries as the journal shows them,
 * under the day each was trashed, newest first, narrowed by the journal's filters. A press picks one, and the bar for
 * those picked restores them; Restore is in each one's menu too. Trashed tags are listed after the entries.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TrashPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(across = true)) {
    val model = LocalModel.current
    val context = LocalContext.current
    var filter by remember(initialFilter) { mutableStateOf(initialFilter) }
    var picked by remember { mutableStateOf(setOf<String>()) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    val inSpace = if (!filter.across) filter.vaultId else null
    LaunchedEffect(Unit) { AttachmentKeeper.sweep(model, now = true) }
    val q = query.trim().lowercase()
    val items = remember(model.index, filter, model.folderScope, model.today, model.sharedInto, q) {
        val match = Stream.matcher(model.scoped(filter), model.today, model.sharedInto)
        model.index.trash.filter { c ->
            c.isEntry && !c.isBlank && !c.viewOnce && match(c, null) && (q.isEmpty() || c.displayTitle.lowercase().contains(q) || Doc.plainText(c.content).lowercase().contains(q))
        }.sortedByDescending { it.updatedAt }
    }
    val tags = remember(model.index, filter, q) {
        if (filter.isFiltered || q.isNotEmpty()) emptyList() else model.index.trash.filter { it.type == CardType.tag }
    }
    fun restore(ids: List<String>) {
        val ok = ids.filter { id -> model.card(id)?.let { model.canWrite(it) } == true }
        if (ok.isNotEmpty()) model.performEach(ok, if (ok.size == 1) "Restored" else "Restored ${ok.size}") { repo, id, group -> repo.setDeleted(id, false, group) }
    }
    val days = remember(items) { items.groupBy { DateKey.of(java.time.Instant.ofEpochMilli(it.updatedAt)) }.toSortedMap(reverseOrder()) }
    val railDays = remember(days) { days.flatMap { (day, cards) -> cards.map { day } } }
    val railIds = remember(days) { days.flatMap { (_, cards) -> cards.map { it.id } } }
    val baseTitle = inSpace?.let { id -> model.vault(id)?.let { "${it.name} · Trash" } } ?: "Trash"
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            if (picked.isEmpty()) baseTitle else "${picked.size} selected",
            openDrawer,
            back = inSpace?.let { spaceBackAction(model, it) },
            search = if (searching && picked.isEmpty()) TopBarSearch(query, "Search $baseTitle", { query = it }) { searching = false; query = "" } else null,
        ) {
            if (picked.isNotEmpty()) {
                TextButton(onClick = { picked = items.map { it.id }.toSet() }) { Text("Select all") }
                TextButton(onClick = { picked = emptySet() }) { Text("Done") }
            } else {
                IconButton(onClick = { searching = !searching; if (!searching) query = "" }) {
                    Icon(Icons.Outlined.Search, "Search Trash", tint = Theme.text)
                }
                if (inSpace != null) SpaceMenuButton(inSpace, here = SpacePlace.Trash)
            }
        }
        androidx.activity.compose.BackHandler(searching) { searching = false; query = "" }
        FilterRow(filter, { filter = it }, mode = FilterRowMode.Trash, space = filter.vaultId == null || filter.across)
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().imePadding()) {
            val width = minOf(maxWidth, 720.dp) - 32.dp
            val list = androidx.compose.foundation.lazy.rememberLazyListState()
            val attachmentsShown = !filter.copy(vaultId = null).isFiltered
            // Rows in the list, for the rail to go to an entry: the photos and files, then each day and its entries.
            val rowOf = remember(days, attachmentsShown) {
                val m = mutableMapOf<String, Int>()
                var i = if (attachmentsShown) 1 else 0
                for ((_, cards) in days) { i++; for (c in cards) m[c.id] = i++ }
                m
            }
            KeepPlace("${model.accountId} trash $filter", list) { rowOf[it as? String] }
            LazyColumn(Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter), list, contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (attachmentsShown) item { TrashedAttachments(filter.vaultId) }
                for ((day, cards) in days) {
                    item(key = "day:$day") { DayBadge(day, StreamFilter.Sort.Edited, alignment = Alignment.CenterStart) {} }
                    items(cards, key = { it.id }) { card ->
                        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            BubbleView(card, width, card.id in picked, picking = true) { picked = if (card.id in picked) picked - card.id else picked + card.id }
                            if (card.isStack && card.id in model.openStacks) StackCards(card, width)
                        }
                    }
                }
                if (items.isEmpty()) item {
                    Text(
                        when {
                            filter.isNarrowed -> "Nothing in the Trash matches these filters."
                            tags.isNotEmpty() || AttachmentKeeper.trash.value.isNotEmpty() -> "No entries in the Trash."
                            else -> "The Trash is empty. Entries you move to the Trash wait here until you restore them."
                        },
                        Modifier.fillMaxWidth().padding(vertical = 40.dp), color = Theme.muted, textAlign = TextAlign.Center,
                    )
                }
                if (tags.isNotEmpty()) {
                    item { Text("Tags", Modifier.padding(top = 16.dp), fontWeight = FontWeight.SemiBold, color = Theme.text) }
                    items(tags, key = { it.id }) { tag ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(tag.displayTitle, Modifier.weight(1f), color = Theme.text)
                            if (model.canWrite(tag)) TextButton(onClick = { restore(listOf(tag.id)) }) { Text("Restore") }
                        }
                    }
                }
            }
            // By the day each entry was trashed, newest first, as the web's.
            LazyRail(list, railDays, railIds,
                { DateKey.relativeDay(it, model.today) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd))
        }
        if (picked.isNotEmpty()) Row(Modifier.fillMaxWidth().background(Theme.surface).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("${picked.size} selected", fontWeight = FontWeight.SemiBold, color = Theme.text)
            androidx.compose.material3.Button(onClick = { restore(picked.toList()); picked = emptySet() }) { Text("Restore") }
            IconButton(onClick = {
                val cards = picked.mapNotNull { model.card(it) }.sortedBy { it.createdAt }
                copyToClipboard(context, Markdown.entries(cards, model.index), "Entries")
                model.say("Copied ${cards.size}")
            }) { Icon(Icons.Outlined.ContentCopy, "Copy", tint = Theme.muted) }
            Spacer(Modifier.weight(1f))
            IconButton(onClick = { picked = emptySet() }) { Icon(Icons.Outlined.Close, "Stop selecting", tint = Theme.muted) }
        }
    }
}

/** Search over everything: notes, todos, photos, links, files, tags, and spaces, with type filters and a quick-jump empty state. */
@Composable
fun SearchPage(openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    var query by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf(SearchKind.All) }
    var includeArchived by remember { mutableStateOf(false) }
    val trimmed = query.trim()
    val scope = model.folderScope
    val scopedVaults = remember(model.shownVaults, scope) {
        val ids = scope?.second
        if (ids == null) model.shownVaults else model.shownVaults.filter { it.id in ids }
    }
    var rawHits by remember { mutableStateOf<List<CardSearch.Hit>>(emptyList()) }
    var searchedQuery by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    // Pre-warm the search index on mount so first queries settle immediately.
    LaunchedEffect(model.index) { model.warmSearch(model.index) }
    // Intentionally omit `model.readySearch` from keys: `searchAsync` warms & joins `searchJob` internally;
    // keying on `readySearch` cancelled and restarted the in-flight search the moment the index finished building.
    LaunchedEffect(trimmed, model.index, model.photoVision, model.readyPhotoText, scope, model.sharedInto, model.vaults) {
        if (trimmed.isEmpty()) {
            rawHits = emptyList()
            searchedQuery = ""
            searching = false
        } else {
            searching = true
            try {
                rawHits = model.searchAsync(trimmed).filter { hit -> model.inFolder(hit.card) }
                searchedQuery = trimmed
            } finally {
                searching = false
            }
        }
    }
    val effectiveRawHits = if (trimmed.isEmpty()) emptyList() else rawHits
    val allHits = remember(effectiveRawHits, includeArchived) {
        if (includeArchived) effectiveRawHits else effectiveRawHits.filter { it.card.type == CardType.tag || !it.card.archived }
    }
    val vaultById = remember(model.vaults) { model.vaults.associateBy { it.id } }
    val (taggedHits, kindCounts) = remember(allHits) { summarizeSearchKinds(allHits) }
    val hits = remember(allHits, taggedHits, kind) {
        if (kind == SearchKind.All) allHits
        else taggedHits.mapNotNull { (hit, mask) -> if (matchesSearchKind(hit.card, mask, kind)) hit else null }
    }
    val locked = model.lockedVaults
    val queryTerms = remember(trimmed) {
        val tokens = CardSearch.tokenize(trimmed, lowercase = true).filter { it.isNotEmpty() }.distinct()
        if (tokens.isNotEmpty()) tokens else listOfNotNull(trimmed.takeIf { it.isNotEmpty() })
    }
    val highlightBg = Theme.accentSoft
    val matchedSpaces = remember(trimmed, scopedVaults, locked) {
        if (trimmed.isEmpty()) emptyList()
        else scopedVaults.filter { v ->
            v.resolveLockedDisplay(v.id in locked).name.contains(trimmed, ignoreCase = true)
        }.take(5)
    }
    val showingSpaces = trimmed.isNotEmpty() && matchedSpaces.isNotEmpty() && kind == SearchKind.All
    val pinnedTags = remember(model.index) { model.index.tags.filter { it.pinned }.take(8) }
    fun spacePills(list: List<Vault>) = list.map { v ->
        val isLocked = v.id in locked
        v.resolveLockedDisplay(isLocked).name to { model.page = Page.forSpace(v, locked = isLocked) }
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Search", openDrawer, filters = false, eye = false)
        PageSearchField(
            query,
            { query = it; if (it.isBlank()) kind = SearchKind.All },
            placeholder = "Search notes, todos, photos…",
            showCloseWhenEmpty = false,
        ) { query = ""; kind = SearchKind.All }
        if (trimmed.isNotEmpty()) {
            val visibleKinds = remember(kindCounts, kind) {
                SearchKind.entries.filter { k -> k == SearchKind.All || (kindCounts[k] ?: 0) > 0 || kind == k }
            }
            LazyRow(
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(visibleKinds, key = { it }) { k ->
                    val count = kindCounts[k] ?: 0
                    SearchFilterChip(if (count > 0) "${k.label} $count" else k.label, active = kind == k) { kind = k }
                }
                item {
                    SearchFilterChip("Archived", active = includeArchived) { includeArchived = !includeArchived }
                }
            }
        }
        if (scope != null) Row(Modifier.padding(horizontal = 20.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("In ${scope.first.label} only. ", fontSize = 13.sp, color = Theme.muted)
            Text("Search every space", Modifier.clickable { Settings.chatFolderAs(FolderTab.ALL) }, fontSize = 13.sp, color = Theme.accent)
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().navigationBarsPadding().imePadding(), contentPadding = PaddingValues(bottom = 24.dp)) {
            if (trimmed.isEmpty()) {
                item {
                    val quick = buildList<Pair<String, () -> Unit>> {
                        add("Today" to { model.page = Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true)) })
                        add("Upcoming" to { model.page = Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.upcoming, across = true)) })
                        add("Feeds" to { model.page = Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest, across = true)) })
                        if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PLANNING)) {
                            add("Calendar" to { model.page = Page.Calendar() })
                            add("Timeline" to { model.page = Page.Timeline() })
                        }
                        add("Photos" to { model.page = Page.Photos() })
                        add("Links" to { model.page = Page.Links() })
                        add("Files" to { model.page = Page.Files() })
                        add("Map" to { model.page = Page.Map() })
                        add("Archive" to { model.page = Page.Journal(StreamFilter(archived = true, across = true)) })
                        if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.TEMPLATES)) {
                            add("Templates" to { model.page = Page.Journal(StreamFilter(template = true, across = true)) })
                        }
                    }
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        SearchPillGroup("Jump to", quick)
                        if (pinnedTags.isNotEmpty()) {
                            SearchPillGroup("Pinned tags", pinnedTags.map { t -> "#${t.title}" to { model.page = Page.Journal(StreamFilter(tagId = t.id)) } })
                        }
                        if (scopedVaults.isNotEmpty()) {
                            SearchPillGroup("Spaces", spacePills(scopedVaults.take(10)))
                        }
                    }
                }
            }
            if (showingSpaces) {
                item {
                    SearchPillGroup("Spaces", spacePills(matchedSpaces), Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                }
            }
            items(hits, key = { it.card.id }) { hit ->
                val spaceName = vaultById[hit.card.vaultId]?.let { it.resolveLockedDisplay(it.id in locked).name }
                val day = DateKey.relativeDay(DateKey.of(Instant.ofEpochMilli(hit.card.createdAt)), model.today)
                val meta = listOfNotNull(spaceName, if (hit.card.type != CardType.tag && hit.card.archived) "Archived" else null, day).joinToString(" · ")
                Row(
                    Modifier.fillMaxWidth().clickable { if (hit.card.isEntry) model.openEntry = hit.card.id else model.page = Page.Journal(StreamFilter(tagId = hit.card.id)) }.padding(horizontal = 20.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    val icon = when (hit.card.type) {
                        CardType.tag -> Icons.AutoMirrored.Outlined.Label
                        CardType.todo -> Icons.Outlined.CheckBox
                        else -> Icons.Outlined.Description
                    }
                    Icon(icon, null, Modifier.size(20.dp), tint = Theme.muted)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        val title = hit.card.displayTitle
                        val titleText = remember(title, queryTerms, highlightBg) {
                            highlightSearchMatches(title, queryTerms, highlightBg, highlightWeight = FontWeight.SemiBold)
                        }
                        val snippetText = remember(hit.snippet, queryTerms, highlightBg) {
                            highlightSearchMatches(hit.snippet, queryTerms, highlightBg, highlightWeight = FontWeight.Medium)
                        }
                        Text(titleText, fontWeight = FontWeight.SemiBold, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (hit.snippet.isNotEmpty()) Text(snippetText, fontSize = 13.sp, color = Theme.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        if (meta.isNotEmpty()) Text(meta, fontSize = 11.5.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                HorizontalDivider(color = Theme.line)
            }
            if (trimmed.isNotEmpty() && hits.isEmpty() && !showingSpaces) item {
                Text(
                    if (searching || searchedQuery != trimmed || model.readySearch == null) "Searching…" else "No results for “$trimmed”.",
                    Modifier.fillMaxWidth().padding(top = 60.dp),
                    color = Theme.muted,
                    textAlign = TextAlign.Center,
                )
            }
        }
    }
}

/** Highlights case-insensitive occurrences of matched query terms with a soft accent tint. */
internal fun highlightSearchMatches(
    text: String,
    terms: List<String>,
    highlightBg: Color,
    highlightWeight: FontWeight? = null,
): AnnotatedString {
    if (text.isEmpty() || terms.isEmpty()) return AnnotatedString(text)
    val ranges = ArrayList<IntRange>()
    for (term in terms) {
        if (term.isEmpty()) continue
        var pos = 0
        while (pos <= text.length - term.length) {
            val found = text.indexOf(term, startIndex = pos, ignoreCase = true)
            if (found < 0) break
            ranges.add(found until (found + term.length))
            pos = found + term.length
        }
    }
    if (ranges.isEmpty()) return AnnotatedString(text)
    ranges.sortWith(compareBy<IntRange> { it.first }.thenByDescending { it.last })
    val merged = ArrayList<IntRange>(ranges.size)
    for (r in ranges) {
        val prev = merged.lastOrNull()
        if (prev != null && r.first <= prev.last + 1) {
            if (r.last > prev.last) merged[merged.lastIndex] = prev.first..r.last
        } else {
            merged.add(r)
        }
    }
    val style = SpanStyle(background = highlightBg, fontWeight = highlightWeight)
    return buildAnnotatedString {
        append(text)
        for (r in merged) {
            addStyle(style, r.first, r.last + 1)
        }
    }
}

@Composable
private fun SearchFilterChip(label: String, active: Boolean, onClick: () -> Unit) {
    Box(
        Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (active) Theme.accentSoft else Theme.sunken)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Text(
            label,
            fontSize = 13.sp,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
            color = if (active) Theme.accent else Theme.text,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SearchPillGroup(title: String, items: List<Pair<String, () -> Unit>>, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for ((label, onClick) in items) {
                Box(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.surface)
                        .clickable(onClick = onClick)
                        .padding(horizontal = 12.dp, vertical = 7.dp),
                ) {
                    Text(label, fontSize = 13.sp, color = Theme.text)
                }
            }
        }
    }
}

internal enum class SearchKind(val label: String) {
    All("All"),
    Note("Notes"),
    Todo("Todos"),
    Photo("Photos"),
    Link("Links"),
    File("Files"),
    Tag("Tags"),
}

internal const val SEARCH_KIND_PHOTO = CardSearch.KIND_PHOTO
internal const val SEARCH_KIND_LINK = CardSearch.KIND_LINK
internal const val SEARCH_KIND_FILE = CardSearch.KIND_FILE

internal fun searchKindMask(card: Card): Int = CardSearch.contentKindMask(card)

internal fun summarizeSearchKinds(hits: List<CardSearch.Hit>): Pair<List<Pair<CardSearch.Hit, Int>>, Map<SearchKind, Int>> {
    val tagged = hits.map { it to (if (it.kindMask >= 0) it.kindMask else searchKindMask(it.card)) }
    val counts = SearchKind.entries.associateWith { kind -> tagged.count { (hit, mask) -> matchesSearchKind(hit.card, mask, kind) } }
    return tagged to counts
}

internal fun matchesSearchKind(card: Card, mask: Int, kind: SearchKind): Boolean = when (kind) {
    SearchKind.All -> true
    SearchKind.Note -> card.type == CardType.note
    SearchKind.Todo -> card.type == CardType.todo
    SearchKind.Tag -> card.type == CardType.tag
    SearchKind.Photo -> (mask and SEARCH_KIND_PHOTO) != 0
    SearchKind.Link -> (mask and SEARCH_KIND_LINK) != 0
    SearchKind.File -> (mask and SEARCH_KIND_FILE) != 0
}

/** A todo on the calendar and the timeline: from its start date to its due date, or on the one day it has. */
val Card.span: Pair<String, String>?
    get() {
        val from = start ?: due ?: return null
        val to = due ?: start ?: return null
        return if (from <= to) from to to else to to from
    }

/** Moves a todo by some days: its due date and start date both, so a span keeps its length. */
fun AppModel.shift(id: String, days: Int) {
    if (days == 0) return
    update(id) { c -> var n = c; c.due?.let { d -> n = n.withDue(DateKey.adding(days, d)) }; c.start?.let { s -> n = n.withStart(DateKey.adding(days, s)) }; n }
}

/** Moves one end of a todo's span: its start (a start on its due date is none) or its due date. An end can't pass the other. */
fun AppModel.stretch(id: String, end: Boolean, days: Int) {
    val span = card(id)?.span ?: return
    if (days == 0) return
    perform {
        it.update(id) { c ->
            if (end) {
                val to = maxOf(span.first, DateKey.adding(days, span.second))
                var n = c.withDue(to)
                if (c.start == null && span.first != to) n = n.withStart(span.first)
                n
            } else {
                val from = minOf(span.second, DateKey.adding(days, span.first))
                var n = c.withStart(if (from == span.second) null else from)
                if (c.due == null) n = n.withDue(span.second)
                n
            }
        }
    }
}

/** Todos the calendar and the timeline show: the filter for them. */
fun AppModel.datedTodos(filter: StreamFilter): List<Card> {
    val now = System.currentTimeMillis()
    val match = Stream.matcher(scoped(filter).copy(type = StreamFilter.EntryType.todo), today, sharedInto)
    val filterVaultFeed = filter.vaultId?.let { vault(it)?.chat?.feed }
    return index.todos.filter {
        if (it.span == null || it.viewOnce) return@filter false
        val homeVault = vault(it.vaultId)
        if (it.isExpired(homeVault?.chat, now)) return@filter false
        if (it.feed != null) {
            val homeFeed = homeVault?.chat?.feed
            if (
                dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, homeFeed) ||
                (filterVaultFeed != null && filterVaultFeed !== homeFeed && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, filterVaultFeed))
            ) return@filter false
        }
        match(it, null)
    }
}

/** The calendar's and timeline's filter row: Status, Tag, Space (when across spaces), Folder, Clear all, and Layout menu in a space. */
@Composable
fun DatedFilter(filter: StreamFilter, layout: SpaceLayout = SpaceLayout.Calendar, compact: Boolean = true, set: (StreamFilter) -> Unit) {
    FilterRow(
        filter, set, mode = FilterRowMode.Dated, space = filter.vaultId == null || filter.across,
        end = { LayoutMenu(layout, filter, compact = compact) },
    )
}

fun shareFiles(context: Context, files: List<File>, mime: String = "*/*") {
    val uris = ArrayList(files.map { Attachments.uriFor(context, it) })
    val send = (if (uris.size == 1) Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
        else Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris))
        .setType(mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    runCatching { context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

/** A row of choices, one picked, as the journal's All · Notes · Todos switch: each a label and the value it picks. */
@Composable
fun <T> Segmented(options: List<Pair<String, T>>, value: T, set: (T) -> Unit) {
    Row(Modifier.clip(RoundedCornerShape(50)).background(Theme.sunken).padding(2.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        for ((label, v) in options) {
            val on = v == value
            Text(
                label, Modifier.clip(RoundedCornerShape(50)).background(if (on) Theme.raised else Color.Transparent).clickable { set(v) }.padding(horizontal = 12.dp, vertical = 4.dp),
                fontSize = 14.sp, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal, color = if (on) Theme.text else Theme.muted,
            )
        }
    }
}

/**
 * Share via public link: shares the photo, video or file from Google Drive so anyone with the link can open it, and
 * copies the link; Stop sharing link takes it back.
 */
@Composable
fun PublicLinkMenu(id: String, vaultId: String, close: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    if (model.vault(vaultId)?.let { it.role != "viewer" && !it.isEncrypted } != true) return
    DropdownMenuItem(text = { Text("Share via public link") }, onClick = {
        close()
        model.scope.launch {
            model.api.shareDriveLink(id).fold({ copyToClipboard(context, it, "Public link"); model.say("Public link copied") }, { model.say(it.message ?: "It couldn't be shared. Try again.") })
        }
    })
    DropdownMenuItem(text = { Text("Stop sharing link") }, onClick = {
        close()
        model.scope.launch { model.say(if (model.api.stopDriveLink(id)) "No longer shared by link" else "That didn't work. Try again.") }
    })
}

