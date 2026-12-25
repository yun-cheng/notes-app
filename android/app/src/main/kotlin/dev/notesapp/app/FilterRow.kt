package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.List
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Call
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Category
import androidx.compose.material.icons.outlined.CalendarToday
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.EventBusy
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.HourglassEmpty
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material.icons.outlined.Remove
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Timeline
import androidx.compose.material.icons.outlined.Translate
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material.icons.outlined.ViewKanban
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.WbSunny
import androidx.compose.material3.Button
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.DateSpanSide
import dev.notesapp.core.DateSpanUnit
import dev.notesapp.core.Doc
import dev.notesapp.core.FeatureFlags
import dev.notesapp.core.FolderTab
import dev.notesapp.core.SpaceChromeInput
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.StreamLabels
import dev.notesapp.core.aiSession
import dev.notesapp.core.canOpenTempAi
import dev.notesapp.core.resolveSpaceChromeVisibility
import kotlinx.coroutines.launch
import java.time.DayOfWeek
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle as DayStyle
import java.time.temporal.WeekFields
import java.util.Locale

enum class FilterRowMode {
    Journal, Archive, Trash, History, Dated, Map, Photos, Links, Files;
    val isDated get() = this == Dated
    val isLibrary get() = this == Map || this == Photos || this == Links || this == Files
    val offerTemplates get() = this != Archive && this != Trash && !isDated && !isLibrary
}

data class FilterPickItem(
    val id: String,
    val label: String,
    val icon: ImageVector? = null,
    val tint: Color? = null,
    val headingId: String? = null,
    val headingTitle: String? = null,
    val topRank: Int? = null,
    /** Said at its right: how many there are. */
    val hint: String? = null,
    val checked: Boolean,
    val onPick: () -> Unit,
)

/**
 * The row under the title bar that narrows a page, matching the web's `FilterBar`:
 * word-labeled chips (`Type`, `Status` once Todos picked, `Contains`, `Date`, `Tag`, `Space` on cross-space views)
 * with `Any…` first and checkmark, `In <folder> ×` when folder-scoped, and `Clear all` once any filter is on.
 */
