package dev.notesapp.app

import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.DateKey
import dev.notesapp.core.EntryParser
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SaveResult
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TimeKey
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.format.TextStyle
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.roundToInt

/** A todo on the calendar and the timeline, from its start to its due date, as the web's `Span`. */
data class Span(val card: Card, val from: String, val to: String) {
    /** The days it covers within a run of days: the index of its first, and how many. */
    fun place(days: List<String>): Pair<Int, Int>? {
        val first = days.first()
        val last = days.last()
        if (to < first || from > last) return null
        val a = maxOf(from, first)
        val b = minOf(to, last)
        return DateKey.daysBetween(first, a) to DateKey.daysBetween(a, b) + 1
    }

    companion object {
        /** The todos' spans, the earliest first, a longer one before a shorter from the same day, then by time and title. */
        fun of(todos: List<Card>): List<Span> = todos.mapNotNull { c -> c.span?.let { Span(c, it.first, it.second) } }
            .sortedWith(compareBy<Span> { it.from }.thenByDescending { it.to }.thenBy { it.card.dueTime ?: "99" }.thenBy { it.card.title }.thenBy { it.card.id })

        /** The spans in a run of days in rows, each holding spans that don't overlap, so a span keeps one row. */
        fun lanes(days: List<String>, all: List<Span>): List<List<Span>> {
            val rows = mutableListOf<MutableList<Span>>()
            for (s in all) {
                if (s.to < days.first() || s.from > days.last()) continue
                rows.firstOrNull { it.last().to < s.from }?.add(s) ?: rows.add(mutableListOf(s))
            }
            return rows
        }
    }
}

/** A span's tint, as the web's chips and bars: the todo's color, waiting grey, the accent otherwise. */
@Composable
private fun spanFill(card: Card): Color = when {
    card.waiting && !card.isDone -> if (Theme.dark) Color(0xFF394340) else Theme.sunken
    card.color != null -> Theme.tint(card.color!!).copy(alpha = if (Theme.dark) 0.48f else 0.35f)
    else -> if (Theme.dark) Color(0xFF28554D) else Theme.accentSoft
}

/** Paging through months or weeks, with Today, at the top of the page at every width, matching the web's head row. */
@Composable
private fun DateNav(
    label: String,
    earlier: String,
    later: String,
    onEarlier: () -> Unit,
    onLater: () -> Unit,
    extra: (@Composable () -> Unit)? = null,
    onToday: () -> Unit,
) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        extra?.invoke()
        OutlinedButton(onClick = onToday) { Text("Today") }
        IconButton(onClick = onEarlier) { Icon(Icons.Outlined.ChevronLeft, earlier, tint = Theme.text) }
        IconButton(onClick = onLater) { Icon(Icons.Outlined.ChevronRight, later, tint = Theme.text) }
    }
}

/**
 * The month as a calendar with the todos on it, as the web app's: each from its start to its due date in rows that keep
 * a span on one line through its week, named on its first day and at the start of each week. A day is picked by
 * pressing it: its todos, and a box to add one due that day, show under the month. On a phone, where a day is too narrow
 * for names, a day shows how many it has.
 */
