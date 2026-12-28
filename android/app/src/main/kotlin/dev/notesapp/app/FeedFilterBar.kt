package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bookmark
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Female
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Male
import androidx.compose.material.icons.outlined.PeopleOutline
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.FeedFilterRules
import dev.notesapp.core.FeedGenderFilter
import dev.notesapp.core.FeedLabelTrend
import dev.notesapp.core.FeedNewsroomMode
import dev.notesapp.core.FeedReadFilter
import dev.notesapp.core.FeedSourceChoice
import dev.notesapp.core.FeedTimeRange

/**
 * The feed's chips, in the web's order: one row that scrolls sideways, with the sort fixed at the right. A chip shows
 * its name until something other than its default is picked.
 */
@Composable
fun FeedSpaceFilterBar(
    feedMode: FeedNewsroomMode,
    onModeChange: (FeedNewsroomMode) -> Unit,
    canOpenBriefing: Boolean = false,
    /** Over all feeds [sources] are sites, not boards. */
    allFeeds: Boolean = false,
    sources: List<FeedSourceChoice>,
    selectedSourceKey: String?,
    onSelectSource: (String?) -> Unit,
    readFilter: FeedReadFilter,
    onReadFilterChange: (FeedReadFilter) -> Unit,
    timeRange: FeedTimeRange = FeedTimeRange.ALL,
    /** Null over all feeds. */
    onTimeRangeChange: ((FeedTimeRange) -> Unit)? = null,
    topics: List<FeedLabelTrend> = emptyList(),
    selectedTopic: String? = null,
    onSelectTopic: (String?) -> Unit,
    /** What was picked on a post, as its chip says it. */
    category: String? = null,
    onClearCategory: () -> Unit = {},
    tag: String? = null,
    onClearTag: () -> Unit = {},
    showGenderFilter: Boolean,
    genderFilter: FeedGenderFilter,
    onGenderChange: (FeedGenderFilter) -> Unit,
    showPinnedChip: Boolean = false,
    pinnedOnly: Boolean = false,
    onTogglePinned: () -> Unit = {},
    showSavedChip: Boolean,
    savedOnly: Boolean,
    onToggleSaved: () -> Unit,
    readSort: FeedReadSort = FeedReadSort.TIME,
    onReadSortChange: (FeedReadSort) -> Unit = {},
    latestSort: FeedLatestSort = FeedLatestSort.NEWEST,
    /** Null where Latest has only one order. */
    onLatestSortChange: ((FeedLatestSort) -> Unit)? = null,
    showSensitiveChip: Boolean,
    showSensitive: Boolean,
    onToggleSensitive: () -> Unit,
    onClearAll: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val narrowed = selectedSourceKey != null || readFilter != FeedReadFilter.UNREAD || timeRange != FeedTimeRange.ALL ||
        selectedTopic != null || category != null || tag != null || genderFilter != FeedGenderFilter.ALL ||
        pinnedOnly || savedOnly || showSensitive

    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 14.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            MenuChip(feedMode.label, "Feed view: ${feedMode.label}", set = feedMode != FeedNewsroomMode.FOR_YOU) {
                FeedNewsroomMode.entries.filter { it != FeedNewsroomMode.BRIEFING || canOpenBriefing }
                    .map { FeedChoice(it.label, picked = it == feedMode) { onModeChange(it) } }
            }

            if (sources.size > 1 || selectedSourceKey != null) {
                val name = if (allFeeds) "Platform" else "Source"
                val picked = sources.firstOrNull { it.key == selectedSourceKey }
                    ?: selectedSourceKey?.let { FeedSourceChoice(it, FeedFilterRules.sourceLabel(it)) }
                MenuChip(picked?.label ?: name, "Filter by ${name.lowercase()}: ${picked?.label ?: "All"}", set = picked != null) {
                    listOf(FeedChoice(if (allFeeds) "All platforms" else "All sources", picked = picked == null) { onSelectSource(null) }) +
                        (sources + listOfNotNull(picked)).distinctBy { it.key }.map {
                            FeedChoice(it.label, it.count?.toString(), it.key == selectedSourceKey) { onSelectSource(it.key) }
                        }
                }
            }

            if (showGenderFilter) {
                val icon = when (genderFilter) {
                    FeedGenderFilter.MALE -> Icons.Outlined.Male
                    FeedGenderFilter.FEMALE -> Icons.Outlined.Female
                    else -> Icons.Outlined.PeopleOutline
                }
                val tint = when (genderFilter) {
                    FeedGenderFilter.MALE -> Color(0xFF1D6FD6)
                    FeedGenderFilter.FEMALE -> Color(0xFFD63B73)
                    else -> null
                }
                MenuChip(
                    if (genderFilter == FeedGenderFilter.OTHER) "Other" else null,
                    "Filter by author gender: ${genderFilter.label}", set = genderFilter != FeedGenderFilter.ALL, icon = icon, iconTint = tint,
                ) { FeedGenderFilter.entries.map { FeedChoice(it.label, picked = it == genderFilter) { onGenderChange(it) } } }
            }

            MenuChip(readFilter.label, "Filter by read status: ${readFilter.label}", set = readFilter != FeedReadFilter.UNREAD) {
                FeedReadFilter.entries.map { FeedChoice(it.label, picked = it == readFilter) { onReadFilterChange(it) } }
            }

            if (onTimeRangeChange != null) {
                MenuChip(timeRange.shortLabel, "Filter by time: ${timeRange.label}", set = timeRange != FeedTimeRange.ALL) {
                    FeedTimeRange.entries.map { FeedChoice(it.label, picked = it == timeRange) { onTimeRangeChange(it) } }
                }
            }

            if (topics.isNotEmpty() || selectedTopic != null) {
                val label = selectedTopic?.let { "#$it" }
                MenuChip(label ?: "Topic", "Filter by topic: ${label ?: "All topics"}", set = label != null) {
                    val known = topics.map { FeedChoice("#${it.label}", it.badge, it.label.equals(selectedTopic, ignoreCase = true)) { onSelectTopic(it.label) } }
                    listOf(FeedChoice("All topics", picked = label == null) { onSelectTopic(null) }) + known +
                        listOfNotNull(label?.takeIf { known.none(FeedChoice::picked) }?.let { FeedChoice(it, picked = true) {} })
                }
            }

            category?.let { PickedChip(it, "Clear category filter: $it", onClearCategory) }
            tag?.let { PickedChip("#$it", "Clear tag filter: #$it", onClearTag) }
            if (showPinnedChip) ToggleChip("Pinned", "Filter pinned posts", pinnedOnly, onTogglePinned)
            if (showSavedChip) {
                ToggleChip("Saved", "Filter saved posts", savedOnly, onToggleSaved, if (savedOnly) Icons.Filled.Bookmark else Icons.Outlined.BookmarkBorder)
            }
            if (showSensitiveChip) ToggleChip("Sensitive", "Toggle sensitive posts", showSensitive, onToggleSensitive, on = Theme.alert)

            if (narrowed) {
                Text(
                    "Clear all",
                    Modifier
                        .clip(CHIP)
                        .clickable(onClick = onClearAll)
                        .padding(horizontal = 6.dp, vertical = 5.dp),
                    fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.accent, maxLines = 1,
                )
            }
        }

        val beside = Modifier.padding(start = 8.dp, end = 14.dp)
        if (savedOnly || readFilter == FeedReadFilter.READ) {
            fun label(sort: FeedReadSort) = if (sort == FeedReadSort.RANK) "Rank" else if (savedOnly) "Saved time" else "Read time"
            val what = if (savedOnly) "Sort saved posts" else "Sort read posts"
            MenuChip(label(readSort), "$what: ${label(readSort)}", beside, icon = Icons.Outlined.SwapVert, arrow = false) {
                FeedReadSort.entries.map { FeedChoice(label(it), picked = it == readSort) { onReadSortChange(it) } }
            }
        } else if (onLatestSortChange != null) {
            MenuChip(latestSort.label, "Sort posts: ${latestSort.label}", beside, icon = Icons.Outlined.SwapVert, arrow = false) {
                FeedLatestSort.entries.map { FeedChoice(it.label, picked = it == latestSort) { onLatestSortChange(it) } }
            }
        }
    }
}