@Composable
fun FilterRow(
    filter: StreamFilter,
    set: (StreamFilter) -> Unit,
    pickDates: () -> Unit = {},
    mode: FilterRowMode = FilterRowMode.Journal,
    space: Boolean = true,
    leadOn: Boolean = false,
    onClear: (() -> Unit)? = null,
    /** On the Map, the entries in view of it under a filter: only their tags are offered. */
    inView: ((StreamFilter) -> Set<String>)? = null,
    lead: @Composable () -> Unit = {},
    end: @Composable () -> Unit = {},
) {
    val model = LocalModel.current
    var localDates by remember { mutableStateOf(false) }
    val inSpace = !space && filter.vaultId != null

    val hasActiveFilter = leadOn ||
        (!mode.isDated && !mode.isLibrary && (filter.effectiveType != null || filter.template || filter.reminder)) ||
        filter.status != null ||
        (!mode.isDated && !mode.isLibrary && filter.has != null) ||
        (mode == FilterRowMode.History && filter.archived) ||
        (!mode.isDated && filter.`when` != null) ||
        filter.tagId != null ||
        (space && filter.vaultId != null)
    val offerSchedule = mode == FilterRowMode.Journal
    val vaultSchedCounts = if (inSpace && offerSchedule) model.entryReminders.countsForVault(filter.vaultId) else dev.notesapp.core.VaultScheduleCounts()

    val chipScroll = rememberScrollState()
    val bg = Theme.bg
    val edgeFade = remember(bg) { Brush.horizontalGradient(listOf(Color.Transparent, bg)) }

    Column {
        Row(Modifier.fillMaxWidth().background(bg), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) {
                // End padding clears the right-edge fade so the final chip can scroll fully into view.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(chipScroll)
                        .padding(start = 16.dp, end = ScrollStripFadeWidth + 2.dp, top = 8.dp, bottom = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    lead()
                    if (!mode.isDated && !mode.isLibrary) {
                        val type = filter.effectiveType
                        val typeLabel = when {
                            filter.reminder -> "Reminders"
                            filter.template -> "Templates"
                            type != null -> StreamLabels.type[type] ?: "Type"
                            else -> "Type"
                        }
                        val typeSet = filter.reminder || filter.template || type != null
                        PickMenuChip(title = "Type", label = typeLabel, isSet = typeSet) {
                            buildList {
                                add(FilterPickItem("any", "Any type", checked = !typeSet) {
                                    set(filter.copy(type = null, status = null, template = false, reminder = false))
                                })
                                add(FilterPickItem("note", "Notes", Icons.Outlined.Description, checked = type == StreamFilter.EntryType.note && !filter.template && !filter.reminder) {
                                    set(filter.copy(type = StreamFilter.EntryType.note, status = null, template = false, reminder = false))
                                })
                                add(FilterPickItem("todo", "Todos", Icons.Outlined.CheckCircle, checked = type == StreamFilter.EntryType.todo && !filter.template && !filter.reminder) {
                                    set(filter.copy(type = StreamFilter.EntryType.todo, template = false, reminder = false))
                                })
                                add(FilterPickItem("stack", "Stacks", Icons.Outlined.Layers, checked = type == StreamFilter.EntryType.stack && !filter.template && !filter.reminder) {
                                    set(filter.copy(type = StreamFilter.EntryType.stack, status = null, template = false, reminder = false))
                                })
                                if (mode.offerTemplates && model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.TEMPLATES)) {
                                    add(FilterPickItem("template", "Templates", Icons.Outlined.ContentCopy, checked = filter.template) {
                                        set(filter.copy(type = null, status = null, template = true, reminder = false, board = null))
                                    })
                                }
                                if (offerSchedule) {
                                    val remLabel = if (vaultSchedCounts.total > 0) "Reminders (${vaultSchedCounts.total})" else "Reminders"
                                    add(FilterPickItem("reminder", remLabel, Icons.Outlined.Notifications, checked = filter.reminder) {
                                        set(filter.copy(type = null, status = null, template = false, reminder = true, board = null))
                                    })
                                }
                            }
                        }
                    }
                    if (!mode.isLibrary && (mode.isDated || (filter.effectiveType == StreamFilter.EntryType.todo && !filter.template && !filter.reminder))) {
                        val statuses = StreamLabels.statusOrder.filter { !mode.isDated || it != StreamFilter.TodoStatus.undated }
                        val statusLabel = filter.status?.let { StreamLabels.status[it] } ?: "Status"
                        PickMenuChip(title = "Status", label = statusLabel, isSet = filter.status != null) {
                            listOf(
                                FilterPickItem("any", "Any status", checked = filter.status == null) {
                                    set(filter.copy(type = if (mode.isDated) filter.type else StreamFilter.EntryType.todo, status = null))
                                }
                            ) + statuses.map { s ->
                                FilterPickItem(s.name, StreamLabels.status[s]!!, statusIcon(s), checked = filter.status == s) {
                                    set(filter.copy(type = StreamFilter.EntryType.todo, status = s))
                                }
                            }
                        }
                    }
                    if (!mode.isDated && !mode.isLibrary) {
                        val hasLabel = filter.has?.let { StreamLabels.contains[it] } ?: "Contains"
                        PickMenuChip(title = "Contains", label = hasLabel, isSet = filter.has != null) {
                            listOf(
                                FilterPickItem("any", "Anything", checked = filter.has == null) {
                                    set(filter.copy(has = null))
                                }
                            ) + StreamFilter.Contains.entries.map { c ->
                                FilterPickItem(c.name, StreamLabels.containsChoice[c]!!, containsIcon(c), checked = filter.has == c) {
                                    set(filter.copy(has = c))
                                }
                            }
                        }
                    }
                    if (offerSchedule && vaultSchedCounts.total > 0) {
                        Row(
                            Modifier
                                .heightIn(min = 28.dp)
                                .clip(RoundedCornerShape(50))
                                .background(Theme.accentSoft.copy(alpha = if (filter.reminder) 1f else 0.72f))
                                .border(1.dp, Theme.accent.copy(alpha = if (filter.reminder) 1f else 0.28f), RoundedCornerShape(50))
                                .clickable {
                                    set(
                                        if (filter.reminder) filter.copy(reminder = false)
                                        else filter.copy(type = null, status = null, template = false, reminder = true, board = null),
                                    )
                                }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                if (vaultSchedCounts.scheduled > 0) Icons.Outlined.Schedule else Icons.Outlined.Notifications,
                                "Scheduled & reminders (${vaultSchedCounts.total})",
                                Modifier.size(13.dp),
                                tint = Theme.accent,
                            )
                            Text("${vaultSchedCounts.total}", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                        }
                    }
                    if (mode == FilterRowMode.History) {
                        Row(
                            Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50))
                                .background(if (filter.archived) Theme.accentSoft else Theme.sunken)
                                .clickable { set(filter.copy(archived = !filter.archived)) }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (filter.archived) Icon(Icons.Outlined.Check, null, Modifier.size(14.dp), tint = Theme.text)
                            Text("Archived", fontSize = 14.sp, fontWeight = if (filter.archived) FontWeight.Medium else FontWeight.Normal, color = if (filter.archived) Theme.text else Theme.muted)
                        }
                    }
                    if (!mode.isDated) {
                        val dateSet = filter.`when` != null
                        val dateLabel = filter.`when`?.let { StreamLabels.`when`(it, model.today) } ?: "Date"
                        Row(
                            Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50))
                                .background(if (dateSet) Theme.accentSoft else Theme.sunken)
                                .clickable { localDates = true }
                                .padding(start = 10.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(dateLabel, fontSize = 14.sp, fontWeight = if (dateSet) FontWeight.Medium else FontWeight.Normal, color = if (dateSet) Theme.text else Theme.muted, maxLines = 1)
                            Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(16.dp), tint = if (dateSet) Theme.text else Theme.muted)
                        }
                    }
                    val pickedTag = filter.tagId?.let { model.card(it) }
                    val tagGroup = filter.tagId?.let { model.index.tagGroups.groupOf[it] }
                    val tagLabel = when {
                        pickedTag == null -> "Tag"
                        tagGroup != null -> "${tagGroup.title}: ${pickedTag.displayTitle}"
                        else -> pickedTag.displayTitle
                    }
                    PickMenuChip(
                        title = "Tag",
                        label = tagLabel,
                        isSet = filter.tagId != null,
                        tint = pickedTag?.color?.let { Theme.tint(it) },
                        searchNoun = "tags",
                        emptyText = "No entries shown here have tags.",
                    ) { buildTagItems(model, filter, mode, inView, set) }

                    if (space) {
                        val pickedVault = filter.vaultId?.let { model.vault(it) }
                        val pickedLocked = pickedVault != null && pickedVault.id in model.lockedVaults
                        PickMenuChip(
                            title = "Space",
                            label = pickedVault?.resolveLockedDisplay(pickedLocked)?.name ?: "Space",
                            isSet = filter.vaultId != null,
                            searchNoun = "spaces",
                            emptyText = "No spaces.",
                        ) { buildSpaceItems(model, filter, set) }
                    }

                    FolderChip(filter)

                    if (hasActiveFilter) {
                        Text(
                            "Clear all",
                            Modifier.clickable {
                                set(
                                    StreamFilter(
                                        sort = filter.sort,
                                        vaultId = if (inSpace) filter.vaultId else null,
                                        archived = mode == FilterRowMode.Archive,
                                        board = filter.board,
                                        across = filter.across,
                                    )
                                )
                                onClear?.invoke()
                            }.padding(horizontal = 6.dp, vertical = 4.dp),
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            color = Theme.accent,
                        )
                    }
                }
                if (chipScroll.canScrollForward) {
                    // Soft fade so scrolled filter chips don't hard-clip against the trailing sort and layout icons.
                    Box(Modifier.matchParentSize().wrapContentWidth(Alignment.End).width(ScrollStripFadeWidth).background(edgeFade))
                }
            }
            end()
        }
        HorizontalDivider(color = Theme.line)
    }
    if (localDates) DatesDialog(filter, null, set) { localDates = false }
}

