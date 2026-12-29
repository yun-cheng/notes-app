package dev.notesapp.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.Card
import dev.notesapp.core.CardType
import dev.notesapp.core.EntryReminders
import dev.notesapp.core.MediaEntry
import dev.notesapp.core.ScheduledCardItem
import dev.notesapp.core.j
import dev.notesapp.core.tagsFor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ReminderPickResult(
    val at: Long,
    val scope: String = "me",
    val remind: Boolean = true,
)

/** Context supplied around a pending scheduled message rendered via the real `BubbleView` / `MediaBubbleView`. */
data class ScheduledBubbleActions(
    val item: ScheduledCardItem,
    val locked: Boolean,
    val readOnly: Boolean,
    val spaceName: String?,
    val busy: Boolean,
    val onEdit: () -> Unit,
    val onReschedule: () -> Unit,
    val onSendNow: () -> Unit,
    val onToggleTodo: (() -> Unit)?,
    val onOpenMenu: () -> Unit,
)

val LocalScheduledBubble = compositionLocalOf<ScheduledBubbleActions?> { null }

/** Lightweight 30-second ticker so relative reminder countdowns ("in 18m" -> "in 17m") stay fresh while visible. */
@Composable
fun rememberReminderTick(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000L)
            now = System.currentTimeMillis()
        }
    }
    return now
}

/**
 * Telegram-style modal dialog for setting a reminder or scheduling a message:
 * quick presets, custom YYYY-MM-DD + HH:MM inputs, optional Only me / Everyone scope, Notify toggle, and Clear action.
 */
