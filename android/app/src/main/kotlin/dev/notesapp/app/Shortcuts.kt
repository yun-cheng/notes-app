package dev.notesapp.app

import android.view.KeyEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.automirrored.outlined.Redo
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.automirrored.outlined.ViewSidebar
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Feedback
import androidx.compose.material.icons.outlined.FileCopy
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.ReportProblem
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.RssFeed
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.Today
import androidx.compose.material.icons.outlined.ViewTimeline
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.CardType
import dev.notesapp.core.EntryParser
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.ReportKind
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SaveResult
import dev.notesapp.core.StreamFilter
import kotlinx.coroutines.launch

/** Global hardware keyboard shortcut action recognized on Android tablets / external keyboards. */
internal enum class GlobalShortcut {
    TogglePalette,
    ToggleSidebar,
    Undo,
    Redo,
    ShowShortcuts,
    ReportBug,
    Escape,
}

/**
 * Classifies an Android hardware `KeyEvent` into a global shortcut. `outsideTextInput` is true only when no text field
 * consumed the key (the root `onKeyEvent`): then Undo/Redo and the bare `?`, `!` and `/` keys apply as well; inside a
 * text field only the modifier shortcuts and Esc do, so typing and the field's own undo are left alone.
 */
internal fun classifyGlobalShortcut(
    keyCode: Int,
    ctrlOrMeta: Boolean,
    shift: Boolean,
    unicodeChar: Int,
    outsideTextInput: Boolean,
): GlobalShortcut? {
    if (keyCode == KeyEvent.KEYCODE_ESCAPE) return GlobalShortcut.Escape
    if (ctrlOrMeta) {
        return when (keyCode) {
            KeyEvent.KEYCODE_K -> GlobalShortcut.TogglePalette
            KeyEvent.KEYCODE_BACKSLASH -> GlobalShortcut.ToggleSidebar
            KeyEvent.KEYCODE_Z -> if (outsideTextInput) {
                if (shift) GlobalShortcut.Redo else GlobalShortcut.Undo
            } else null
            KeyEvent.KEYCODE_Y -> if (outsideTextInput && !shift) GlobalShortcut.Redo else null
            else -> null
        }
    }
    if (!outsideTextInput) return null
    return when (unicodeChar.toChar()) {
        '?' -> GlobalShortcut.ShowShortcuts
        '!' -> GlobalShortcut.ReportBug
        '/' -> GlobalShortcut.TogglePalette
        else -> null
    }
}

/**
 * Executes a classified global hardware shortcut against `model`.
 * When `closeEntryOnEscape` is false (e.g., Activity-level pre-dispatch), `Escape` only closes top-level shortcut
 * overlays so nested dialogs inside an open entry keep their own Escape handling.
 */
internal fun handleGlobalShortcut(model: AppModel, shortcut: GlobalShortcut?, closeEntryOnEscape: Boolean): Boolean =
    when (shortcut) {
        GlobalShortcut.TogglePalette -> {
            model.shortcutsOpen = false
            model.commandPaletteOpen = !model.commandPaletteOpen
            true
        }
        GlobalShortcut.ToggleSidebar -> {
            Settings.sidebarHiddenAs(!Settings.sidebarHidden)
            true
        }
        GlobalShortcut.Undo -> { model.undo(); true }
        GlobalShortcut.Redo -> { model.redo(); true }
        GlobalShortcut.ShowShortcuts -> {
            model.commandPaletteOpen = false
            model.shortcutsOpen = !model.shortcutsOpen
            true
        }
        GlobalShortcut.ReportBug -> {
            Feedback.here(model, ReportKind.bug)
            true
        }
        GlobalShortcut.Escape -> when {
            model.shortcutsOpen -> { model.shortcutsOpen = false; true }
            model.commandPaletteOpen -> { model.commandPaletteOpen = false; true }
            closeEntryOnEscape && model.openEntry != null -> { model.openEntry = null; true }
            else -> false
        }
        null -> false
    }