private fun buildTagItems(model: AppModel, filter: StreamFilter, mode: FilterRowMode, inView: ((StreamFilter) -> Set<String>)?, set: (StreamFilter) -> Unit): List<FilterPickItem> {
    val byPhotoDay = mode == FilterRowMode.Photos
    val restFilter = model.scoped(filter).copy(tagId = null, `when` = if (byPhotoDay || mode == FilterRowMode.Map) null else filter.`when`)
    val range = if (byPhotoDay) filter.`when`?.let { Stream.whenRange(it, model.today) } else null
    val rest = Stream.matcher(restFilter, model.today, model.sharedInto)
    val source = if (mode == FilterRowMode.Trash) model.index.trash else model.index.live
    val near = inView?.invoke(model.scoped(filter).copy(tagId = null))
    val uses = HashMap<String, Int>()
    if (filter.reminder) {
        val scoped = model.scoped(filter)
        val allowed = if (scoped.vaultId == null) scoped.vaultIds else null
        val seenRem = HashSet<String>()
        val remMatcher = Stream.matcher(scoped.copy(tagId = null, reminder = false), model.today, model.sharedInto)
        for (r in model.entryReminders.reminders) {
            if (scoped.vaultId != null && r.vaultId != scoped.vaultId) continue
            if (scoped.vaultId == null && allowed != null && r.vaultId !in allowed) continue
            if (!seenRem.add(r.cardId)) continue
            val c = model.index.byId[r.cardId] ?: continue
            if (!c.isEntry || c.deleted || !remMatcher(c, null)) continue
            for (t in c.tags) uses[t] = (uses[t] ?: 0) + 1
        }
        val schedMatcher = Stream.matcher(scoped.copy(tagId = null, `when` = null, reminder = false), model.today, model.sharedInto)
        val schedRange = filter.`when`?.let { dev.notesapp.core.EntryReminders.whenRangeForScheduled(it, model.today) }
        for (s in model.entryReminders.scheduled) {
            if (scoped.vaultId != null && s.vaultId != scoped.vaultId) continue
            if (scoped.vaultId == null && allowed != null && s.vaultId !in allowed) continue
            val decoded = dev.notesapp.core.EntryReminders.decodeScheduledCard(model.repo.keyring, s, s.vaultId in model.lockedVaults) ?: continue
            if (!schedMatcher(decoded, null)) continue
            if (schedRange != null) {
                val d = DateKey.ofMillis(s.sendAt)
                if (d < schedRange.first || d > schedRange.second) continue
            }
            for (t in decoded.tags) uses[t] = (uses[t] ?: 0) + 1
        }
    } else {
        for (c in source) {
            if (!c.isEntry || (near != null && c.id !in near) || !rest(c, null)) continue
            if (mode != FilterRowMode.History && mode != FilterRowMode.Trash) {
                if (c.archived != filter.archived || c.template != filter.template) continue
                if (mode == FilterRowMode.Dated && (c.type != CardType.todo || c.due == null)) continue
                if (mode == FilterRowMode.Photos) {
                    val media = (listOf(c.content) + c.morePages).flatMap { Doc.media(it) }
                    if (media.isEmpty()) continue
                    if (range != null && media.none { m ->
                            val (d, _) = dev.notesapp.core.PhotoInfo.shotAt(dev.notesapp.core.PhotoMeta.mediaFactsIn(c, m.id), c)
                            d >= range.first && d <= range.second
                        }
                    ) continue
                }
                if (mode == FilterRowMode.Links && Doc.linkUrls(c.content).isEmpty()) continue
                if (mode == FilterRowMode.Files && Doc.fileIds(c.content).isEmpty()) continue
            }
            for (t in c.tags) uses[t] = (uses[t] ?: 0) + 1
        }
    }
    fun keep(t: Card) = t.id in uses || filter.tagId == t.id
    val limit = 5
    fun section(id: String, title: String, tags: List<Card>, ordered: Boolean = false): List<FilterPickItem> {
        val ranked = if (ordered) tags else tags.sortedWith(compareByDescending<Card> { uses[it.id] ?: 0 }.thenBy { it.displayTitle.lowercase() })
        val top = HashMap<String, Int>()
        ranked.take(limit).forEachIndexed { i, t -> top[t.id] = i }
        filter.tagId?.let { id -> if (id !in top && ranked.any { it.id == id }) top[id] = limit }
        return ranked.map { t ->
            FilterPickItem(
                id = t.id,
                label = t.displayTitle,
                icon = Icons.AutoMirrored.Outlined.Label,
                tint = t.color?.let { Theme.tint(it) },
                headingId = id,
                headingTitle = title,
                topRank = top[t.id],
                checked = filter.tagId == t.id,
            ) { set(filter.copy(tagId = t.id)) }
        }
    }
    val tg = model.index.tagGroups
    return buildList {
        add(FilterPickItem("any", "Any tag", checked = filter.tagId == null) { set(filter.copy(tagId = null)) })
        addAll(section("pinned", "Pinned", model.index.pinnedTags.filter { it.id !in tg.groupOf && keep(it) }))
        for (g in tg.groups) addAll(section("group:${g.id}", g.title, g.members.filter(::keep), g.ordered))
        addAll(section("tags", "Tags", model.index.tags.filter { !it.pinned && it.id !in tg.groupOf && keep(it) }))
    }
}

private fun buildSpaceItems(model: AppModel, filter: StreamFilter, set: (StreamFilter) -> Unit): List<FilterPickItem> {
    val scope = model.folderScope
    val locked = model.lockedVaults
    val vaults = model.vaults.filter { v ->
        !(v.hidden && v.id in locked) && (scope == null || v.id in scope.second || v.id == filter.vaultId)
    }
    return listOf(FilterPickItem("any", "Any space", checked = filter.vaultId == null) { set(filter.copy(vaultId = null)) }) +
        vaults.map { v ->
            val isLocked = v.id in locked
            val display = v.resolveLockedDisplay(isLocked)
            val icon = when {
                isLocked && display.showLockIcon -> Icons.Outlined.Lock
                !isLocked && (v.members ?: 1) > 1 -> Icons.Outlined.Forum
                else -> Icons.Outlined.Inventory2
            }
            FilterPickItem(v.id, display.name, icon, checked = filter.vaultId == v.id) { set(filter.copy(vaultId = v.id)) }
        }
}

private fun statusIcon(s: StreamFilter.TodoStatus): ImageVector = when (s) {
    StreamFilter.TodoStatus.open -> Icons.Outlined.RadioButtonUnchecked
    StreamFilter.TodoStatus.today -> Icons.Outlined.WbSunny
    StreamFilter.TodoStatus.upcoming -> Icons.Outlined.CalendarToday
    StreamFilter.TodoStatus.undated -> Icons.Outlined.EventBusy
    StreamFilter.TodoStatus.waiting -> Icons.Outlined.HourglassEmpty
    StreamFilter.TodoStatus.done -> Icons.Outlined.CheckCircle
}

private fun containsIcon(c: StreamFilter.Contains): ImageVector = when (c) {
    StreamFilter.Contains.link -> Icons.Outlined.Link
    StreamFilter.Contains.photo -> Icons.Outlined.Image
    StreamFilter.Contains.video -> Icons.Outlined.Videocam
    StreamFilter.Contains.audio -> Icons.Outlined.Mic
    StreamFilter.Contains.file -> Icons.Outlined.AttachFile
    StreamFilter.Contains.checklist -> Icons.Outlined.CheckBox
    StreamFilter.Contains.code -> Icons.Outlined.Code
    StreamFilter.Contains.entry -> Icons.Outlined.Description
    StreamFilter.Contains.location -> Icons.Outlined.LocationOn
    StreamFilter.Contains.hidden -> Icons.Outlined.VisibilityOff
}