@Composable
fun ReminderDialog(
    title: String,
    subtitle: String? = null,
    note: String? = null,
    mode: String = "remind", // "remind" | "schedule"
    initialAt: Long? = null,
    initialScope: String = "me",
    initialRemind: Boolean = true,
    canRemindEveryone: Boolean = false,
    submitLabel: String? = null,
    onDismiss: () -> Unit,
    onPick: suspend (ReminderPickResult) -> Unit,
    onClear: (suspend () -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    val isSchedule = mode == "schedule"
    val nowTick = rememberReminderTick()
    val presets = remember(nowTick) { EntryReminders.buildPresets(now = nowTick) }
    val zone = ZoneId.systemDefault()
    val defaultAt = remember(initialAt) {
        val now = System.currentTimeMillis()
        if (initialAt != null && initialAt > now) initialAt else now + 60 * 60_000L
    }
    val defaultZdt = remember(defaultAt) { Instant.ofEpochMilli(defaultAt).atZone(zone) }
    var dateStr by remember(defaultAt) { mutableStateOf(defaultZdt.toLocalDate().format(DateTimeFormatter.ISO_LOCAL_DATE)) }
    var timeStr by remember(defaultAt) { mutableStateOf(defaultZdt.toLocalTime().format(DateTimeFormatter.ofPattern("HH:mm"))) }
    var pickedScope by remember(initialScope, canRemindEveryone) { mutableStateOf(if (canRemindEveryone) initialScope else "me") }
    var remindOnSend by remember(initialRemind) { mutableStateOf(initialRemind) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun submitAt(at: Long) {
        if (busy) return
        if (at <= System.currentTimeMillis()) {
            error = "Pick a time in the future."
            return
        }
        error = null
        busy = true
        scope.launch {
            try {
                onPick(
                    ReminderPickResult(
                        at = at,
                        scope = if (canRemindEveryone) pickedScope else "me",
                        remind = if (isSchedule) remindOnSend else true,
                    ),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Exception) {
                error = err.message ?: "Couldn’t save."
            } finally {
                busy = false
            }
        }
    }

    Dialog(onDismissRequest = { if (!busy) onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .widthIn(max = 400.dp)
                .fillMaxWidth(0.92f)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.surface)
                .border(1.dp, Theme.line, RoundedCornerShape(16.dp))
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(if (isSchedule) Icons.Outlined.Schedule else Icons.Outlined.Notifications, null, Modifier.size(18.dp), tint = Theme.accent)
                Column(Modifier.weight(1f)) {
                    Text(title, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                    if (!subtitle.isNullOrBlank()) {
                        Text(subtitle, fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                IconButton(onClick = { if (!busy) onDismiss() }, Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.Close, "Close", Modifier.size(18.dp), tint = Theme.muted)
                }
            }

            if (!note.isNullOrBlank()) {
                Text(note, fontSize = 12.5.sp, color = Theme.muted)
            }

            if (isSchedule) {
                Row(
                    Modifier.fillMaxWidth().clickable(enabled = !busy) { remindOnSend = !remindOnSend }.padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Notify when sent", fontSize = 14.sp, color = Theme.text)
                    Switch(checked = remindOnSend, onCheckedChange = { if (!busy) remindOnSend = it })
                }
            }

            if (canRemindEveryone && (!isSchedule || remindOnSend)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("me" to "Only me", "everyone" to "Everyone").forEach { (id, label) ->
                        val active = pickedScope == id
                        Box(
                            Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (active) Theme.accentSoft else Theme.sunken)
                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(10.dp))
                                .clickable(enabled = !busy) { pickedScope = id }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(label, fontSize = 13.sp, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal, color = if (active) Theme.accent else Theme.text)
                        }
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (p in presets) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(Theme.sunken)
                            .clickable(enabled = !busy) {
                                val fresh = EntryReminders.buildPresets().firstOrNull { it.id == p.id }?.at ?: p.at
                                submitAt(fresh)
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(p.label, fontSize = 14.sp, color = Theme.text)
                        Text(p.hint, fontSize = 12.5.sp, color = Theme.muted)
                    }
                }
            }

            HorizontalDivider(color = Theme.line)

            Text("Custom date & time", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Theme.muted)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = dateStr,
                    onValueChange = { dateStr = it },
                    label = { Text("Date (YYYY-MM-DD)") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.weight(1.25f),
                )
                OutlinedTextField(
                    value = timeStr,
                    onValueChange = { timeStr = it },
                    label = { Text("Time (HH:MM)") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.weight(0.95f),
                )
            }

            error?.let { Text(it, fontSize = 12.5.sp, color = Theme.alert) }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (onClear != null) {
                    TextButton(
                        enabled = !busy,
                        onClick = {
                            busy = true
                            scope.launch {
                                try {
                                    onClear()
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (err: Exception) {
                                    error = err.message ?: "Couldn’t clear reminder."
                                } finally {
                                    busy = false
                                }
                            }
                        },
                    ) {
                        Text("Clear", color = Theme.alert)
                    }
                }
                Spacer(Modifier.weight(1f))
                TextButton(enabled = !busy, onClick = onDismiss) { Text("Cancel") }
                Button(
                    enabled = !busy,
                    onClick = {
                        val parsed = EntryReminders.parseLocalDateTime(dateStr, timeStr)
                        if (parsed == null) error = "Enter valid YYYY-MM-DD and HH:MM."
                        else submitAt(parsed)
                    },
                ) {
                    Text(submitLabel ?: if (isSchedule) "Schedule" else "Set")
                }
            }
        }
    }
}

/** Subtle bell badge inside `BubbleMeta` when an entry has an upcoming reminder (tap for Snooze / Change time / Clear). */
@Composable
fun BubbleReminderBadge(card: Card) {
    val model = LocalModel.current
    val reminders = model.entryReminders.remindersForCard(card.id)
    val usual = reminders.firstOrNull { it.userId == model.accountId && it.scope == "me" } ?: reminders.firstOrNull() ?: return
    var picked by remember(card.id) { mutableStateOf<String?>(null) }
    val active = reminders.firstOrNull { it.id == picked } ?: usual
    val vault = model.vault(card.vaultId)
    val canEdit = EntryReminders.canEditReminder(active, model.accountId, vault, model.viewOnly)
    val nowTick = rememberReminderTick()
    var menuOpen by remember(card.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Box {
        Row(
            Modifier
                .clip(RoundedCornerShape(50))
                .background(Theme.accentSoft.copy(alpha = 0.72f))
                .clickable { picked = null; menuOpen = true }
                .padding(horizontal = 6.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Notifications, "Reminder", Modifier.size(11.dp), tint = Theme.accent)
            Text(
                EntryReminders.formatReminderBadge(usual.remindAt, now = nowTick) + if (reminders.size > 1) " +${reminders.size - 1}" else "",
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.accent,
            )
        }
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }, containerColor = Theme.raised) {
            if (reminders.size > 1) Row(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (r in reminders) {
                    val on = r.id == active.id
                    Text(
                        if (r.scope == "everyone") "Everyone" else "Only me",
                        Modifier
                            .clip(RoundedCornerShape(50))
                            .background(if (on) Theme.accentSoft else Theme.sunken)
                            .selectable(on, role = Role.Tab) { picked = r.id }
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = if (on) Theme.accent else Theme.muted,
                    )
                }
            }
            DropdownMenuItem(
                text = {
                    Column {
                        Text(EntryReminders.formatReminderTime(active.remindAt, now = nowTick), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        Text(if (active.scope == "everyone") "Everyone in this space" else "Only for you", fontSize = 11.5.sp, color = Theme.muted)
                    }
                },
                onClick = {},
                enabled = false,
            )
            if (canEdit) {
                HorizontalDivider()
                for ((label, minutes) in listOf("Snooze 15 min" to 15, "Snooze 1 hour" to 60)) {
                    DropdownMenuItem(
                        text = { Text(label) },
                        onClick = {
                            menuOpen = false
                            val nextAt = maxOf(System.currentTimeMillis(), active.remindAt) + minutes * 60_000L
                            scope.launch {
                                try {
                                    model.entryReminders.rescheduleReminder(active.id, remindAt = nextAt)
                                    model.say("Snoozed · ${EntryReminders.formatReminderTime(nextAt)}")
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (err: Exception) {
                                    model.say(err.message ?: "Couldn’t snooze reminder.")
                                }
                            }
                        },
                    )
                }
                DropdownMenuItem(
                    text = { Text("Change time…") },
                    onClick = {
                        menuOpen = false
                        model.panel = EntryPanel.Remind(card.id, active.id)
                    },
                )
                DropdownMenuItem(
                    text = { Text("Clear reminder", color = Theme.alert) },
                    onClick = {
                        menuOpen = false
                        scope.launch {
                            try {
                                model.entryReminders.deleteReminder(active.id)
                                model.say("Reminder cleared")
                            } catch (e: CancellationException) {
                                throw e
                            } catch (err: Exception) {
                                model.say(err.message ?: "Couldn’t clear reminder.")
                            }
                        }
                    },
                )
            }
        }
    }
}

private fun toggleScheduledTodoDone(card: Card): Card {
    val nextDone = !card.isDone
    val next = LinkedHashMap(card.payload)
    next["status"] = j(if (nextDone) "done" else "open")
    next["completedAt"] = if (nextDone) j(System.currentTimeMillis()) else JsonNull
    return card.copy(payload = JsonObject(next))
}

private fun toggleScheduledCardType(card: Card): Card {
    val next = LinkedHashMap(card.payload)
    if (card.type == CardType.todo) {
        next["type"] = j("note")
        for (k in listOf("status", "due", "dueTime", "start", "repeat", "completedAt", "waiting")) next.remove(k)
    } else {
        next["type"] = j("todo")
        next["status"] = j("open")
        next["due"] = JsonNull
        next["completedAt"] = JsonNull
    }
    return card.copy(payload = JsonObject(next))
}

/** Full native editor sheet for a scheduled entry reusing rich `DocEditor` (title, rich body & attachments, Note <-> Todo, tags, reschedule pill, Send now, Cancel, Save). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ScheduledEntrySheet(
    item: ScheduledCardItem,
    card: Card,
    busy: Boolean,
    onSaveCard: suspend (Card) -> Unit,
    onReschedule: () -> Unit,
    onSendNow: suspend () -> Boolean,
    onCancel: suspend () -> Boolean,
    onDismiss: () -> Unit,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val nowTick = rememberReminderTick()
    var draft by remember(item.id) { mutableStateOf(card) }
    var dirty by remember(item.id) { mutableStateOf(false) }
    LaunchedEffect(card) {
        if (!dirty) draft = card
    }
    var pickingTags by remember(item.id) { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }

    Dialog(onDismissRequest = { if (!saving) onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .widthIn(max = 520.dp)
                .fillMaxWidth(0.95f)
                .heightIn(max = 680.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.surface)
                .border(1.dp, Theme.line, RoundedCornerShape(16.dp))
                .imePadding()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    Modifier
                        .clip(RoundedCornerShape(50))
                        .background(Theme.accentSoft)
                        .border(1.dp, Theme.accent.copy(alpha = 0.35f), RoundedCornerShape(50))
                        .clickable(enabled = !busy && !saving) { onReschedule() }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Schedule, null, Modifier.size(13.dp), tint = Theme.accent)
                    Text("Sends ${EntryReminders.formatReminderTime(item.sendAt, now = nowTick)}", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                }
                Spacer(Modifier.weight(1f))
                TextButton(
                    enabled = !busy && !saving,
                    onClick = {
                        saving = true
                        scope.launch {
                            try {
                                if (dirty) {
                                    onSaveCard(draft)
                                    dirty = false
                                }
                                if (onSendNow()) onDismiss()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (err: Exception) {
                                model.say(err.message ?: "Couldn’t send scheduled message.")
                            } finally {
                                saving = false
                            }
                        }
                    },
                ) {
                    Text("Send now")
                }
                IconButton(
                    enabled = !busy && !saving,
                    onClick = {
                        saving = true
                        scope.launch {
                            try {
                                if (onCancel()) onDismiss()
                            } catch (e: CancellationException) {
                                throw e
                            } finally {
                                saving = false
                            }
                        }
                    },
                    modifier = Modifier.size(34.dp),
                ) {
                    Icon(Icons.Outlined.Delete, "Cancel scheduled message", Modifier.size(18.dp), tint = Theme.alert)
                }
                IconButton(onClick = { if (!saving) onDismiss() }, Modifier.size(34.dp)) {
                    Icon(Icons.Outlined.Close, "Close", Modifier.size(18.dp), tint = Theme.muted)
                }
            }

            HorizontalDivider(color = Theme.line)

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (draft.type == CardType.todo) {
                    Icon(
                        if (draft.isDone) Icons.Outlined.CheckBox else Icons.Outlined.CheckBoxOutlineBlank,
                        "Done",
                        Modifier.size(22.dp).clickable {
                            draft = toggleScheduledTodoDone(draft)
                            dirty = true
                        },
                        tint = if (draft.isDone) Theme.accent else Theme.muted,
                    )
                }
                BasicTextField(
                    value = draft.title,
                    onValueChange = {
                        draft = draft.withTitle(it.replace("\n", " "))
                        dirty = true
                    },
                    modifier = Modifier.weight(1f),
                    textStyle = TextStyle(color = Theme.text, fontSize = 19.sp, fontWeight = FontWeight.SemiBold),
                    cursorBrush = SolidColor(Theme.accent),
                    decorationBox = { inner ->
                        if (draft.title.isEmpty()) Text("Title", color = Theme.muted, fontSize = 19.sp, fontWeight = FontWeight.SemiBold)
                        inner()
                    },
                )
            }

            Box(Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(min = 120.dp, max = 340.dp).verticalScroll(rememberScrollState())) {
                androidx.compose.runtime.key(item.id) {
                    DocEditor(
                        content = draft.content,
                        editable = !saving,
                        onSave = { nextDoc ->
                            draft = draft.withContent(nextDoc)
                            dirty = true
                        },
                        modifier = Modifier.fillMaxWidth(),
                        placeholder = if (draft.type == CardType.todo) "Details" else "Write a note…",
                        card = draft,
                        saveDelayMs = 0L,
                    )
                }
            }

            val resolvedTags = model.index.resolveTags(draft.tags)
            if (resolvedTags.isNotEmpty()) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (t in resolvedTags) {
                        TagChip(t, Modifier.clickable {
                            draft = draft.withTags(draft.tags - t.id)
                            dirty = true
                        }, large = true)
                    }
                }
            }

            if (pickingTags) {
                val allTags = tagsFor(model.index.tags, draft.vaultId, model.sharedInto)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (t in allTags) {
                        val has = t.id in draft.tags
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(50))
                                .background(if (has) Theme.accentSoft else Theme.sunken)
                                .border(1.dp, if (has) Theme.accent else Theme.line, RoundedCornerShape(50))
                                .clickable {
                                    draft = draft.withTags(if (has) draft.tags - t.id else draft.tags + t.id)
                                    dirty = true
                                }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(t.displayTitle, fontSize = 12.5.sp, color = if (has) Theme.accent else Theme.text)
                        }
                    }
                }
            }

            HorizontalDivider(color = Theme.line)

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                IconButton(
                    onClick = {
                        draft = toggleScheduledCardType(draft)
                        dirty = true
                    },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(
                        if (draft.type == CardType.todo) Icons.Outlined.Description else Icons.Outlined.CheckCircle,
                        if (draft.type == CardType.todo) "Make a note" else "Make a todo",
                        tint = Theme.muted,
                    )
                }
                IconButton(
                    onClick = { pickingTags = !pickingTags },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(Icons.AutoMirrored.Outlined.Label, "Tags", tint = if (pickingTags) Theme.accent else Theme.muted)
                }
                Spacer(Modifier.weight(1f))
                TextButton(enabled = !saving, onClick = onDismiss) { Text(if (dirty) "Discard" else "Close") }
                Button(
                    enabled = !busy && !saving,
                    onClick = {
                        saving = true
                        scope.launch {
                            try {
                                onSaveCard(draft)
                                dirty = false
                                onDismiss()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (err: Exception) {
                                model.say(err.message ?: "Couldn’t save scheduled message.")
                            } finally {
                                saving = false
                            }
                        }
                    },
                ) {
                    Text(if (saving) "Saving…" else "Save")
                }
            }
        }
    }
}

/** Full context menu for a scheduled entry bubble (`Send now`, `Reschedule…`, `Edit`, `Tags`, `Make a todo/note`, `Copy`, `Color`, `Cancel`). */
@Composable
fun ScheduledEntryMenu(
    open: Boolean,
    item: ScheduledCardItem,
    card: Card,
    readOnly: Boolean,
    busy: Boolean,
    onDismiss: () -> Unit,
    onEdit: () -> Unit,
    onReschedule: () -> Unit,
    onSendNow: () -> Unit,
    onCancel: () -> Unit,
    onSaveCard: (Card) -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    if (!open) return
    var tagging by remember(open) { mutableStateOf(false) }
    var localTags by remember(open, card.id, card.tags) { mutableStateOf(card.tags) }

    DropdownMenu(expanded = open, onDismissRequest = { tagging = false; onDismiss() }, containerColor = Theme.raised) {
        if (readOnly) {
            DropdownMenuItem(text = { Text("Copy") }, onClick = { onDismiss(); copyEntries(context, model, listOf(card)) })
            return@DropdownMenu
        }
        if (tagging) {
            DropdownMenuItem(text = { Text("← Tags", fontWeight = FontWeight.SemiBold, color = Theme.muted) }, onClick = { tagging = false })
            HorizontalDivider()
            val tags = tagsFor(model.index.tags, card.vaultId, model.sharedInto)
            if (tags.isEmpty()) {
                DropdownMenuItem(text = { Text("No tags yet", color = Theme.muted) }, onClick = {}, enabled = false)
            } else {
                for (t in tags) {
                    val has = t.id in localTags
                    MenuCheck(t.displayTitle, has) {
                        if (busy) return@MenuCheck
                        val next = if (has) localTags - t.id else localTags + t.id
                        localTags = next
                        onSaveCard(card.withTags(next))
                    }
                }
            }
            return@DropdownMenu
        }

        DropdownMenuItem(text = { Text("Send now") }, enabled = !busy, onClick = { onDismiss(); onSendNow() })
        DropdownMenuItem(
            text = { Text("Reschedule… (${EntryReminders.formatReminderTime(item.sendAt)})") },
            enabled = !busy,
            onClick = { onDismiss(); onReschedule() },
        )
        DropdownMenuItem(text = { Text("Edit") }, enabled = !busy, onClick = { onDismiss(); onEdit() })
        HorizontalDivider()
        DropdownMenuItem(text = { Text("Tags…") }, enabled = !busy, onClick = { tagging = true })
        DropdownMenuItem(
            text = { Text(if (card.type == CardType.todo) "Make a note" else "Make a todo") },
            enabled = !busy,
            onClick = {
                onDismiss()
                onSaveCard(toggleScheduledCardType(card))
            },
        )
        DropdownMenuItem(text = { Text("Copy") }, onClick = { onDismiss(); copyEntries(context, model, listOf(card)) })
        Text("Color", Modifier.padding(horizontal = 16.dp, vertical = 4.dp), fontSize = 12.sp, color = Theme.muted)
        Swatches(card.color) { c ->
            if (busy) return@Swatches
            onDismiss()
            onSaveCard(card.withColor(c))
        }
        Spacer(Modifier.height(6.dp))
        HorizontalDivider()
        DropdownMenuItem(text = { Text("Cancel scheduled message", color = Theme.alert) }, enabled = !busy, onClick = { onDismiss(); onCancel() })
    }
}

/** One scheduled entry rendered using the REAL `BubbleView` / `MediaBubbleView` + `ScheduledEntryMenu` + `ScheduledEntrySheet`. */
@Composable
fun ScheduledBubbleItem(
    item: ScheduledCardItem,
    maxWidth: Dp,
    mine: Boolean,
    showSpace: Boolean,
) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val nowTick = rememberReminderTick()
    val vault = model.vault(item.vaultId)
    val locked = item.vaultId in model.lockedVaults
    val readOnly = model.viewOnly || vault == null || vault.isWithheld || !vault.canPost
    val canRemindEveryone = EntryReminders.canRemindEveryone(vault)
    val spaceName = if (showSpace && vault != null) vault.resolveLockedDisplay(locked).name else null
    val card = remember(item.id, item.payload, item.sendAt, locked) {
        EntryReminders.decodeScheduledCard(model.repo.keyring, item, locked)
    }
    val preview = when {
        locked -> "Private scheduled message"
        card != null -> card.displayTitle.ifBlank { "Scheduled entry" }
        else -> EntryReminders.scheduledPayloadPreview(item.payload)
    }
    var busy by remember(item.id) { mutableStateOf(false) }
    var menuOpen by remember(item.id) { mutableStateOf(false) }
    var editing by remember(item.id) { mutableStateOf(false) }
    var rescheduling by remember(item.id) { mutableStateOf(false) }

    LaunchedEffect(locked) {
        if (locked) {
            menuOpen = false
            editing = false
            rescheduling = false
        }
    }

    suspend fun saveCard(next: Card) {
        busy = true
        try {
            model.entryReminders.editScheduled(
                id = item.id,
                vaultId = item.vaultId,
                payload = next.payload,
                currentSendAt = item.sendAt,
            )
            model.say("Scheduled message updated")
        } catch (e: CancellationException) {
            throw e
        } catch (err: Exception) {
            model.say(err.message ?: "Couldn’t update scheduled message.")
            throw err
        } finally {
            busy = false
        }
    }

    suspend fun sendNow(): Boolean {
        if (busy) return false
        busy = true
        return try {
            model.entryReminders.sendScheduledNow(item.id)
            model.say("Sent")
            true
        } catch (e: CancellationException) {
            throw e
        } catch (err: Exception) {
            model.say(err.message ?: "Couldn’t send scheduled message.")
            false
        } finally {
            busy = false
        }
    }

    suspend fun cancelScheduled(): Boolean {
        if (busy) return false
        busy = true
        return try {
            model.entryReminders.deleteScheduled(item.id)
            model.say("Scheduled message cancelled")
            true
        } catch (e: CancellationException) {
            throw e
        } catch (err: Exception) {
            model.say(err.message ?: "Couldn’t cancel scheduled message.")
            false
        } finally {
            busy = false
        }
    }

    val actions = ScheduledBubbleActions(
        item = item,
        locked = locked,
        readOnly = readOnly,
        spaceName = spaceName,
        busy = busy,
        onEdit = { if (!locked && !readOnly && card != null) editing = true },
        onReschedule = { if (!locked && !readOnly) rescheduling = true },
        onSendNow = { scope.launch { sendNow() } },
        onToggleTodo = if (card != null && card.type == CardType.todo && !locked && !readOnly) {
            {
                val next = toggleScheduledTodoDone(card)
                scope.launch {
                    try {
                        saveCard(next)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                    }
                }
            }
        } else null,
        onOpenMenu = { if (!locked && card != null) menuOpen = true },
    )

    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = if (mine) Arrangement.End else Arrangement.Start,
    ) {
        Box {
            if (card != null && !locked) {
                CompositionLocalProvider(LocalScheduledBubble provides actions) {
                    if (MediaEntry.isPureMedia(card)) {
                        MediaBubbleView(card = card, maxWidth = maxWidth, mine = mine)
                    } else {
                        BubbleView(card = card, maxWidth = maxWidth, mine = mine)
                    }
                }
                ScheduledEntryMenu(
                    open = menuOpen,
                    item = item,
                    card = card,
                    readOnly = readOnly,
                    busy = busy,
                    onDismiss = { menuOpen = false },
                    onEdit = { editing = true },
                    onReschedule = { rescheduling = true },
                    onSendNow = { scope.launch { sendNow() } },
                    onCancel = { scope.launch { cancelScheduled() } },
                    onSaveCard = { next ->
                        scope.launch {
                            try {
                                saveCard(next)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                            }
                        }
                    },
                )
            } else {
                Column(
                    Modifier
                        .widthIn(max = maxWidth)
                        .clip(RoundedCornerShape(16.dp))
                        .background(Theme.surface)
                        .border(1.dp, Theme.accent.copy(alpha = 0.42f), RoundedCornerShape(16.dp))
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(preview, fontSize = 15.sp, color = Theme.text)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (!spaceName.isNullOrBlank()) {
                            Text(spaceName, fontSize = 11.sp, color = Theme.muted)
                        }
                        Icon(Icons.Outlined.Schedule, null, Modifier.size(11.dp), tint = Theme.accent)
                        Text("Sends ${EntryReminders.formatReminderTime(item.sendAt, now = nowTick)}", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent)
                    }
                }
            }
        }
    }

    if (editing && card != null && !locked && !readOnly) {
        ScheduledEntrySheet(
            item = item,
            card = card,
            busy = busy,
            onSaveCard = ::saveCard,
            onReschedule = { rescheduling = true },
            onSendNow = ::sendNow,
            onCancel = ::cancelScheduled,
            onDismiss = { editing = false },
        )
    }
    if (rescheduling && !locked && !readOnly) {
        ReminderDialog(
            title = "Reschedule message",
            subtitle = preview,
            mode = "schedule",
            initialAt = item.sendAt,
            initialScope = item.remindScope,
            initialRemind = item.remind,
            canRemindEveryone = canRemindEveryone,
            submitLabel = "Update",
            onDismiss = { rescheduling = false },
            onPick = { pick ->
                model.entryReminders.editScheduled(
                    id = item.id,
                    vaultId = item.vaultId,
                    sendAt = pick.at,
                    remind = pick.remind,
                    remindScope = pick.scope,
                )
                model.say("Rescheduled · ${EntryReminders.formatReminderTime(pick.at)}")
                rescheduling = false
            },
        )
    }
}