/** One entry in the `Ctrl+K` Command Palette. */
internal data class PaletteCommand(
    val id: String,
    val group: String,
    val label: String,
    val hint: String? = null,
    val icon: ImageVector,
    val keywords: String = "",
    val run: () -> Unit,
)

/** Whether every space-separated query word appears in the command's label, group, or keywords. */
internal fun matchesPaletteCommand(command: PaletteCommand, words: List<String>): Boolean {
    if (words.isEmpty()) return true
    val hay = "${command.label} ${command.group} ${command.keywords}".lowercase()
    return words.all { it in hay }
}

/**
 * `Ctrl+K` / `Cmd+K` Command Palette for hardware keyboards on Android tablets & Chromebooks, matching web's
 * `CommandPalette.tsx`: lists actions, spaces, tags, templates, live entry search, and quick save to journal.
 */
@Composable
fun CommandPaletteDialog(onDismiss: () -> Unit) {
    val model = LocalModel.current
    val wide = LocalConfiguration.current.screenWidthDp >= 840
    var query by remember { mutableStateOf("") }
    var active by remember { mutableIntStateOf(0) }
    val focus = remember { FocusRequester() }

    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }

    val commands = remember(model.index, model.vaults, model.lockedVaults, model.viewOnly, model.features, Settings.sidebarHidden, wide) {
        buildList {
            add(PaletteCommand("new-note", "Write", "New note", icon = Icons.Outlined.Add, keywords = "create add quick") {
                model.newNote()
            })
            if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.TEMPLATES)) {
                for (t in model.index.live.filter { it.template }) {
                    add(PaletteCommand("tpl-${t.id}", "Write", "New from template: ${t.displayTitle}", icon = Icons.Outlined.FileCopy, keywords = "template reuse") {
                        model.startFrom(t)
                    })
                }
            }
            add(PaletteCommand("go-today", "Go to", "Today", icon = Icons.Outlined.Today, keywords = "due tasks todos") {
                model.page = Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))
            })
            add(PaletteCommand("go-feeds", "Go to", "Feeds", icon = Icons.Outlined.RssFeed, keywords = "ptt dcard rss news posts") {
                model.page = Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest, across = true))
            })
            add(PaletteCommand("go-history", "Go to", "History", icon = Icons.Outlined.History, keywords = "changes activity log") {
                model.page = Page.History()
            })
            if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PLANNING)) {
                add(PaletteCommand("go-calendar", "Go to", "Calendar", icon = Icons.Outlined.CalendarMonth, keywords = "month day date") {
                    model.page = Page.Calendar()
                })
                add(PaletteCommand("go-timeline", "Go to", "Timeline", icon = Icons.Outlined.ViewTimeline, keywords = "gantt weeks plan") {
                    model.page = Page.Timeline()
                })
            }
            add(PaletteCommand("go-map", "Go to", "Map", icon = Icons.Outlined.Map, keywords = "places location travel heat") {
                model.page = Page.Map()
            })
            add(PaletteCommand("go-photos", "Go to", "Photos", icon = Icons.Outlined.Photo, keywords = "pictures gallery images") {
                model.page = Page.Photos()
            })
            add(PaletteCommand("go-links", "Go to", "Links", icon = Icons.Outlined.Link, keywords = "urls bookmarks web") {
                model.page = Page.Links()
            })
            add(PaletteCommand("go-files", "Go to", "Files", icon = Icons.Outlined.InsertDriveFile, keywords = "attachments documents pdf") {
                model.page = Page.Files()
            })
            add(PaletteCommand("go-archive", "Go to", "Archive", icon = Icons.Outlined.Archive, keywords = "archived old") {
                model.page = Page.Journal(StreamFilter(archived = true, across = true))
            })
            add(PaletteCommand("go-trash", "Go to", "Trash", icon = Icons.Outlined.Delete, keywords = "deleted bin restore") {
                model.page = Page.Trash()
            })
            if (model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.TEMPLATES)) {
                add(PaletteCommand("go-templates", "Go to", "Templates", icon = Icons.Outlined.FileCopy, keywords = "reuse checklist") {
                    model.page = Page.Journal(StreamFilter(template = true, across = true))
                })
            }
            add(PaletteCommand("go-search", "Go to", "Search", icon = Icons.Outlined.Search, keywords = "find") {
                model.page = Page.Search
            })
            add(PaletteCommand("go-tags", "Go to", "All tags", icon = Icons.AutoMirrored.Outlined.Label, keywords = "labels") {
                model.page = Page.Tags
            })
            add(PaletteCommand("go-vaults", "Go to", "Spaces and folders", icon = Icons.Outlined.Folder, keywords = "vaults private pin") {
                model.page = Page.Vaults
            })
            add(PaletteCommand("go-settings", "Go to", "Settings", icon = Icons.Outlined.Settings, keywords = "backup import account theme") {
                model.page = Page.Settings
            })
            if (model.openVaults.isNotEmpty()) {
                add(PaletteCommand("lock-all", "Privacy", "Lock private spaces", icon = Icons.Outlined.Lock, keywords = "pin vault hide secure") {
                    model.lockAll()
                })
            }
            add(PaletteCommand("undo", "Edit", "Undo", hint = "Ctrl+Z", icon = Icons.AutoMirrored.Outlined.Undo, keywords = "revert take back") {
                model.undo()
            })
            add(PaletteCommand("redo", "Edit", "Redo", hint = "Ctrl+Shift+Z", icon = Icons.AutoMirrored.Outlined.Redo, keywords = "put back") {
                model.redo()
            })
            add(PaletteCommand("view-only", "Edit", if (model.viewOnly) "Turn off view only" else "Turn on view only", icon = Icons.Outlined.Visibility, keywords = "read only lock") {
                model.viewOnly = !model.viewOnly
            })
            if (wide) {
                add(PaletteCommand("sidebar", "View", if (Settings.sidebarHidden) "Show sidebar" else "Hide sidebar", hint = "Ctrl+\\", icon = Icons.AutoMirrored.Outlined.ViewSidebar, keywords = "panel wide") {
                    Settings.sidebarHiddenAs(!Settings.sidebarHidden)
                })
            }
            for (v in model.shownVaults) {
                val locked = v.id in model.lockedVaults
                val display = v.resolveLockedDisplay(locked)
                add(PaletteCommand("space-${v.id}", "Spaces", display.name, icon = if (locked && display.showLockIcon) Icons.Outlined.Lock else Icons.Outlined.Folder, keywords = "space vault") {
                    model.page = Page.forSpace(v, locked)
                })
            }
            for (tag in model.index.tags) {
                val g = model.index.tagGroups.groupOf[tag.id]
                add(PaletteCommand("tag-${tag.id}", "Tags", if (g != null) "${g.title}: ${tag.title}" else "#${tag.title}", icon = Icons.AutoMirrored.Outlined.Label, keywords = "tag #${tag.title}") {
                    model.page = Page.Journal(StreamFilter(tagId = tag.id, across = true))
                })
            }
            add(PaletteCommand("shortcuts", "Help", "Keyboard shortcuts", hint = "?", icon = Icons.Outlined.Keyboard, keywords = "keys help") {
                model.shortcutsOpen = true
            })
            add(PaletteCommand("report-bug", "Help", "Report a problem", hint = "!", icon = Icons.Outlined.ReportProblem, keywords = "bug feedback error") {
                Feedback.here(model, ReportKind.bug)
            })
            add(PaletteCommand("report-idea", "Help", "Suggest something", icon = Icons.Outlined.Star, keywords = "feature idea feedback") {
                Feedback.here(model, ReportKind.idea)
            })
            add(PaletteCommand("feedback", "Help", "Help and feedback", icon = Icons.Outlined.Feedback, keywords = "reports answers") {
                Feedback.openPage = true
                model.page = Page.Settings
            })
        }
    }

    val trimmed = query.trim()
    val words = remember(trimmed) { trimmed.removePrefix("/").lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() } }
    val searchingEntries = trimmed.isNotEmpty() && !trimmed.startsWith("/")

    val results = remember(commands, words, trimmed, searchingEntries, model.index, model.readySearch, model.photoVision, model.readyPhotoText) {
        val out = mutableListOf<PaletteCommand>()
        out.addAll(commands.filter { matchesPaletteCommand(it, words) }.take(if (words.isEmpty()) 20 else 10))
        if (searchingEntries) {
            for (hit in model.searchFor(trimmed).take(6)) {
                val c = hit.card
                val icon = when (c.type) {
                    CardType.todo -> Icons.Outlined.CheckBox
                    CardType.tag -> Icons.AutoMirrored.Outlined.Label
                    CardType.note -> Icons.Outlined.Description
                }
                val hint = model.vault(c.vaultId)?.name
                out.add(PaletteCommand("entry-${c.id}", "Entries", c.displayTitle, hint = hint, icon = icon) {
                    model.openEntry = c.id
                })
            }
            if (!model.viewOnly) {
                val quickText = trimmed
                out.add(PaletteCommand("quick-save", "Write", "Save to journal: “$quickText”", icon = Icons.Outlined.Add) {
                    val curVault = (model.page as? Page.Journal)?.filter?.vaultId?.let { model.vault(it) }
                    val targetVault = curVault?.takeIf { it.isWritableTarget(model.lockedVaults) }?.id
                        ?: model.quickNotesVault?.takeIf { it.isWritableTarget(model.lockedVaults) }?.id
                        ?: model.vaults.firstOrNull { it.isWritableTarget(model.lockedVaults) }?.id
                    if (targetVault == null) {
                        model.say("Unlock a space first.")
                        return@PaletteCommand
                    }
                    val entries = EntryParser.parseEntries(quickText, model.today)
                    if (entries.isNotEmpty()) {
                        model.scope.launch {
                            when (model.save(entries, SaveOptions(vaultId = targetVault))) {
                                is SaveResult.Saved -> model.say("Saved")
                                is SaveResult.Unlock -> model.say("Unlock the space first.")
                                SaveResult.Nothing -> {}
                            }
                        }
                    }
                })
            }
        }
        out
    }

    LaunchedEffect(results.size) {
        if (active >= results.size) active = maxOf(0, results.size - 1)
    }

    fun execute(index: Int) {
        val cmd = results.getOrNull(index) ?: return
        onDismiss()
        cmd.run()
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        SyncDialogSystemBars()
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.35f))
                .clickable(interactionSource = null, indication = null, onClick = onDismiss)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp, vertical = 16.dp),
            contentAlignment = Alignment.TopCenter,
        ) {
            Surface(
                Modifier.widthIn(max = 560.dp).fillMaxWidth().clickable(interactionSource = null, indication = null) {},
                shape = RoundedCornerShape(16.dp),
                color = Theme.surface,
                border = BorderStroke(1.dp, Theme.line),
                shadowElevation = 12.dp,
            ) {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.Outlined.Search, null, Modifier.size(20.dp), tint = Theme.muted)
                        BasicTextField(
                            value = query,
                            onValueChange = { query = it; active = 0 },
                            singleLine = true,
                            textStyle = TextStyle(color = Theme.text, fontSize = 16.sp),
                            cursorBrush = SolidColor(Theme.accent),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                            keyboardActions = KeyboardActions(onGo = { execute(active) }),
                            modifier = Modifier
                                .weight(1f)
                                .focusRequester(focus)
                                .onPreviewKeyEvent { ev ->
                                    if (ev.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                                    when (ev.key) {
                                        Key.DirectionDown -> {
                                            if (results.isNotEmpty()) active = (active + 1) % results.size
                                            true
                                        }
                                        Key.DirectionUp -> {
                                            if (results.isNotEmpty()) active = (active - 1 + results.size) % results.size
                                            true
                                        }
                                        Key.Enter, Key.NumPadEnter -> {
                                            execute(active)
                                            true
                                        }
                                        Key.Escape -> {
                                            onDismiss()
                                            true
                                        }
                                        else -> false
                                    }
                                },
                            decorationBox = { inner ->
                                Box {
                                    if (query.isEmpty()) Text("Commands, spaces, or search…", color = Theme.muted, fontSize = 16.sp)
                                    inner()
                                }
                            },
                        )
                        if (query.isNotEmpty()) {
                            IconButton(onClick = { query = ""; active = 0 }, modifier = Modifier.size(28.dp)) {
                                Icon(Icons.Outlined.Close, "Clear", Modifier.size(18.dp), tint = Theme.muted)
                            }
                        }
                    }
                    HorizontalDivider(color = Theme.line)
                    if (results.isEmpty()) {
                        Text("No matching commands or notes.", Modifier.padding(16.dp), color = Theme.muted, fontSize = 14.sp)
                    } else {
                        LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = 420.dp).padding(vertical = 6.dp)) {
                            itemsIndexed(results, key = { _, cmd -> cmd.id }) { idx, cmd ->
                                val showGroup = idx == 0 || results[idx - 1].group != cmd.group
                                if (showGroup) {
                                    Text(
                                        cmd.group,
                                        Modifier.padding(start = 14.dp, end = 14.dp, top = if (idx == 0) 4.dp else 10.dp, bottom = 4.dp),
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Theme.muted,
                                    )
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 8.dp)
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(if (idx == active) Theme.accentSoft else Color.Transparent)
                                        .clickable { execute(idx) }
                                        .padding(horizontal = 10.dp, vertical = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(cmd.icon, null, Modifier.size(18.dp), tint = if (idx == active) Theme.accent else Theme.muted)
                                    Text(
                                        cmd.label,
                                        Modifier.weight(1f),
                                        fontSize = 14.sp,
                                        color = Theme.text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    cmd.hint?.let { hint ->
                                        Text(
                                            hint,
                                            fontSize = 12.sp,
                                            fontFamily = FontFamily.Monospace,
                                            color = Theme.muted,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private val SHORTCUT_GROUPS: List<Pair<String, List<Pair<String, String>>>> = listOf(
    "Anywhere" to listOf(
        "Ctrl+K" to "Commands and search",
        "/" to "Open command palette (outside a text box)",
        "?" to "Show keyboard shortcuts",
        "!" to "Report a problem with what’s on screen",
        "Ctrl+\\" to "Hide or show the sidebar (tablet)",
        "Ctrl+Z" to "Undo the last change (outside a text box)",
        "Ctrl+Shift+Z" to "Redo the last change",
        "Esc" to "Close open entry or dialog",
    ),
    "Writing box & editor" to listOf(
        "[] or TODO" to "Start a todo",
        "#" to "Add a tag",
        "@" to "Mention someone, or set due date / repeat",
        "[[" to "Link to another note or todo",
        ":word" to "Insert emoji shortcode",
        "/" to "Lists, headings, photos, files and more",
    ),
)

/** Keyboard shortcuts reference dialog opened via `?` or the Command Palette. */
@Composable
fun ShortcutsDialog(onDismiss: () -> Unit) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        SyncDialogSystemBars()
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.35f))
                .clickable(interactionSource = null, indication = null, onClick = onDismiss)
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                Modifier.widthIn(max = 520.dp).fillMaxWidth().clickable(interactionSource = null, indication = null) {},
                shape = RoundedCornerShape(16.dp),
                color = Theme.surface,
                border = BorderStroke(1.dp, Theme.line),
                shadowElevation = 12.dp,
            ) {
                Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Keyboard shortcuts", Modifier.weight(1f), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                        IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Outlined.Close, "Close", tint = Theme.muted)
                        }
                    }
                    Column(Modifier.heightIn(max = 460.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        for ((title, rows) in SHORTCUT_GROUPS) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                                for ((keys, desc) in rows) {
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        Text(
                                            keys,
                                            Modifier
                                                .clip(RoundedCornerShape(6.dp))
                                                .background(Theme.sunken)
                                                .border(1.dp, Theme.line, RoundedCornerShape(6.dp))
                                                .padding(horizontal = 8.dp, vertical = 3.dp),
                                            fontSize = 12.sp,
                                            fontFamily = FontFamily.Monospace,
                                            fontWeight = FontWeight.Medium,
                                            color = Theme.text,
                                        )
                                        Text(desc, Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