/** Word-labeled filter chip (`label ▾`, no `×`) opening a titled bottom sheet with `Any…` first, optional search, and section drill-down. */
@Composable
fun PickMenuChip(
    title: String,
    label: String,
    isSet: Boolean,
    tint: Color? = null,
    searchNoun: String? = null,
    emptyText: String? = null,
    items: () -> List<FilterPickItem>,
) {
    var open by remember { mutableStateOf(false) }
    val bg = if (isSet) (tint?.copy(alpha = 0.22f) ?: Theme.accentSoft) else Theme.sunken
    Row(
        Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50)).background(bg)
            .clickable { open = true }
            .padding(start = 10.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, fontSize = 14.sp, fontWeight = if (isSet) FontWeight.Medium else FontWeight.Normal, color = if (isSet) Theme.text else Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(16.dp), tint = if (isSet) Theme.text else Theme.muted)
    }
    if (open) {
        val list = remember { items() }
        PickMenuSheet(title, searchNoun, emptyText, list) { open = false }
    }
}

@Composable
private fun PickMenuSheet(
    title: String,
    searchNoun: String?,
    emptyText: String?,
    items: List<FilterPickItem>,
    dismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var sectionId by remember { mutableStateOf<String?>(null) }
    val nonAnyCount = items.count { it.id != "any" }
    val showSearch = searchNoun != null && nonAnyCount >= 8
    val q = query.trim().lowercase()
    val base = if (sectionId == null) items else items.filter { it.headingId == sectionId }
    val filtered = if (q.isEmpty()) base else base.filter { it.id != "any" && it.label.lowercase().contains(q) }
    val sectionTitle = sectionId?.let { sid -> items.firstOrNull { it.headingId == sid }?.headingTitle }

    Sheet(dismiss, full = true) {
        Column(Modifier.fillMaxWidth().padding(bottom = 16.dp)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                if (sectionId != null) {
                    IconButton(onClick = { sectionId = null; query = "" }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowLeft, "Back", tint = Theme.text)
                    }
                    Spacer(Modifier.width(4.dp))
                }
                Text(sectionTitle ?: title, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text)
                IconButton(onClick = dismiss, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.Close, "Close", tint = Theme.muted)
                }
            }
            if (showSearch) {
                Row(
                    Modifier.padding(horizontal = 16.dp, vertical = 4.dp).fillMaxWidth().clip(RoundedCornerShape(10.dp))
                        .background(Theme.sunken).padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Theme.muted)
                    BasicTextField(
                        query, { query = it }, Modifier.weight(1f), singleLine = true,
                        textStyle = TextStyle(color = Theme.text, fontSize = 15.sp), cursorBrush = SolidColor(Theme.accent),
                        decorationBox = { inner -> if (query.isEmpty()) Text("Search ${searchNoun ?: "items"}", color = Theme.muted, fontSize = 15.sp); inner() },
                    )
                    if (query.isNotEmpty()) {
                        Icon(Icons.Outlined.Close, "Clear", Modifier.size(16.dp).clickable { query = "" }, tint = Theme.muted)
                    }
                }
            }
            val maxMenuHeight = cappedSheetHeight()
            Column(Modifier.weight(1f, fill = false).heightIn(max = maxMenuHeight).verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                if (nonAnyCount == 0 && emptyText != null) {
                    Text(emptyText, Modifier.padding(18.dp), color = Theme.muted, fontSize = 14.sp)
                } else if (q.isNotEmpty()) {
                    if (filtered.isEmpty()) Text("No matches.", Modifier.padding(18.dp), color = Theme.muted, fontSize = 14.sp)
                    else for (item in filtered) PickMenuRow(item, dismiss)
                } else if (sectionId != null) {
                    for (item in filtered) PickMenuRow(item, dismiss)
                } else {
                    for (item in filtered.filter { it.headingId == null }) PickMenuRow(item, dismiss)
                    val groups = LinkedHashMap<String, MutableList<FilterPickItem>>()
                    for (item in filtered) {
                        val sid = item.headingId ?: continue
                        groups.getOrPut(sid) { mutableListOf() }.add(item)
                    }
                    for ((sid, groupItems) in groups) {
                        val heading = groupItems.first().headingTitle ?: sid
                        val preview = groupItems.filter { it.topRank != null }.ifEmpty { groupItems }
                        val hasMore = groupItems.size > preview.size
                        Row(
                            Modifier.fillMaxWidth().then(if (hasMore) Modifier.clickable { sectionId = sid } else Modifier)
                                .padding(start = 18.dp, end = 16.dp, top = 12.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(heading, Modifier.weight(1f), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                            if (hasMore) {
                                Text("${groupItems.size}", fontSize = 12.sp, color = Theme.muted)
                                Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(16.dp), tint = Theme.muted)
                            }
                        }
                        for (item in preview) PickMenuRow(item, dismiss)
                    }
                }
            }
        }
    }
}