/** Cross-space global Reminders & Scheduled Messages page accessible from the sidebar More tab. */
@Composable
fun RemindersPage(openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    val scope = rememberCoroutineScope()
    val nowTick = rememberReminderTick()
    LaunchedEffect(Unit) { model.entryReminders.refresh() }

    val visibleScheduled = model.entryReminders.scheduled.filter { s ->
        val v = model.vault(s.vaultId)
        !(v != null && v.hidden && v.id in model.lockedVaults)
    }
    val visibleReminders = model.entryReminders.reminders.filter { r ->
        val v = model.vault(r.vaultId)
        if (v != null && v.hidden && v.id in model.lockedVaults) return@filter false
        val c = model.card(r.cardId)
        if (c?.feed != null) {
            val homeSettings = model.vault(c.vaultId)?.chat?.feed
            if (
                dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, homeSettings) ||
                (v?.chat?.feed !== homeSettings && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, v?.chat?.feed))
            ) return@filter false
        }
        true
    }

    var editingSchedId by remember { mutableStateOf<String?>(null) }
    var reschedSchedId by remember { mutableStateOf<String?>(null) }
    var reschedRemId by remember { mutableStateOf<String?>(null) }

    val liveEditingSched = editingSchedId?.let { id -> model.entryReminders.scheduled.firstOrNull { it.id == id } }
    val liveReschedSched = reschedSchedId?.let { id -> model.entryReminders.scheduled.firstOrNull { it.id == id } }
    val liveReschedRem = reschedRemId?.let { id -> model.entryReminders.reminders.firstOrNull { it.id == id } }

    LaunchedEffect(editingSchedId, liveEditingSched, model.lockedVaults) {
        if (editingSchedId != null && (liveEditingSched == null || liveEditingSched.vaultId in model.lockedVaults)) {
            editingSchedId = null
        }
    }
    LaunchedEffect(reschedSchedId, liveReschedSched, model.lockedVaults) {
        if (reschedSchedId != null && (liveReschedSched == null || liveReschedSched.vaultId in model.lockedVaults)) {
            reschedSchedId = null
        }
    }
    LaunchedEffect(reschedRemId, liveReschedRem, model.lockedVaults) {
        if (reschedRemId != null && (liveReschedRem == null || liveReschedRem.vaultId in model.lockedVaults)) {
            reschedRemId = null
        }
    }

    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar("Reminders", openDrawer, status = false, filters = false) {
            SyncBadge()
            ViewOnlyIndicator()
        }
        if (visibleScheduled.isEmpty() && visibleReminders.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                Text(
                    "No upcoming reminders or scheduled messages. Open any entry to set a reminder, or long-press Send to schedule a message.",
                    color = Theme.muted,
                    fontSize = 14.sp,
                )
            }
        } else {
            LazyColumn(
                Modifier.fillMaxSize().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (visibleScheduled.isNotEmpty()) {
                    item(key = "hdr-sched") {
                        Text(
                            "SCHEDULED MESSAGES (${visibleScheduled.size})",
                            Modifier.padding(top = 12.dp, bottom = 2.dp),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.muted,
                        )
                    }
                    items(visibleScheduled, key = { "s:${it.id}" }) { s ->
                        val v = model.vault(s.vaultId)
                        val locked = s.vaultId in model.lockedVaults
                        val readOnly = model.viewOnly || v == null || v.isWithheld || !v.canPost
                        val card = remember(s.id, s.payload, s.sendAt, locked) {
                            EntryReminders.decodeScheduledCard(model.repo.keyring, s, locked)
                        }
                        val preview = when {
                            locked -> "Private scheduled message"
                            card != null -> card.displayTitle.ifBlank { "Scheduled entry" }
                            else -> EntryReminders.scheduledPayloadPreview(s.payload)
                        }
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(Theme.surface)
                                .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                                .clickable(enabled = !locked && !readOnly && card != null) { editingSchedId = s.id }
                                .padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Text(preview, fontSize = 15.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Icon(Icons.Outlined.Schedule, null, Modifier.size(12.dp), tint = Theme.accent)
                                    Text("Sends ${EntryReminders.formatReminderTime(s.sendAt, now = nowTick)}", fontSize = 12.sp, color = Theme.accent)
                                    v?.let { Text("· ${it.resolveLockedDisplay(locked).name}", fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                                }
                            }
                            if (!locked && !readOnly) {
                                TextButton(onClick = {
                                    scope.launch {
                                        try {
                                            model.entryReminders.sendScheduledNow(s.id)
                                            model.say("Sent")
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (err: Exception) {
                                            model.say(err.message ?: "Couldn’t send.")
                                        }
                                    }
                                }) { Text("Send") }
                                IconButton(onClick = { reschedSchedId = s.id }, Modifier.size(34.dp)) {
                                    Icon(Icons.Outlined.CalendarMonth, "Reschedule", Modifier.size(18.dp), tint = Theme.muted)
                                }
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            model.entryReminders.deleteScheduled(s.id)
                                            model.say("Scheduled message cancelled")
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (err: Exception) {
                                            model.say(err.message ?: "Couldn’t cancel.")
                                        }
                                    }
                                }, Modifier.size(34.dp)) {
                                    Icon(Icons.Outlined.Delete, "Cancel", Modifier.size(18.dp), tint = Theme.alert)
                                }
                            }
                        }
                    }
                }

                if (visibleReminders.isNotEmpty()) {
                    item(key = "hdr-rem") {
                        Text(
                            "REMINDERS (${visibleReminders.size})",
                            Modifier.padding(top = 12.dp, bottom = 2.dp),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Theme.muted,
                        )
                    }
                    items(visibleReminders, key = { "r:${it.id}" }) { r ->
                        val v = model.vault(r.vaultId)
                        val locked = r.vaultId in model.lockedVaults
                        val canEdit = EntryReminders.canEditReminder(r, model.accountId, v, model.viewOnly)
                        val title = when {
                            locked -> "Private reminder"
                            else -> model.card(r.cardId)?.displayTitle?.ifBlank { r.title } ?: r.title.ifBlank { "Entry reminder" }
                        }
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(Theme.surface)
                                .border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                                .clickable(enabled = !locked) { model.openEntry = r.cardId }
                                .padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Text(title, fontSize = 15.sp, fontWeight = FontWeight.Medium, color = Theme.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Icon(Icons.Outlined.Notifications, null, Modifier.size(12.dp), tint = Theme.accent)
                                    Text(EntryReminders.formatReminderTime(r.remindAt, now = nowTick), fontSize = 12.sp, color = Theme.accent)
                                    if (r.scope == "everyone") Text("· Everyone", fontSize = 12.sp, color = Theme.muted)
                                    v?.let { Text("· ${it.resolveLockedDisplay(locked).name}", fontSize = 12.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                                }
                            }
                            if (!locked && canEdit) {
                                IconButton(onClick = { reschedRemId = r.id }, Modifier.size(34.dp)) {
                                    Icon(Icons.Outlined.CalendarMonth, "Change time", Modifier.size(18.dp), tint = Theme.muted)
                                }
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            model.entryReminders.deleteReminder(r.id)
                                            model.say("Reminder cleared")
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (err: Exception) {
                                            model.say(err.message ?: "Couldn’t clear.")
                                        }
                                    }
                                }, Modifier.size(34.dp)) {
                                    Icon(Icons.Outlined.Delete, "Clear reminder", Modifier.size(18.dp), tint = Theme.alert)
                                }
                            }
                        }
                    }
                }
                item(key = "pad") { Spacer(Modifier.height(24.dp)) }
            }
        }
    }

    liveEditingSched?.let { s ->
        val locked = s.vaultId in model.lockedVaults
        val v = model.vault(s.vaultId)
        val readOnly = model.viewOnly || v == null || v.isWithheld || !v.canPost
        val c = remember(s.id, s.payload, s.sendAt, locked) {
            EntryReminders.decodeScheduledCard(model.repo.keyring, s, locked)
        }
        if (!locked && !readOnly && c != null) {
            ScheduledEntrySheet(
                item = s,
                card = c,
                busy = false,
                onSaveCard = { next ->
                    model.entryReminders.editScheduled(id = s.id, vaultId = s.vaultId, payload = next.payload, currentSendAt = s.sendAt)
                    model.say("Scheduled message updated")
                },
                onReschedule = { reschedSchedId = s.id },
                onSendNow = {
                    try {
                        model.entryReminders.sendScheduledNow(s.id)
                        model.say("Sent")
                        true
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Exception) {
                        model.say(err.message ?: "Couldn’t send.")
                        false
                    }
                },
                onCancel = {
                    try {
                        model.entryReminders.deleteScheduled(s.id)
                        model.say("Scheduled message cancelled")
                        true
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Exception) {
                        model.say(err.message ?: "Couldn’t cancel.")
                        false
                    }
                },
                onDismiss = { editingSchedId = null },
            )
        }
    }
    liveReschedSched?.let { s ->
        val locked = s.vaultId in model.lockedVaults
        if (!locked) {
            val v = model.vault(s.vaultId)
            val decoded = remember(s.id, s.payload, s.sendAt) {
                EntryReminders.decodeScheduledCard(model.repo.keyring, s, locked = false)
            }
            val sub = decoded?.displayTitle?.ifBlank { null } ?: EntryReminders.scheduledPayloadPreview(s.payload)
            ReminderDialog(
                title = "Reschedule message",
                subtitle = sub,
                mode = "schedule",
                initialAt = s.sendAt,
                initialScope = s.remindScope,
                initialRemind = s.remind,
                canRemindEveryone = EntryReminders.canRemindEveryone(v),
                submitLabel = "Update",
                onDismiss = { reschedSchedId = null },
                onPick = { pick ->
                    model.entryReminders.editScheduled(id = s.id, vaultId = s.vaultId, sendAt = pick.at, remind = pick.remind, remindScope = pick.scope)
                    model.say("Rescheduled · ${EntryReminders.formatReminderTime(pick.at)}")
                    reschedSchedId = null
                },
            )
        }
    }
    liveReschedRem?.let { r ->
        val locked = r.vaultId in model.lockedVaults
        if (!locked) {
            val v = model.vault(r.vaultId)
            val sub = model.card(r.cardId)?.displayTitle?.ifBlank { null } ?: r.title.ifBlank { null }
            ReminderDialog(
                title = "Edit reminder",
                subtitle = sub,
                mode = "remind",
                initialAt = r.remindAt,
                initialScope = r.scope,
                canRemindEveryone = EntryReminders.canRemindEveryone(v),
                onDismiss = { reschedRemId = null },
                onPick = { pick ->
                    model.entryReminders.rescheduleReminder(r.id, remindAt = pick.at, scope = pick.scope)
                    Reminders.saySet("Reminder updated · ${EntryReminders.formatReminderTime(pick.at)}", model)
                    reschedRemId = null
                },
                onClear = {
                    model.entryReminders.deleteReminder(r.id)
                    model.say("Reminder cleared")
                    reschedRemId = null
                },
            )
        }
    }
}