private class FeedChoice(val label: String, val hint: String? = null, val picked: Boolean, val onPick: () -> Unit)

private val CHIP = RoundedCornerShape(999.dp)

/** A line of words with its padding, for a chip that's only an icon. */
private val CHIP_HEIGHT = 34.dp

@Composable
private fun Modifier.chip(set: Boolean, on: Color = Theme.accent): Modifier = this
    .clip(CHIP)
    .background(if (!set) Theme.sunken else if (on == Theme.accent) Theme.accentSoft else on.copy(alpha = 0.14f))
    .border(1.dp, if (set) on else Theme.line, CHIP)

@Composable
private fun ChipText(text: String, set: Boolean, on: Color = Theme.accent) = Text(
    text,
    Modifier.widthIn(max = 200.dp),
    fontSize = 12.sp,
    fontWeight = if (set) FontWeight.SemiBold else FontWeight.Medium,
    color = if (set) on else Theme.text,
    maxLines = 1,
    overflow = TextOverflow.Ellipsis,
)

/** A chip that opens its [choices], which are only made then. Without a [label] it's only its icon. */
@Composable
private fun MenuChip(
    label: String?,
    description: String,
    modifier: Modifier = Modifier,
    set: Boolean = false,
    icon: ImageVector? = null,
    iconTint: Color? = null,
    arrow: Boolean = true,
    choices: () -> List<FeedChoice>,
) {
    var open by remember { mutableStateOf(false) }
    val tint = if (set) Theme.accent else Theme.muted
    Box(modifier) {
        Row(
            Modifier
                .semantics { contentDescription = description }
                .chip(set)
                .clickable { open = true }
                .heightIn(min = CHIP_HEIGHT)
                .padding(horizontal = 9.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) Icon(icon, null, Modifier.size(if (label == null) 15.dp else 13.dp), tint = iconTint ?: tint)
            if (label != null) ChipText(label, set)
            if (arrow) Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(13.dp), tint = tint)
        }
        DropdownMenu(open, onDismissRequest = { open = false }, containerColor = Theme.raised) {
            for (choice in choices()) {
                DropdownMenuItem(
                    text = {
                        Text(
                            choice.label,
                            fontWeight = if (choice.picked) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (choice.picked) Theme.accent else Theme.text,
                        )
                    },
                    trailingIcon = when {
                        choice.picked -> ({ Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), tint = Theme.accent) })
                        choice.hint != null -> ({ Text(choice.hint, fontSize = 12.sp, color = Theme.muted) })
                        else -> null
                    },
                    onClick = { open = false; choice.onPick() },
                )
            }
        }
    }
}

@Composable
private fun PickedChip(label: String, description: String, onClear: () -> Unit) {
    Row(
        Modifier
            .semantics { contentDescription = description }
            .chip(set = true)
            .clickable(onClick = onClear)
            .padding(horizontal = 9.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ChipText(label, set = true)
        Icon(Icons.Outlined.Close, null, Modifier.size(12.dp), tint = Theme.accent)
    }
}

@Composable
private fun ToggleChip(label: String, description: String, set: Boolean, onToggle: () -> Unit, icon: ImageVector? = null, on: Color = Theme.accent) {
    Row(
        Modifier
            .semantics { contentDescription = description }
            .chip(set, on)
            .toggleable(set, role = Role.Switch, onValueChange = { onToggle() })
            .padding(horizontal = 9.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, null, Modifier.size(13.dp), tint = if (set) on else Theme.muted)
        ChipText(label, set, on)
    }
}