@Composable
private fun PickMenuRow(item: FilterPickItem, dismiss: () -> Unit) {
    Row(
        Modifier.fillMaxWidth()
            .background(if (item.checked) Theme.accentSoft.copy(alpha = 0.45f) else Color.Transparent)
            .clickable { item.onPick(); dismiss() }
            .padding(horizontal = 18.dp, vertical = 11.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (item.icon != null) Icon(item.icon, null, Modifier.size(18.dp), tint = item.tint ?: Theme.muted)
        else Spacer(Modifier.size(18.dp))
        Text(item.label, Modifier.weight(1f), fontSize = 15.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (item.hint != null) Text(item.hint, fontSize = 13.sp, color = Theme.muted)
        if (item.checked) Icon(Icons.Outlined.Check, null, Modifier.size(18.dp), tint = Theme.accent)
    }
}

/**
 * A view across spaces keeps to the folder picked above the list of spaces: said here, so nothing seems missing, with
 * an × to show every space, as the web's "In Personal ×".
 */
@Composable
private fun FolderChip(filter: StreamFilter) {
    val scope = LocalModel.current.folderScope
    if (filter.vaultId == null && scope != null) SetChip("In ${scope.first.label}", Icons.Outlined.Layers) { Settings.chatFolderAs(FolderTab.ALL) }
}

/** A chip with an icon and × to clear (used for `In <folder> ×` which has no menu). */
@Composable
private fun SetChip(label: String, icon: ImageVector, clear: () -> Unit) {
    Row(
        Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(50)).background(Theme.accentSoft).padding(horizontal = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(14.dp), tint = Theme.text)
        Text(label, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
        Icon(Icons.Outlined.Close, "Clear", Modifier.size(14.dp).clickable(onClick = clear), tint = Theme.text)
    }
}

private enum class DatePickerView { Days, Months, Years }

/** Picks a date preset, a day, a range of days, or a length from a picked day, matching the web's `DatesDialog`. */
@Composable
fun DatesDialog(filter: StreamFilter, startDay: String?, set: (StreamFilter) -> Unit, dismiss: () -> Unit) {
    val model = LocalModel.current
    var month by remember { mutableStateOf(DateKey.monthKey(startDay ?: model.today)) }
    var from by remember { mutableStateOf<String?>(null) }
    var to by remember { mutableStateOf<String?>(null) }
    var view by remember { mutableStateOf(DatePickerView.Days) }
    var spanning by remember { mutableStateOf(false) }
    var spanCount by remember { mutableIntStateOf(1) }
    var spanUnit by remember { mutableStateOf(DateSpanUnit.week) }
    var spanSide by remember { mutableStateOf<DateSpanSide?>(null) }

    LaunchedEffect(Unit) {
        val w = filter.`when`
        when {
            startDay != null -> {
                from = startDay
                month = DateKey.monthKey(startDay)
            }
            w != null && w !in StreamLabels.presets && (DateKey.isKey(w) || Stream.dayRange(w) != null) -> {
                val (a, b) = Stream.whenRange(w, model.today)
                from = a
                to = if (b == a) null else b
                month = DateKey.monthKey(b)
            }
            w != null -> {
                val (_, b) = Stream.whenRange(w, model.today)
                month = DateKey.monthKey(b)
            }
        }
    }

    val writtenDays = remember(model.index) { model.index.live.filter { it.isEntry }.map(Stream::entryDay).toSet() }
    val writtenMonths = remember(writtenDays) { writtenDays.map { it.take(7) }.toSet() }
    val writtenYears = remember(writtenDays) { writtenDays.map { it.take(4) }.toSet() }

    val start = from
    val activeSide = spanSide ?: start?.let { Stream.spanSide(it, spanCount, spanUnit, model.today) } ?: DateSpanSide.ending
    val spanned = if (spanning && start != null) Stream.spanRange(start, spanCount, spanUnit, activeSide) else null
    val highlighted: ClosedRange<String>? = when {
        spanned != null -> minOf(spanned.first, spanned.second)..maxOf(spanned.first, spanned.second)
        start != null -> { val e = to ?: start; minOf(start, e)..maxOf(start, e) }
        else -> filter.`when`?.let { w -> val (a, b) = Stream.whenRange(w, model.today); minOf(a, b)..maxOf(a, b) }
    }
    val chosenWhen = when {
        spanned != null -> Stream.daysWhen(spanned.first, spanned.second)
        start != null -> Stream.daysWhen(start, to ?: start)
        else -> null
    }
    val picking = start != null || spanning
    val summary = when {
        chosenWhen != null && (spanned != null || (start != null && to != null)) -> StreamLabels.`when`(chosenWhen, model.today)
        start != null -> "${DateKey.relativeDay(start, model.today)} · pick a last day, or Apply"
        else -> "Pick a day or a range"
    }

    val quickChoices = remember { listOf<Pair<String?, String>>(null to "Any date") + StreamLabels.whenOrder }
    val year = month.take(4).toIntOrNull() ?: 2026
    val firstYear = year - (year % 12)
    val headTitle = when (view) {
        DatePickerView.Days -> DateKey.formatMonth(month)
        DatePickerView.Months -> "$year"
        DatePickerView.Years -> "$firstYear – ${firstYear + 11}"
    }
    val stepMonths = when (view) {
        DatePickerView.Days -> 1
        DatePickerView.Months -> 12
        DatePickerView.Years -> 144
    }

    Sheet(dismiss, full = true) {
        Column(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Date", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text)
                IconButton(onClick = dismiss, modifier = Modifier.size(32.dp)) { Icon(Icons.Outlined.Close, "Close", tint = Theme.muted) }
            }
            HorizontalDivider(color = Theme.line)
            Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for ((key, label) in quickChoices) {
                        val on = !picking && filter.`when` == key
                        Row(
                            Modifier.clip(RoundedCornerShape(50)).background(if (on) Theme.accentSoft else Theme.sunken)
                                .clickable {
                                    if (filter.`when` != key) set(filter.copy(`when` = key))
                                    dismiss()
                                }
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(label, fontSize = 14.sp, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal, color = if (on) Theme.text else Theme.muted)
                            if (on) Icon(Icons.Outlined.Check, null, Modifier.size(14.dp), tint = Theme.accent)
                        }
                    }
                }
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Row(
                        Modifier.then(if (view != DatePickerView.Years) Modifier.clip(RoundedCornerShape(8.dp)).clickable {
                            view = if (view == DatePickerView.Days) DatePickerView.Months else DatePickerView.Years
                        } else Modifier).padding(horizontal = 6.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(headTitle, fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = Theme.text)
                        if (view != DatePickerView.Years) Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(18.dp), tint = Theme.text)
                    }
                    Spacer(Modifier.weight(1f))
                    IconButton(onClick = { month = DateKey.addMonths(month, -stepMonths) }) { Icon(Icons.Outlined.ChevronLeft, "Previous", tint = Theme.text) }
                    IconButton(onClick = { month = DateKey.addMonths(month, stepMonths) }) { Icon(Icons.Outlined.ChevronRight, "Next", tint = Theme.text) }
                }

                when (view) {
                    DatePickerView.Months -> {
                        val thisMonth = DateKey.monthKey(model.today)
                        Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (row in 0 until 4) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    for (col in 0 until 3) {
                                        val m = row * 3 + col + 1
                                        val key = "%04d-%02d".format(year, m)
                                        val label = DateKey.parse("$key-01")?.format(DateTimeFormatter.ofPattern("MMM", Locale.getDefault())) ?: "$m"
                                        val inRange = highlighted?.let { it.start <= "$key-31" && it.endInclusive >= "$key-01" } == true
                                        Column(
                                            Modifier.weight(1f).heightIn(min = 42.dp).clip(RoundedCornerShape(8.dp))
                                                .background(if (inRange) Theme.accentSoft else if (key == month) Theme.sunken else Color.Transparent)
                                                .clickable { month = key; view = DatePickerView.Days }
                                                .padding(vertical = 6.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.Center,
                                        ) {
                                            Text(label, fontSize = 14.sp, fontWeight = if (key == thisMonth) FontWeight.Bold else FontWeight.Normal, color = Theme.text)
                                            Box(Modifier.size(4.dp).clip(RoundedCornerShape(50)).background(if (key in writtenMonths) Theme.accent else Color.Transparent))
                                        }
                                    }
                                }
                            }
                        }
                    }
                    DatePickerView.Years -> {
                        val thisYear = model.today.take(4)
                        Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (row in 0 until 4) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    for (col in 0 until 3) {
                                        val y = "${firstYear + row * 3 + col}"
                                        val inRange = highlighted?.let { it.start <= "$y-12-31" && it.endInclusive >= "$y-01-01" } == true
                                        Column(
                                            Modifier.weight(1f).heightIn(min = 42.dp).clip(RoundedCornerShape(8.dp))
                                                .background(if (inRange) Theme.accentSoft else if (y == "$year") Theme.sunken else Color.Transparent)
                                                .clickable { month = "$y${month.drop(4)}"; view = DatePickerView.Months }
                                                .padding(vertical = 6.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.Center,
                                        ) {
                                            Text(y, fontSize = 14.sp, fontWeight = if (y == thisYear) FontWeight.Bold else FontWeight.Normal, color = Theme.text)
                                            Box(Modifier.size(4.dp).clip(RoundedCornerShape(50)).background(if (y in writtenYears) Theme.accent else Color.Transparent))
                                        }
                                    }
                                }
                            }
                        }
                    }
                    DatePickerView.Days -> {
                        MonthGrid(month, writtenDays, highlighted, anchor = if (spanning) from else null) { day ->
                            if (from == null || to != null || spanning) { from = day; to = null } else to = day
                        }
                        if (!spanning) {
                            Text(
                                "Set a length…",
                                Modifier.fillMaxWidth().padding(horizontal = 20.dp).clickable {
                                    if (from == null) from = model.today
                                    to = null
                                    spanning = true
                                },
                                fontSize = 14.sp,
                                color = Theme.accent,
                            )
                        } else if (start != null) {
                            val anchor = start
                            val shortAnchor = if (anchor == model.today) "today" else DateKey.parse(anchor)?.format(
                                DateTimeFormatter.ofPattern(if (anchor.take(4) != model.today.take(4)) "MMM d, yyyy" else "MMM d", Locale.getDefault())
                            ) ?: anchor
                            var unitMenu by remember { mutableStateOf(false) }
                            var sideMenu by remember { mutableStateOf(false) }
                            val sideLabels = mapOf(DateSpanSide.starting to "starting", DateSpanSide.ending to "ending", DateSpanSide.around to "either side of")
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 16.dp).clip(RoundedCornerShape(10.dp)).background(Theme.bg).padding(8.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Row(Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.sunken), verticalAlignment = Alignment.CenterVertically) {
                                    IconButton(onClick = { spanCount = maxOf(1, spanCount - 1) }, enabled = spanCount > 1, modifier = Modifier.size(28.dp)) {
                                        Icon(Icons.Outlined.Remove, "Fewer", Modifier.size(14.dp))
                                    }
                                    Text("$spanCount", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                                    IconButton(onClick = { spanCount = minOf(99, spanCount + 1) }, enabled = spanCount < 99, modifier = Modifier.size(28.dp)) {
                                        Icon(Icons.Outlined.Add, "More", Modifier.size(14.dp))
                                    }
                                }
                                Box {
                                    Text(
                                        if (spanCount == 1) spanUnit.name else "${spanUnit.name}s",
                                        Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.sunken).clickable { unitMenu = true }.padding(horizontal = 8.dp, vertical = 5.dp),
                                        fontSize = 14.sp, color = Theme.text,
                                    )
                                    DropdownMenu(unitMenu, { unitMenu = false }) {
                                        for (u in DateSpanUnit.entries) DropdownMenuItem(text = { Text(if (spanCount == 1) u.name else "${u.name}s") }, onClick = { spanUnit = u; unitMenu = false })
                                    }
                                }
                                Box {
                                    Text(
                                        sideLabels[activeSide]!!,
                                        Modifier.clip(RoundedCornerShape(6.dp)).background(Theme.sunken).clickable { sideMenu = true }.padding(horizontal = 8.dp, vertical = 5.dp),
                                        fontSize = 14.sp, color = Theme.text,
                                    )
                                    DropdownMenu(sideMenu, { sideMenu = false }) {
                                        for (s in DateSpanSide.entries) DropdownMenuItem(text = { Text(sideLabels[s]!!) }, onClick = { spanSide = s; sideMenu = false })
                                    }
                                }
                                Text(shortAnchor, fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                Icon(Icons.Outlined.Close, "Pick days instead", Modifier.size(18.dp).clickable { spanning = false }, tint = Theme.muted)
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = Theme.line)
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(summary, Modifier.weight(1f), fontSize = 13.sp, color = Theme.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                TextButton(onClick = dismiss) { Text("Cancel") }
                Button(onClick = { chosenWhen?.let { set(filter.copy(`when` = it)) }; dismiss() }, enabled = chosenWhen != null) { Text("Apply") }
            }
        }
    }
}