@Composable
fun CalendarPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(type = StreamFilter.EntryType.todo, across = true)) {
    val model = LocalModel.current
    var month by remember { mutableStateOf(DateKey.monthKey(DateKey.today())) }
    var picked by remember { mutableStateOf<String?>(null) }
    var filter by remember(initialFilter) { mutableStateOf(initialFilter.copy(type = StreamFilter.EntryType.todo)) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    val narrow = openDrawer != null
    val inSpace = if (!filter.across) filter.vaultId else null
    val q = query.trim()
    val hits = if (q.isEmpty()) null else remember(q, model.index, model.readySearch, model.photoVision, model.readyPhotoText, model.vaults) { model.searchFor(q).map { it.card.id }.toSet() }
    val all = remember(model.index, filter, model.folderScope, model.today, model.sharedInto, model.vaults, hits) {
        Span.of(model.datedTodos(filter).filter { hits == null || it.id in hits })
    }
    val grid = DateKey.monthGrid(month, weekStart)
    val weeks = (0 until 6).map { grid.subList(it * 7, it * 7 + 7) }
    val day = picked ?: if (DateKey.monthKey(model.today) == month) model.today else "$month-01"
    val diaryDays = remember(model.index) { model.index.live.filter { it.isEntry && it.vaultId == model.diaryVault?.id }.map(Stream::entryDay).toSet() }
    fun go(by: Int) { month = DateKey.addMonths(month, by); picked = null }
    val barTitle = inSpace?.let { model.vault(it)?.name } ?: "Calendar"
    val dayBounds = remember(month) { mutableStateMapOf<String, Rect>() }
    var dragging by remember(month) { mutableStateOf<CalendarDrag?>(null) }
    var rootOrigin by remember { mutableStateOf(Offset.Zero) }
    Box(Modifier.fillMaxSize().background(Theme.bg).onGloballyPositioned { rootOrigin = it.positionInRoot() }) {
        Column(Modifier.fillMaxSize()) {
            TopBar(
                barTitle, openDrawer,
                search = if (searching) TopBarSearch(query, "Search $barTitle", { query = it }) { searching = false; query = "" } else null,
            ) {
                IconButton(onClick = { searching = !searching; if (!searching) query = "" }) {
                    Icon(Icons.Outlined.Search, "Search", tint = Theme.text)
                }
                if (inSpace != null) SpaceMenuButton(inSpace)
            }
            androidx.activity.compose.BackHandler(searching) { searching = false; query = "" }
            DatedFilter(filter, layout = SpaceLayout.Calendar, compact = narrow) { filter = it }
            DateNav(DateKey.formatMonth(month), "Previous month", "Next month", { go(-1) }, { go(1) }) { month = DateKey.monthKey(model.today); picked = model.today }
            // Apply imePadding before verticalScroll so the viewport shrinks above the keyboard and lower inputs auto-scroll.
            Column(Modifier.weight(1f).imePadding().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row {
                    for (i in 0 until 7) Text(weekStart.plus(i.toLong()).getDisplayName(TextStyle.SHORT, Locale.getDefault()), Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted, textAlign = TextAlign.Center)
                }
                for (week in weeks) MonthWeek(
                    week = week,
                    month = month,
                    all = all,
                    picked = day,
                    diaryDays = diaryDays,
                    narrow = narrow,
                    dayBounds = dayBounds,
                    dragging = dragging,
                    onDragUpdate = { dragging = it },
                    onDrop = { cardId, fromDay, toDay ->
                        val delta = DateKey.daysBetween(fromDay, toDay)
                        if (delta != 0) model.shift(cardId, delta)
                        picked = toDay
                        if (DateKey.monthKey(toDay) != month) month = DateKey.monthKey(toDay)
                    },
                ) { d -> picked = d; if (DateKey.monthKey(d) != month) month = DateKey.monthKey(d) }
                DayAgenda(day, all, Modifier.padding(top = 18.dp, bottom = 24.dp))
            }
        }
        dragging?.let { d ->
            val localPos = d.pointerRoot - rootOrigin
            Row(
                Modifier
                    .offset { IntOffset((localPos.x - 40f).roundToInt(), (localPos.y - 16f).roundToInt()) }
                    .clip(RoundedCornerShape(7.dp))
                    .background(spanFill(d.card))
                    .border(1.5.dp, Theme.accent, RoundedCornerShape(7.dp))
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(d.card.displayTitle, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

private data class CalendarDrag(
    val card: Card,
    val fromDay: String,
    val pointerRoot: Offset,
    val overDay: String?,
)

/** Returns the YYYY-MM-DD key of the calendar day cell containing `pointer`, or null if outside all cells. */
internal fun calendarDayAt(dayBounds: Map<String, Rect>, pointer: Offset): String? =
    dayBounds.entries.firstOrNull { (_, rect) -> rect.contains(pointer) }?.key

private const val SHOWN_LANES = 3

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MonthWeek(
    week: List<String>,
    month: String,
    all: List<Span>,
    picked: String,
    diaryDays: Set<String>,
    narrow: Boolean,
    dayBounds: MutableMap<String, Rect>,
    dragging: CalendarDrag?,
    onDragUpdate: (CalendarDrag?) -> Unit,
    onDrop: (cardId: String, fromDay: String, toDay: String) -> Unit,
    pick: (String) -> Unit,
) {
    val model = LocalModel.current
    val density = LocalDensity.current
    val rows = remember(week, all) { Span.lanes(week, all) }
    val shown = rows.take(SHOWN_LANES)
    val dayCircleSize = maxOf(24.dp, with(density) { 15.sp.toDp() + 6.dp })
    val head = maxOf(28.dp, dayCircleSize + 4.dp)
    val lane = 22.dp
    val moreBand = if (rows.size > shown.size) with(density) { maxOf(22.dp, 13.sp.toDp() + 8.dp) } else 0.dp
    val height = if (narrow) maxOf(52.dp, with(density) { dayCircleSize + 13.sp.toDp() + 12.dp }) else maxOf(102.dp, head + lane * shown.size + moreBand + 10.dp)
    val latestOnDragUpdate by rememberUpdatedState(onDragUpdate)
    val latestOnDrop by rememberUpdatedState(onDrop)
    BoxWithConstraints(Modifier.fillMaxWidth().height(height)) {
        val col = (maxWidth - 18.dp) / 7
        Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            for (d in week) {
                val count = rows.count { l -> l.any { it.from <= d && d <= it.to } }
                val more = count - shown.count { l -> l.any { it.from <= d && d <= it.to } }
                val today = d == model.today
                val isDropTarget = !narrow && dragging?.overDay == d
                var menu by remember { mutableStateOf(false) }
                Box(
                    Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .then(if (!narrow) Modifier.onGloballyPositioned { dayBounds[d] = it.boundsInRoot() } else Modifier),
                ) {
                    val baseBg = when {
                        isDropTarget -> Theme.accentSoft
                        DateKey.monthKey(d) == month -> Theme.surface
                        else -> Theme.surface.copy(alpha = 0.45f)
                    }
                    // Give Today a subtle pine wash over its surface and soften the picked border so multi-day bars aren't visually sliced.
                    val borderMod = when {
                        isDropTarget -> Modifier.border(2.dp, Theme.accent, RoundedCornerShape(9.dp))
                        d == picked -> Modifier.border(1.5.dp, Theme.accent.copy(alpha = 0.55f), RoundedCornerShape(9.dp))
                        else -> Modifier
                    }
                    Column(
                        Modifier.fillMaxSize().clip(RoundedCornerShape(9.dp)).background(baseBg)
                            .then(if (today && !isDropTarget) Modifier.background(Theme.accent.copy(alpha = 0.08f)) else Modifier)
                            .then(borderMod)
                            .combinedClickable(onClick = { pick(d) }, onLongClick = { menu = true }).padding(top = 4.dp),
                        horizontalAlignment = if (narrow) Alignment.CenterHorizontally else Alignment.Start,
                    ) {
                        val dayCircle: @Composable () -> Unit = {
                            Box(
                                Modifier
                                    .size(dayCircleSize)
                                    .clip(CircleShape)
                                    .background(if (today) Theme.accent else Color.Transparent),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    "${d.takeLast(2).toInt()}",
                                    fontSize = 13.sp,
                                    lineHeight = 15.sp,
                                    fontWeight = if (today) FontWeight.SemiBold else FontWeight.Normal,
                                    textAlign = TextAlign.Center,
                                    maxLines = 1,
                                    softWrap = false,
                                    color = if (today) Theme.onAccent else if (DateKey.monthKey(d) == month) Theme.text else Theme.muted,
                                )
                            }
                        }
                        if (narrow) {
                            // Keep the Today circle dead-center on phones by anchoring the diary dot in the corner rather than beside it.
                            Box(Modifier.fillMaxWidth()) {
                                Box(Modifier.align(Alignment.Center)) { dayCircle() }
                                if (d in diaryDays) Box(Modifier.align(Alignment.TopEnd).padding(top = 2.dp, end = 4.dp).size(5.dp).clip(CircleShape).background(Theme.accent))
                            }
                        } else {
                            Row(Modifier.padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                dayCircle()
                                if (d in diaryDays) Box(Modifier.size(5.dp).clip(CircleShape).background(Theme.accent))
                            }
                        }
                        if (narrow && count > 0) {
                            Box(
                                Modifier
                                    .padding(top = 2.dp)
                                    .testTag("calendar-day-pill-$d")
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Theme.accentSoft)
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    "$count",
                                    fontSize = 11.sp,
                                    lineHeight = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = Theme.accent,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        Spacer(Modifier.weight(1f))
                        if (!narrow && more > 0) Text(
                            "+$more more",
                            Modifier.padding(start = 6.dp, end = 4.dp, bottom = 4.dp),
                            fontSize = 11.sp,
                            lineHeight = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            color = Theme.muted,
                        )
                    }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("Written this day") }, onClick = { menu = false; model.page = Page.Journal(StreamFilter(`when` = d)) })
                        model.diaryVault?.let { v -> DropdownMenuItem(text = { Text("Diary for this day") }, onClick = { menu = false; model.page = Page.Journal(StreamFilter(`when` = d, vaultId = v.id)) }) }
                    }
                }
            }
        }
        if (!narrow) shown.forEachIndexed { n, laneSpans ->
            for (span in laneSpans) {
                val (at, length) = span.place(week) ?: continue
                val starts = span.from >= week.first()
                val ends = span.to <= week.last()
                val width = (col + 3.dp) * length - 3.dp - (if (starts) 4.dp else 0.dp) - (if (ends) 4.dp else 0.dp)
                val time = span.card.dueTime?.takeIf { maxOf(span.from, week.first()) == span.to }
                val shape = RoundedCornerShape(topStart = if (starts) 6.dp else 0.dp, bottomStart = if (starts) 6.dp else 0.dp, topEnd = if (ends) 6.dp else 0.dp, bottomEnd = if (ends) 6.dp else 0.dp)
                val movable = model.canEdit(span.card)
                val latestSpan by rememberUpdatedState(span)
                var pillOrigin by remember(span.card.id, week.first()) { mutableStateOf(Offset.Zero) }
                val isDragged = dragging?.card?.id == span.card.id
                Row(
                    Modifier
                        .offset(x = (col + 3.dp) * at + (if (starts) 4.dp else 0.dp), y = head + lane * n)
                        .width(maxOf(8.dp, width))
                        .height(20.dp)
                        .alpha(if (isDragged) 0.35f else 1f)
                        .clip(shape)
                        .background(spanFill(span.card))
                        .onGloballyPositioned { pillOrigin = it.positionInRoot() }
                        .then(
                            if (movable) Modifier.pointerInput(span.card.id, week.first()) {
                                var pointer = Offset.Zero
                                var fromDay = maxOf(latestSpan.from, week.first())
                                detectDragGestures(
                                    onDragStart = { local ->
                                        pointer = pillOrigin + local
                                        fromDay = calendarDayAt(dayBounds, pointer) ?: maxOf(latestSpan.from, week.first())
                                        latestOnDragUpdate(CalendarDrag(latestSpan.card, fromDay, pointer, fromDay))
                                    },
                                    onDrag = { change, amount ->
                                        change.consume()
                                        pointer += amount
                                        val over = calendarDayAt(dayBounds, pointer)
                                        latestOnDragUpdate(CalendarDrag(latestSpan.card, fromDay, pointer, over))
                                    },
                                    onDragEnd = {
                                        val target = calendarDayAt(dayBounds, pointer)
                                        latestOnDragUpdate(null)
                                        if (target != null && target != fromDay) {
                                            latestOnDrop(latestSpan.card.id, fromDay, target)
                                        }
                                    },
                                    onDragCancel = { latestOnDragUpdate(null) },
                                )
                            } else Modifier,
                        )
                        .clickable { model.openEntry = span.card.id }
                        .padding(horizontal = 6.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (time != null) Text(time, fontSize = 12.sp, color = Theme.muted)
                    Text(span.card.displayTitle, fontSize = 12.sp, color = if (span.card.isDone) Theme.muted else Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/** The picked day under the month: its todos, ticked or opened from here, and a box to add one due that day. */
@Composable
private fun DayAgenda(day: String, all: List<Span>, modifier: Modifier) {
    val model = LocalModel.current
    var text by remember { mutableStateOf("") }
    val items = all.filter { it.from <= day && day <= it.to }
    fun add() {
        val typed = text
        if (typed.isBlank()) return
        model.scope.launch {
            when (model.save(EntryParser.parseEntries(typed, model.today, allTodos = true), SaveOptions(due = day))) {
                is SaveResult.Saved -> if (text == typed) text = ""
                is SaveResult.Unlock -> model.say("Unlock the space first.")
                else -> {}
            }
        }
    }
    Column(modifier) {
        Row(Modifier.padding(bottom = 6.dp), verticalAlignment = Alignment.Bottom) {
            Text(DateKey.relativeDay(day, model.today), Modifier.weight(1f), fontFamily = FontFamily.Serif, fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
            Text("Written this day", Modifier.clickable { model.page = Page.Journal(StreamFilter(`when` = day)) }, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = Theme.accent)
        }
        if (items.isEmpty()) Text("Nothing due or under way.", Modifier.padding(vertical = 4.dp), color = Theme.muted)
        for (s in items) {
            Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TodoCheck(s.card)
                Text(s.card.displayTitle, Modifier.weight(1f).clickable { model.openEntry = s.card.id }, color = if (s.card.isDone) Theme.muted else Theme.text)
                Text(if (s.from != s.to) "${DateKey.relativeDay(s.from, model.today)} – ${DateKey.relativeDay(s.to, model.today)}" else s.card.dueTime?.let { TimeKey.format(it) } ?: "", fontSize = 13.sp, color = Theme.muted, textAlign = TextAlign.End)
            }
            HorizontalDivider(color = Theme.line)
        }
        if (!model.viewOnly) Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Outlined.Add, null, Modifier.size(16.dp), tint = Theme.muted)
            BasicTextField(
                text, { text = it }, Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(8.dp)).padding(horizontal = 10.dp, vertical = 8.dp),
                singleLine = true, textStyle = androidx.compose.ui.text.TextStyle(color = Theme.text, fontSize = 16.sp), cursorBrush = SolidColor(Theme.accent),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done), keyboardActions = KeyboardActions(onDone = { add() }),
                decorationBox = { inner -> if (text.isEmpty()) Text("Add a todo due ${DateKey.relativeDayInSentence(day, model.today)}", color = Theme.muted, fontSize = 16.sp); inner() },
            )
        }
    }
}

/**
 * Todos as bars on a run of weeks, as the web app's Timeline: one row each, its name in a column on the left, from its
 * start date to its due date, or a short bar on the day it has. A bar is dragged to move both dates, or by an end to
 * change one. The arrows move two weeks at a time.
 */
@Composable
fun TimelinePage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(type = StreamFilter.EntryType.todo, across = true)) {
    val model = LocalModel.current
    val narrow = openDrawer != null
    var from by remember { mutableStateOf<String?>(null) }
    var filter by remember(initialFilter) { mutableStateOf(initialFilter.copy(type = StreamFilter.EntryType.todo)) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var showDone by remember { mutableStateOf(false) }
    val inSpace = if (!filter.across) filter.vaultId else null
    val q = query.trim()
    val hits = if (q.isEmpty()) null else remember(q, model.index, model.readySearch, model.photoVision, model.readyPhotoText, model.vaults) { model.searchFor(q).map { it.card.id }.toSet() }
    val start = from ?: DateKey.adding(-7, weekOf(model.today))
    val days = remember(start) { (0 until 56).map { DateKey.adding(it, start) } }
    val dayCells = remember(days) {
        days.mapIndexed { i, d ->
            val date = LocalDate.parse(d)
            val shortMonth = date.month.getDisplayName(TextStyle.SHORT, Locale.getDefault())
            TimelineDayCell(
                key = d,
                dayOfMonth = date.dayOfMonth.toString(),
                weekdayLetter = date.dayOfWeek.getDisplayName(TextStyle.NARROW, Locale.getDefault()),
                monthShort = if (i == 0 || d.endsWith("-01")) shortMonth else null,
                monthName = shortMonth,
                isWeekend = date.dayOfWeek.value >= 6,
            )
        }
    }
    val placed = remember(model.index, filter, model.folderScope, model.today, model.sharedInto, model.vaults, hits, days) {
        Span.of(model.datedTodos(filter).filter { hits == null || it.id in hits }).mapNotNull { s -> s.place(days)?.let { Triple(s, it.first, it.second) } }
    }
    val doneCount = remember(placed) { placed.count { it.first.card.isDone } }
    val includeDone = showDone || filter.status == StreamFilter.TodoStatus.done
    val rows = remember(placed, includeDone) { if (includeDone) placed else placed.filterNot { it.first.card.isDone } }
    val dayWidth = 34.dp
    val names = if (narrow) 168.dp else 220.dp
    val rowHeight = if (narrow) 40.dp else 34.dp
    val barTitle = inSpace?.let { model.vault(it)?.name } ?: "Timeline"
    val hScroll = rememberScrollState()
    val density = LocalDensity.current
    var scrollToTodayTick by remember { mutableIntStateOf(0) }
    // Default window (`from == null`) opens near today; paged windows start at 0. `scrollToTodayTick` re-scrolls when `from` is already null.
    LaunchedEffect(start, scrollToTodayTick) {
        val todayAt = days.indexOf(model.today)
        val targetPx = if (from == null && todayAt >= 0) {
            with(density) { (dayWidth * (todayAt - (if (narrow) 2 else 5)).coerceAtLeast(0)).roundToPx() }
        } else 0
        hScroll.scrollTo(targetPx)
    }
    val rangeLabel = remember(days, narrow, model.today) {
        val d0 = LocalDate.parse(days.first())
        val d1 = LocalDate.parse(days.last())
        val m0 = d0.month.getDisplayName(TextStyle.SHORT, Locale.getDefault())
        val m1 = d1.month.getDisplayName(TextStyle.SHORT, Locale.getDefault())
        val thisYear = LocalDate.parse(model.today).year
        when {
            // As the web's compact `formatRange`, so the label fits beside the arrows on a narrow bar: no years across a
            // year boundary, and otherwise the year only when it isn't this one.
            narrow && (d0.year != d1.year || d1.year == thisYear) -> "$m0 ${d0.dayOfMonth} – $m1 ${d1.dayOfMonth}"
            d0.year == d1.year -> "$m0 ${d0.dayOfMonth} – $m1 ${d1.dayOfMonth}, ${d1.year}"
            else -> "$m0 ${d0.dayOfMonth}, ${d0.year} – $m1 ${d1.dayOfMonth}, ${d1.year}"
        }
    }
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            barTitle, openDrawer,
            search = if (searching) TopBarSearch(query, "Search $barTitle", { query = it }) { searching = false; query = "" } else null,
        ) {
            IconButton(onClick = { searching = !searching; if (!searching) query = "" }) {
                Icon(Icons.Outlined.Search, "Search", tint = Theme.text)
            }
            if (inSpace != null) SpaceMenuButton(inSpace)
        }
        androidx.activity.compose.BackHandler(searching) { searching = false; query = "" }
        DatedFilter(filter, layout = SpaceLayout.Timeline, compact = narrow) { filter = it }
        val doneToggle: (@Composable () -> Unit)? = if (filter.status != StreamFilter.TodoStatus.done && doneCount > 0) {
            {
                Text(
                    if (showDone) "Hide done ($doneCount)" else "Show done ($doneCount)",
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (showDone) Theme.accentSoft else Theme.sunken)
                        .clickable(role = androidx.compose.ui.semantics.Role.Button) { showDone = !showDone }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = if (showDone) Theme.accent else Theme.text,
                    maxLines = 1,
                )
            }
        } else null
        DateNav(rangeLabel, "Two weeks earlier", "Two weeks later", { from = DateKey.adding(-14, start) }, { from = DateKey.adding(14, start) }, extra = if (!narrow) doneToggle else null) { from = null; scrollToTodayTick++ }
        if (narrow && doneToggle != null) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp), horizontalArrangement = Arrangement.End) {
                doneToggle()
            }
        }
        if (rows.isEmpty()) {
            val emptyMsg = if (!includeDone && doneCount > 0) {
                "All $doneCount dated ${if (doneCount == 1) "todo" else "todos"} in these weeks ${if (doneCount == 1) "is" else "are"} done."
            } else {
                "No todos with dates in these weeks. Give a todo a due date, and a start date for one that takes days."
            }
            Text(emptyMsg, Modifier.fillMaxWidth().padding(24.dp), color = Theme.muted, textAlign = TextAlign.Center)
            return@Column
        }
        // Header rows: month band, weekday letter, and day-of-month pill. Their sum sizes the left spacer and divider
        // so both columns stay aligned at any font scale.
        val monthBand = 22.dp
        val weekdayLine = 13.sp
        val dayLine = 15.sp
        val dayPillMinHeight = 18.dp
        val headHeight = with(density) { monthBand + weekdayLine.toDp() + maxOf(dayPillMinHeight, dayLine.toDp()) + 6.dp }.coerceAtLeast(60.dp)
        // Apply imePadding before verticalScroll so search results can scroll above the keyboard.
        Row(Modifier.navigationBarsPadding().imePadding().padding(16.dp).clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).verticalScroll(rememberScrollState())) {
            Column(Modifier.width(names)) {
                Spacer(Modifier.height(headHeight))
                for ((s, _, _) in rows) Row(
                    Modifier.fillMaxWidth().height(rowHeight).clickable { model.openEntry = s.card.id }.padding(horizontal = if (narrow) 8.dp else 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (narrow) 5.dp else 7.dp),
                ) {
                    TimelineStatusIcon(done = s.card.isDone, waiting = s.card.waiting)
                    Text(
                        s.card.displayTitle, Modifier.weight(1f),
                        fontSize = if (narrow) 12.5.sp else 14.sp,
                        lineHeight = if (narrow) 15.sp else 18.sp,
                        maxLines = if (narrow) 2 else 1,
                        overflow = TextOverflow.Ellipsis,
                        color = if (s.card.isDone) Theme.muted else Theme.text,
                        textDecoration = if (s.card.isDone) TextDecoration.LineThrough else null,
                    )
                }
            }
            Box(Modifier.width(1.dp).height(headHeight + rowHeight * rows.size + 8.dp).background(Theme.line))
            // horizontalScroll clips only along x and leaves room above and below for shadows; clip y too so nothing in
            // the day strip can spill past the card's rounded border.
            Column(Modifier.weight(1f).clipToBounds().horizontalScroll(hScroll)) {
                TimelineHeaderRow(
                    dayCells = dayCells,
                    todayKey = model.today,
                    hScroll = hScroll,
                    dayWidth = dayWidth,
                    headHeight = headHeight,
                    monthBand = monthBand,
                    weekdayLine = weekdayLine,
                    dayLine = dayLine,
                    dayPillMinHeight = dayPillMinHeight,
                )
                HorizontalDivider(Modifier.width(dayWidth * days.size), color = Theme.line)
                Box(Modifier.width(dayWidth * days.size).height(rowHeight * rows.size + 8.dp).clipToBounds()) {
                    Row(Modifier.fillMaxHeight()) { for (cell in dayCells) Box(Modifier.width(dayWidth).fillMaxHeight().background(if (cell.isWeekend) Theme.sunken.copy(alpha = 0.6f) else Color.Transparent)) }
                    days.indexOf(model.today).takeIf { it >= 0 }?.let { at -> Box(Modifier.offset(x = dayWidth * at + dayWidth / 2 - 1.dp).width(2.dp).fillMaxHeight().background(Theme.accent.copy(alpha = 0.5f))) }
                    rows.forEachIndexed { r, (s, at, length) -> TimelineBar(s, at, length, days, dayWidth, rowHeight = rowHeight, showLabel = !narrow, modifier = Modifier.offset(y = rowHeight * r)) }
                }
            }
        }
    }
}