@Composable
fun MonthHeader(month: String, set: (String) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = { set(DateKey.addMonths(month, -1)) }) { Icon(Icons.Outlined.ChevronLeft, "Previous month", tint = Theme.text) }
        Text(DateKey.formatMonth(month), Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text, textAlign = TextAlign.Center)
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
fun MonthGrid(month: String, marked: Set<String>, selected: ClosedRange<String>?, anchor: String? = null, pick: (String) -> Unit) {
    val days = DateKey.monthGrid(month, weekStart)
    val today = DateKey.today()
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (i in 0 until 7) Text(weekStart.plus(i.toLong()).getDisplayName(DayStyle.NARROW, Locale.getDefault()), Modifier.width(38.dp), fontSize = 12.sp, color = Theme.muted, textAlign = TextAlign.Center)
        }
        for (row in 0 until 6) Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (day in days.subList(row * 7, row * 7 + 7)) {
                val inMonth = DateKey.monthKey(day) == month
                val on = selected?.contains(day) == true
                val isAnchor = anchor == day
                Column(
                    Modifier.size(38.dp).clip(RoundedCornerShape(8.dp))
                        .background(if (on) Theme.accentSoft else Color.Transparent)
                        .then(if (isAnchor) Modifier.border(1.5.dp, Theme.accent, RoundedCornerShape(8.dp)) else Modifier)
                        .clickable { pick(day) },
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
                ) {
                    Text("${day.takeLast(2).toInt()}", color = if (inMonth) Theme.text else Theme.muted.copy(alpha = 0.6f), fontWeight = if (day == today) FontWeight.Bold else FontWeight.Normal, fontSize = 15.sp)
                    Box(Modifier.size(4.dp).clip(RoundedCornerShape(50)).background(if (day in marked) Theme.accent else Color.Transparent))
                }
            }
        }
    }
}

// Order, Columns, Layout, and Space ⋯ menus

/** Quiet trailing button at the filter row's right: icon + label on wide screens, icon alone on narrow phones. */
@Composable
private fun FilterRowEndButton(
    title: String,
    label: String,
    icon: ImageVector,
    compact: Boolean,
    items: () -> List<FilterPickItem>,
) {
    var open by remember { mutableStateOf(false) }
    Row(
        Modifier.heightIn(min = 28.dp).clip(RoundedCornerShape(8.dp))
            .clickable { open = true }
            .padding(horizontal = if (compact) 6.dp else 8.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, "$title: $label", Modifier.size(16.dp), tint = Theme.muted)
        if (!compact) Text(label, fontSize = 13.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(14.dp), tint = Theme.muted)
    }
    if (open) {
        val list = remember { items() }
        PickMenuSheet(title, null, null, list) { open = false }
    }
}