// Ignore up to 10% left-edge scroll jitter so a nearly full column keeps its month label.
private const val PARTIAL_COL_TOLERANCE = 0.1f

@Composable
private fun TimelineHeaderRow(
    dayCells: List<TimelineDayCell>,
    todayKey: String,
    hScroll: ScrollState,
    dayWidth: Dp,
    headHeight: Dp,
    monthBand: Dp,
    weekdayLine: TextUnit,
    dayLine: TextUnit,
    dayPillMinHeight: Dp,
) {
    val density = LocalDensity.current
    val dayWidthPx = with(density) { dayWidth.toPx() }.coerceAtLeast(1f)
    val firstVisibleCol by remember(hScroll, dayWidthPx, dayCells.size) {
        derivedStateOf {
            ceil(hScroll.value / dayWidthPx - PARTIAL_COL_TOLERANCE).toInt().coerceIn(0, maxOf(0, dayCells.lastIndex))
        }
    }
    Row {
        dayCells.forEachIndexed { idx, cell ->
            val today = cell.key == todayKey
            // Always label column 0 and the 1st of each month, and also label the leftmost visible column
            // after auto-scrolling to today (unless the next column starts a new month) so the starting month is never missing.
            val shownMonth = cell.monthShort ?: if (idx == firstVisibleCol && dayCells.getOrNull(idx + 1)?.monthShort == null) cell.monthName else null
            Column(
                Modifier.width(dayWidth).height(headHeight).background(if (cell.isWeekend) Theme.sunken.copy(alpha = 0.6f) else Color.Transparent),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(Modifier.height(monthBand).fillMaxWidth().padding(top = 4.dp), contentAlignment = Alignment.CenterStart) {
                    shownMonth?.let { month ->
                        Text(
                            month,
                            Modifier.padding(start = 4.dp),
                            fontSize = 11.sp,
                            lineHeight = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.text,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                Text(cell.weekdayLetter, fontSize = 10.sp, lineHeight = weekdayLine, maxLines = 1, softWrap = false, color = if (today) Theme.accent else Theme.muted)
                Box(
                    Modifier
                        .defaultMinSize(minWidth = 22.dp, minHeight = dayPillMinHeight)
                        .background(if (today) Theme.accent else Color.Transparent, CircleShape)
                        .padding(horizontal = 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        cell.dayOfMonth,
                        fontSize = 12.sp,
                        lineHeight = dayLine,
                        maxLines = 1,
                        softWrap = false,
                        fontWeight = if (today) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (today) Theme.onAccent else Theme.muted,
                    )
                }
            }
        }
    }
}

private data class TimelineDayCell(
    val key: String,
    val dayOfMonth: String,
    val weekdayLetter: String,
    val monthShort: String?,
    val monthName: String,
    val isWeekend: Boolean,
)

@Composable
private fun TimelineStatusIcon(done: Boolean, waiting: Boolean) {
    val accent = Theme.accent
    val muted = Theme.muted
    Spacer(
        Modifier
            .size(12.dp)
            .drawWithCache {
                val r = 3.dp.toPx()
                val corner = CornerRadius(r, r)
                val strokeW = 1.5.dp.toPx()
                val half = strokeW / 2f
                val inset = Offset(half, half)
                val insetSize = Size(size.width - strokeW, size.height - strokeW)
                val openStroke = Stroke(width = strokeW)
                val dashStroke = Stroke(
                    width = strokeW,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 2.dp.toPx())),
                )
                onDrawBehind {
                    when {
                        done -> drawRoundRect(accent, cornerRadius = corner)
                        waiting -> drawRoundRect(muted, topLeft = inset, size = insetSize, cornerRadius = corner, style = dashStroke)
                        else -> drawRoundRect(muted, topLeft = inset, size = insetSize, cornerRadius = corner, style = openStroke)
                    }
                }
            },
    )
}

/** The first day of the week a date is in. */
private fun weekOf(day: String): String {
    val date = LocalDate.parse(day)
    val offset = (date.dayOfWeek.value - weekStart.value + 7) % 7
    return DateKey.adding(-offset, day)
}

@Composable
private fun TimelineBar(span: Span, at: Int, length: Int, days: List<String>, dayWidth: Dp, rowHeight: Dp = 34.dp, showLabel: Boolean, modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val density = LocalDensity.current
    var drag by remember { mutableFloatStateOf(0f) }
    var stretchStart by remember { mutableFloatStateOf(0f) }
    var stretchEnd by remember { mutableFloatStateOf(0f) }
    val w = with(density) { dayWidth.toPx() }
    fun days(x: Float) = (x / w).roundToInt()
    val movable = model.canEdit(span.card)
    val cutStart = span.from < days.first()
    val cutEnd = span.to > days.last()
    val width = maxOf(8.dp, dayWidth * length - 4.dp - with(density) { stretchStart.toDp() } + with(density) { stretchEnd.toDp() })
    val shape = RoundedCornerShape(topStart = if (cutStart) 0.dp else 7.dp, bottomStart = if (cutStart) 0.dp else 7.dp, topEnd = if (cutEnd) 0.dp else 7.dp, bottomEnd = if (cutEnd) 0.dp else 7.dp)
    val barBorder = if (Theme.dark) androidx.compose.material3.MaterialTheme.colorScheme.outline.copy(alpha = 0.7f) else Color.Transparent
    Row(
        modifier.offset(x = dayWidth * at + 2.dp + with(density) { (drag + stretchStart).toDp() }, y = (rowHeight - 22.dp) / 2).width(width).height(22.dp).clip(shape).background(spanFill(span.card))
            .then(if (Theme.dark) Modifier.border(1.dp, barBorder, shape) else Modifier)
            .then(
                if (movable) Modifier.pointerInput(span.card.id) {
                    detectHorizontalDragGestures(
                        onDragEnd = { model.shift(span.card.id, days(drag)); drag = 0f },
                        onDragCancel = { drag = 0f },
                    ) { _, d -> drag += d }
                } else Modifier
            )
            .semantics {
                contentDescription = "${span.card.displayTitle}: ${DateKey.formatDay(span.from)}" + if (span.from == span.to) "" else " to ${DateKey.formatDay(span.to)}"
            }
            .clickable { model.openEntry = span.card.id },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (movable) Box(
            Modifier.width(7.dp).fillMaxHeight().pointerInput(span.card.id) {
                detectHorizontalDragGestures(
                    onDragEnd = { model.stretch(span.card.id, false, days(stretchStart)); stretchStart = 0f },
                ) { _, d -> stretchStart += d }
            }
        )
        Text(if (showLabel && width > dayWidth * 2) span.card.displayTitle else "", Modifier.weight(1f).padding(horizontal = 8.dp), fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = Theme.text)
        if (movable) Box(
            Modifier.width(7.dp).fillMaxHeight().pointerInput(span.card.id) {
                detectHorizontalDragGestures(
                    onDragEnd = { model.stretch(span.card.id, true, days(stretchEnd)); stretchEnd = 0f },
                ) { _, d -> stretchEnd += d }
            }
        )
    }
}