/** Order (on a list) or Columns (on a board), placed at the filter row's right. */
@Composable
fun SortOrColumnsMenu(filter: StreamFilter, set: (StreamFilter) -> Unit, compact: Boolean) {
    val model = LocalModel.current
    val groups = model.index.tagGroups.groups
    val board = filter.board
    if (board != null) {
        val named = if (board == "state") "By todo state" else groups.firstOrNull { it.id == board }?.let { "By ${it.title.lowercase()}" } ?: "Columns"
        FilterRowEndButton("Columns", named, Icons.Outlined.Category, compact) {
            listOf(FilterPickItem("state", "By todo state", Icons.Outlined.CheckCircle, checked = board == "state") {
                set(filter.copy(board = "state"))
            }) + groups.filter { it.members.isNotEmpty() }.map { g ->
                FilterPickItem(g.id, "By ${g.title.lowercase()}", Icons.AutoMirrored.Outlined.Label, checked = board == g.id) {
                    set(filter.copy(board = g.id))
                }
            }
        }
    } else {
        val label = StreamLabels.sort(filter.sort, groups)
        FilterRowEndButton("Sort", label, Icons.Outlined.SwapVert, compact) {
            StreamLabels.sorts.map { (sort, text) ->
                FilterPickItem(text, text, checked = filter.sort == sort) { set(filter.copy(sort = sort)) }
            } + groups.filter { it.ordered && it.members.isNotEmpty() }.map { g ->
                val s = StreamFilter.Sort.Group(g.id)
                FilterPickItem("group:${g.id}", "By ${g.title.lowercase()}", checked = filter.sort == s) { set(filter.copy(sort = s)) }
            }
        }
    }
}

private fun layoutIcon(layout: SpaceLayout): ImageVector = when (layout) {
    SpaceLayout.List -> Icons.AutoMirrored.Outlined.List
    SpaceLayout.Board -> Icons.Outlined.ViewKanban
    SpaceLayout.Calendar -> Icons.Outlined.CalendarMonth
    SpaceLayout.Timeline -> Icons.Outlined.Timeline
    SpaceLayout.Map -> Icons.Outlined.Map
    SpaceLayout.Photos -> Icons.Outlined.Photo
    SpaceLayout.Links -> Icons.Outlined.Link
    SpaceLayout.Files -> Icons.AutoMirrored.Outlined.InsertDriveFile
}

/** Layout switcher at the filter row's right: List, Board, Calendar, Timeline, Map, then under What they hold: Photos, Links, Files. */
@Composable
fun LayoutMenu(current: SpaceLayout, filter: StreamFilter, compact: Boolean, onlyLists: Boolean = false) {
    val model = LocalModel.current
    val inSpace = filter.vaultId != null && !filter.across && !filter.archived
    if (!inSpace && current != SpaceLayout.List && current != SpaceLayout.Board) return
    val boardsOn = model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.BOARDS)
    val planningOn = model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PLANNING)
    val base = if (onlyLists || !inSpace) listOf(SpaceLayout.List, SpaceLayout.Board) else SpaceLayout.entries
    val shown = base.filter { layout ->
        if (layout == current) true
        else if (layout == SpaceLayout.Board && !boardsOn) false
        else if ((layout == SpaceLayout.Calendar || layout == SpaceLayout.Timeline) && !planningOn) false
        else true
    }
    if (shown.size <= 1) return
    FilterRowEndButton("Show as", current.label, layoutIcon(current), compact) {
        shown.map { layout ->
            FilterPickItem(
                id = layout.name,
                label = layout.label,
                icon = layoutIcon(layout),
                headingId = if (layout.isHeld) "held" else null,
                headingTitle = if (layout.isHeld) "What they hold" else null,
                checked = layout == current,
            ) {
                if (layout != current) {
                    model.page = when (layout) {
                        SpaceLayout.List -> Page.Journal(filter.copy(board = null))
                        SpaceLayout.Board -> Page.Journal(filter.copy(board = filter.board ?: "state"))
                        SpaceLayout.Calendar -> {
                            val status = if (filter.status == StreamFilter.TodoStatus.today || filter.status == StreamFilter.TodoStatus.upcoming) null else filter.status
                            Page.Calendar(StreamFilter(type = StreamFilter.EntryType.todo, status = status, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                        }
                        SpaceLayout.Timeline -> {
                            val status = if (filter.status == StreamFilter.TodoStatus.today || filter.status == StreamFilter.TodoStatus.upcoming) null else filter.status
                            Page.Timeline(StreamFilter(type = StreamFilter.EntryType.todo, status = status, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                        }
                        SpaceLayout.Map -> Page.Map(StreamFilter(`when` = filter.`when`, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                        SpaceLayout.Photos -> Page.Photos(StreamFilter(`when` = filter.`when`, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                        SpaceLayout.Links -> Page.Links(StreamFilter(`when` = filter.`when`, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                        SpaceLayout.Files -> Page.Files(StreamFilter(`when` = filter.`when`, tagId = filter.tagId, vaultId = filter.vaultId, across = false))
                    }
                }
            }
        }
    }
}

/** A space's `⋯` button in its title bar (space places, settings, and on phones, call and shared-space actions). */
@Composable
fun SpaceMenuButton(
    vaultId: String,
    here: SpacePlace? = null,
    includeCalls: Boolean = false,
    notifySilenced: Boolean = false,
    onNotify: (() -> Unit)? = null,
    onRoomInfo: (() -> Unit)? = null,
    isTemplatesView: Boolean = false,
    hasArchivedInFeedSpace: Boolean? = null,
    onSyncFeeds: (() -> Unit)? = null,
    syncingFeeds: Boolean = false,
) {
    val model = LocalModel.current
    val vault = model.vault(vaultId) ?: return
    val session = vault.aiSession()
    val resolvedHasArchived = hasArchivedInFeedSpace ?: remember(vault.id, vault.isFeedSpace, model.shown) {
        vault.isFeedSpace && model.shown.live.any { it.isEntry && it.archived && it.vaultId == vault.id }
    }
    val menuChrome = resolveSpaceChromeVisibility(
        SpaceChromeInput(
            hasSpace = true,
            isFeedSpace = vault.isFeedSpace,
            isLocked = vault.id in model.lockedVaults,
            isWithheld = vault.isWithheld,
            isArchivedView = here != null,
            isTemplatesView = isTemplatesView,
            viewOnly = model.viewOnly,
            canPost = vault.canPost,
            isAdmin = vault.isAdmin,
            isSharedSpace = (vault.members ?: 1) > 1,
            hasPinLock = vault.isPrivate,
            hasArchivedInFeedSpace = resolvedHasArchived,
            aiMcpEnabled = model.isFeatureEnabled(FeatureFlags.AI_MCP),
            canOpenAiSession = session != null || vault.canOpenTempAi,
        ),
    )
    // Hide the space menu completely while locked or withheld so no non-working Archive/Trash/History/Settings options show.
    if (!menuChrome.showHeaderSpaceMenu) return
    val showCalls = includeCalls && menuChrome.showSpaceMenuCalls
    val runWithPerms = if (showCalls) rememberCallPermissionRunner() else null
    var open by remember { mutableStateOf(false) }
    IconButton(onClick = { open = true }) {
        Icon(Icons.Outlined.MoreVert, "More in ${vault.name}", tint = Theme.text)
    }
    if (open) {
        val syncItems = if (menuChrome.showSpaceMenuSyncFeeds && onSyncFeeds != null) {
            listOf(
                FilterPickItem(
                    id = "sync-feeds",
                    label = if (syncingFeeds) "Syncing feeds…" else "Sync feeds",
                    icon = Icons.Outlined.Refresh,
                    checked = false,
                ) {
                    if (!syncingFeeds) onSyncFeeds()
                },
            )
        } else emptyList()
        val callItems = if (showCalls && runWithPerms != null) {
            val shared = (vault.members ?: 1) > 1
            val telegram = vault.chat?.telegram != null
            val calls = model.calls
            fun start(kind: String) {
                runWithPerms(kind == "video") {
                    calls.startCall(vault.id, kind, invite = !shared, postInviteToChat = telegram && !shared)
                }
            }
            listOf(
                FilterPickItem("call-voice", "Voice call", Icons.Outlined.Call, headingId = "calls", headingTitle = "Call", checked = false) { start("voice") },
                FilterPickItem("call-video", "Video call", Icons.Outlined.Videocam, headingId = "calls", headingTitle = "Call", checked = false) { start("video") },
            )
        } else {
            emptyList()
        }
        val spaceHeadingId = if (callItems.isNotEmpty()) "space" else null
        val spaceHeadingTitle = if (callItems.isNotEmpty()) "Space" else null
        val sharedItems = buildList {
            if (onNotify != null && menuChrome.showSpaceMenuNotify) {
                add(
                    FilterPickItem(
                        "notify",
                        "Notifications",
                        if (notifySilenced) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                        headingId = spaceHeadingId,
                        headingTitle = spaceHeadingTitle,
                        checked = false,
                        onPick = onNotify,
                    ),
                )
            }
            if (onRoomInfo != null && menuChrome.showSpaceMenuRoomInfo) {
                add(
                    FilterPickItem(
                        "room-info",
                        "About this space",
                        Icons.Outlined.Info,
                        headingId = spaceHeadingId,
                        headingTitle = spaceHeadingTitle,
                        checked = false,
                        onPick = onRoomInfo,
                    ),
                )
            }
        }
        val lockItems = if (menuChrome.showHeaderLockButton) {
            listOf(
                FilterPickItem("lock-now", "Lock now", Icons.Outlined.Lock, headingId = "settings", headingTitle = "Settings", checked = false) {
                    model.lockNow(vault.id)
                },
            )
        } else emptyList()
        val aiSessionItems = if (menuChrome.showSpaceMenuAiSession) {
            listOf(
                FilterPickItem(
                    id = "ai-temp-session",
                    label = if (session != null) "Revoke temporary AI" else "Allow AI for 5 min",
                    icon = Icons.Outlined.Schedule,
                    headingId = "settings",
                    headingTitle = "Settings",
                    checked = session != null,
                ) {
                    model.scope.launch { model.setAiSession(vault.id, if (session != null) null else "write") }
                },
            )
        } else emptyList()
        val translateEnabled = Translations.configFor(vault.id).enabled
        val coreSpaceItems = buildList {
            if (here == null) {
                add(
                    FilterPickItem("translate-space", "Translate space", Icons.Outlined.Translate, headingId = spaceHeadingId, headingTitle = spaceHeadingTitle, checked = translateEnabled) {
                        Translations.updateSpaceConfig(vault.id) { it.copy(enabled = !it.enabled) }
                    },
                )
            }
            if (menuChrome.showSpaceMenuViewOnly) {
                add(
                    FilterPickItem("view-only", "View only", Icons.Outlined.Visibility, headingId = spaceHeadingId, headingTitle = spaceHeadingTitle, checked = model.viewOnly) {
                        model.viewOnly = !model.viewOnly
                    },
                )
            }
            if (menuChrome.showSpaceMenuArchive) {
                add(
                    FilterPickItem("archive", "Archive", Icons.Outlined.Archive, headingId = spaceHeadingId, headingTitle = spaceHeadingTitle, checked = here == SpacePlace.Archive) {
                        if (here != SpacePlace.Archive) model.page = Page.Journal(StreamFilter(vaultId = vault.id, archived = true, across = false))
                    },
                )
            }
            if (menuChrome.showSpaceMenuTrash) {
                add(
                    FilterPickItem("trash", "Trash", Icons.Outlined.Delete, headingId = spaceHeadingId, headingTitle = spaceHeadingTitle, checked = here == SpacePlace.Trash) {
                        if (here != SpacePlace.Trash) model.page = Page.Trash(StreamFilter(vaultId = vault.id, across = false))
                    },
                )
            }
            if (menuChrome.showSpaceMenuHistory) {
                add(
                    FilterPickItem("history", "History", Icons.Outlined.History, headingId = spaceHeadingId, headingTitle = spaceHeadingTitle, checked = here == SpacePlace.History) {
                        if (here != SpacePlace.History) model.page = Page.History(StreamFilter(vaultId = vault.id, across = false))
                    },
                )
            }
        }
        val items = syncItems + callItems + sharedItems + coreSpaceItems + lockItems + aiSessionItems + listOf(
            FilterPickItem("settings", "Space settings", Icons.Outlined.Settings, headingId = "settings", headingTitle = "Settings", checked = here == SpacePlace.Settings) {
                if (here != SpacePlace.Settings) model.page = Page.SpaceSettings(vault.id)
            },
        )
        PickMenuSheet(vault.name, null, null, items) { open = false }
    }
}

/** Back action returning to a space from its own Archive, Trash, History, or Settings (works on tablets too). */
fun spaceBackAction(model: AppModel, vaultId: String): () -> Unit = {
    if (model.trail.lastOrNull()?.place == "space:$vaultId") model.back()
    else {
        val v = model.vault(vaultId)
        model.page = if (v != null) Page.forSpace(v, vaultId in model.lockedVaults) else Page.Journal(StreamFilter(vaultId = vaultId))
    }
}
