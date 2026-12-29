package dev.notesapp.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Forward
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.automirrored.outlined.MenuBook
import androidx.compose.material.icons.automirrored.outlined.Redo
import androidx.compose.material.icons.automirrored.outlined.Reply
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CalendarToday
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FileCopy
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FormatQuote
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.RestoreFromTrash
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.Title
import androidx.compose.material.icons.outlined.Translate
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.Card
import dev.notesapp.core.CardColor
import dev.notesapp.core.CardType
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.EntryReminders
import dev.notesapp.core.FavoriteSticker
import dev.notesapp.core.FeatureFlags
import dev.notesapp.core.FolderTab
import dev.notesapp.core.ForwardEntry
import dev.notesapp.core.Markdown
import dev.notesapp.core.ResolvedBubbleTranslation
import dev.notesapp.core.SpacePicker
import dev.notesapp.core.SpacePresence
import dev.notesapp.core.Stickers
import dev.notesapp.core.TelegramMediaOut
import dev.notesapp.core.TimeKey
import dev.notesapp.core.TranslationCore
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.fromTemplate
import dev.notesapp.core.get
import dev.notesapp.core.isOverdue
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.label
import dev.notesapp.core.obj
import dev.notesapp.core.repeatChoices
import dev.notesapp.core.stackPlan
import dev.notesapp.core.str
import dev.notesapp.core.tagNamed
import dev.notesapp.core.tagsFor
import dev.notesapp.core.translationEngineLabel
import dev.notesapp.core.with
import java.util.Calendar
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/** A screen over the app, with a bar to close it: the entry sheet and its panels. */
@Composable
fun FullScreen(title: String, dismiss: () -> Unit, actions: @Composable () -> Unit = {}, content: @Composable () -> Unit) {
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SyncDialogSystemBars()
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            Row(Modifier.fillMaxWidth().padding(top = statusBarTop()).heightIn(min = 56.dp).padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = dismiss) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back", tint = Theme.text) }
                Text(title, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                actions()
            }
            Box(Modifier.weight(1f).fillMaxWidth().navigationBarsPadding().imePadding(), contentAlignment = Alignment.TopCenter) {
                Box(Modifier.widthIn(max = 680.dp).fillMaxSize()) { content() }
            }
        }
    }
}

/**
 * An entry opened to read or change: a quiet top header with its space, compact page switcher (when multi-page),
 * overflow menu for lifecycle/secondary actions, and Done; the scrollable body with title, rich-text editor, tags,
 * location, reactions, comments, and backlinks; and one calm bottom writing bar with formatting tools docked above it.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun EntrySheet(id: String, dismiss: () -> Unit) {
    val model = LocalModel.current
    val card = model.card(id)
    if (card == null) {
        val lockedVid = model.index.lockedCards[id]
        val lockedVault = lockedVid?.let { model.vault(it) }?.takeIf { !it.hidden && it.id in model.lockedVaults }
        if (lockedVault != null) {
            val d = lockedVault.resolveLockedDisplay(true)
            FullScreen(d.name, dismiss) {
                UnlockView(lockedVault, Modifier.fillMaxSize())
            }
            return
        }
        FullScreen("Not here", dismiss) {
            Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                Text("This entry isn't available here.", color = Theme.muted)
            }
        }
        return
    }
    if (card.viewOnce) {
        FullScreen("View once", dismiss) {
            Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                Text("View-once entries can only be opened once from the chat stream.", color = Theme.muted, textAlign = TextAlign.Center)
            }
        }
        return
    }
    val edit = model.canEdit(card) && !card.deleted
    val canManage = model.canManage(card) && !card.deleted
    var page by remember(id) { mutableIntStateOf(0) }
    var title by remember(id) { mutableStateOf(card.title) }
    // The title as last taken from the card: the field differs from it only once something is typed there.
    var opened by remember(id) { mutableStateOf(card.title) }
    // Renamed elsewhere while open: the field follows, unless something was typed in it.
    LaunchedEffect(card.title) {
        if (title == opened) title = card.title
        opened = card.title
    }
    var showTools by remember(id) { mutableStateOf(false) }
    var titled by remember(id) { mutableStateOf(false) }
    var discarded by remember(id) { mutableStateOf(false) }
    var tools by remember(id) { mutableStateOf<(@Composable () -> Unit)?>(null) }
    // As it was when opened, for Discard to put back.
    val original = remember(id) { card.payload }
    val originalVaultId = remember(id) { card.vaultId }
    // Its pages, and a blank one being added: kept only once something is written on it.
    val stored = listOf(card.content) + card.morePages
    val pages = stored + List(maxOf(0, page + 1 - stored.size)) { Doc.empty }
    val behind = maxOf(stored.size - 1, page)
    val isTodo = card.type == CardType.todo
    val showTitle = isTodo || card.title.isNotBlank() || titled || card.isStack
    val isDirty = title != opened || title != card.title || original != card.payload || card.vaultId != originalVaultId
    fun saveTitle() {
        if (discarded) return
        val c = model.card(id) ?: return
        // Only what was typed here: a title it opened with mustn't undo a rename made elsewhere since.
        if (!model.canEdit(c) || c.deleted || title == opened || title == c.title) return
        val t = title
        opened = t
        model.update(id, typed = true) { x -> x.withTitle(t) }
    }
    LaunchedEffect(title) {
        if (discarded || !edit || title == opened) return@LaunchedEffect
        kotlinx.coroutines.delay(400L)
        saveTitle()
    }
    val lifecycleOwner = androidx.lifecycle.compose.LocalLifecycleOwner.current
    DisposableEffect(id, lifecycleOwner, model) {
        val unregisterLock = model.registerBeforeLockFlusher { saveTitle() }
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_PAUSE || event == androidx.lifecycle.Lifecycle.Event.ON_STOP) {
                saveTitle()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            unregisterLock()
            saveTitle()
        }
    }
    val close = { model.flushOpenEditors(); saveTitle(); dismiss() }
    val discard = {
        // Without this flag the title save on dispose and the editor's still-pending debounced page save would write
        // the abandoned edits straight back over the revert.
        discarded = true
        // Keeps isDirty false for the frames before the sheet goes away.
        title = opened
        // Unconditionally enqueue the revert through Repository's serialized mutex so any in-flight debounced
        // saveTitle/savePage that hasn't refreshed model.index yet is strictly overwritten back to `original`.
        model.update(id) { c ->
            if (c.payload != original || c.vaultId != originalVaultId) {
                c.copy(vaultId = originalVaultId, payload = original)
            } else {
                c
            }
        }
        model.say("Discarded changes")
        dismiss()
    }
    val takeOutCurrentPage = {
        val at = page
        if (at > 0) {
            page -= 1
            if (at < stored.size) {
                model.update(id) { c -> c.withMorePages(c.morePages.toMutableList().also { if (at - 1 < it.size) it.removeAt(at - 1) }) }
                model.say("Took out page ${at + 1}")
            }
        }
    }

    // As the web's on a phone: a sheet from the foot as tall as what's in it (up to most of the screen), over the dimmed
    // page, closed by a tap above it.
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        SyncDialogSystemBars()
        BoxWithConstraints(Modifier.fillMaxSize().imePadding()) {
            val tallest = maxHeight * 0.88f
            Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)).clickable(interactionSource = null, indication = null, onClick = close))
            Column(
                Modifier.align(Alignment.BottomCenter).widthIn(max = 660.dp).fillMaxWidth().heightIn(max = tallest)
                    .clip(RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp)).background(Theme.bg).clickable(interactionSource = null, indication = null) {}
                    .navigationBarsPadding(),
            ) {
                val addPage = { page = behind + 1 }
                EntrySheetHeader(
                    card = card,
                    edit = edit,
                    canManage = canManage,
                    page = page,
                    lastPageIndex = behind,
                    savedPageCount = stored.size,
                    onSelectPage = { page = it },
                    onAddPage = addPage,
                    onClose = close,
                ) { expanded, onDismiss ->
                    EntryOverflowMenu(
                        expanded = expanded,
                        card = if (edit && !discarded && title != opened && title != card.title) card.withTitle(title) else card,
                        edit = edit,
                        canManage = canManage,
                        showTitle = showTitle,
                        page = page,
                        lastPageIndex = behind,
                        onAddTitle = { titled = true },
                        onAddPage = addPage,
                        onTakeOutPage = takeOutCurrentPage,
                        onFlush = { model.flushOpenEditors(); saveTitle() },
                        onClose = close,
                        onDismiss = onDismiss,
                    )
                }
                HorizontalDivider(color = Theme.line.copy(alpha = 0.6f))
                val entryScroll = rememberScrollState()
                LaunchedEffect(card.id) { entryScroll.scrollTo(0) }
                Column(Modifier.weight(1f, fill = false).verticalScroll(entryScroll).padding(horizontal = 20.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (card.deleted) {
                        val canRestore = model.canWrite(card) && !model.viewOnly
                        IconText(Icons.Outlined.Delete, if (canRestore) "In Trash. Restore it from the menu to make changes." else "In Trash.")
                    } else if (card.viewOnly || !model.canWrite(card)) {
                        IconText(Icons.Outlined.Visibility, if (card.viewOnly) "View only. Turn it off in the entry's menu to change it." else "You can view this entry.")
                    }
                    if (card.template) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Outlined.FileCopy, null, Modifier.size(16.dp), tint = Theme.accent)
                            Text("Template: entries started from it get a copy, its checklists unticked and {date} filled in.", Modifier.weight(1f), color = Theme.muted, fontSize = 14.sp)
                            if (!model.viewOnly) androidx.compose.material3.Button(onClick = { model.startFrom(card) }) { Text("Use it") }
                        }
                    }
                    card.feed?.let { FeedSourceHeader(it) }
                    if (showTitle) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            if (isTodo) TodoCheck(card)
                            TitleField(title, if (isTodo) "Todo" else if (card.isStack) "Stack" else "Title", edit, bold = !isTodo) { title = it }
                        }
                    }
                    androidx.compose.runtime.key("$id:$page") {
                        DocEditor(pages[page], edit, { doc -> if (!discarded) savePage(model, id, page, doc) }, onTools = { tools = it }, placeholder = if (page > 0) "Page ${page + 1}" else if (isTodo) "Details" else "Note", card = card)
                    }
                    // Its photos, voice messages and files are in the text, where they are (`DocEditor`); its links' previews
                    // under it, as the journal shows them.
                    if (page == 0) EntryLinks(card)
                    SheetTags(card, edit)
                    // Pressed to change it, where this account may, with a way to see it on the Map and an × to take it off.
                    card.location?.let { loc ->
                        val show = { model.showOnMap(loc.place, card.id) }
                        Row(
                            Modifier.clip(RoundedCornerShape(50)).background(Theme.sunken).clickable { if (edit) model.panel = EntryPanel.Place(card.id) else show() }.padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(Icons.Outlined.LocationOn, if (edit) "Change where it was written" else "Show on map", Modifier.size(14.dp), tint = Theme.muted)
                            Text(PlaceNames.name(loc), Modifier.weight(1f, fill = false), fontSize = 13.sp, color = Theme.text, maxLines = 1)
                            if (edit) {
                                Icon(Icons.Outlined.Map, "Show on map", Modifier.size(18.dp).clickable(onClick = show), tint = Theme.muted)
                                Icon(Icons.Outlined.Close, "Remove location", Modifier.size(18.dp).clickable { model.update(card.id) { it.withLocation(null) } }, tint = Theme.muted)
                            }
                        }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), itemVerticalAlignment = Alignment.CenterVertically) { Reactions(card, large = true) }
                    if (card.isStack && page == 0) StackList(card)
                    if (card.feed?.isPttArticle == true && page == 0) {
                        val cardVault = model.vault(card.vaultId)
                        val allowPreview = !model.viewOnly && cardVault != null && !cardVault.isEncrypted && !cardVault.isWithheld
                        PttSeriesSection(card)
                        PttCommentsSection(card, allowShortMediaPreview = allowPreview)
                    }
                    CommentsSection(card)
                    Backlinks(card)
                }
                if (edit && showTools) tools?.let { HorizontalDivider(color = Theme.line); it() }
                HorizontalDivider(color = Theme.line)
                SheetBar(
                    card = card,
                    edit = edit,
                    tools = showTools,
                    isDirty = isDirty,
                    onToggleTools = { showTools = !showTools },
                    onFlush = { model.flushOpenEditors(); saveTitle() },
                    onDiscard = discard,
                )
            }
        }
    }
}

/**
 * Quiet top header bar for [EntrySheet]: space pill + compact page switcher on the left, overflow menu and Done on the
 * right. The header owns only whether the menu is open; [overflowMenu] draws it, so the menu's actions stay with the sheet.
 */
@Composable
private fun EntrySheetHeader(
    card: Card,
    edit: Boolean,
    canManage: Boolean,
    page: Int,
    lastPageIndex: Int,
    savedPageCount: Int,
    onSelectPage: (Int) -> Unit,
    onAddPage: () -> Unit,
    onClose: () -> Unit,
    overflowMenu: @Composable (expanded: Boolean, onDismiss: () -> Unit) -> Unit,
) {
    val model = LocalModel.current
    var overflowOpen by remember(card.id) { mutableStateOf(false) }
    val spaceLabel = model.vaultNames(card).joinToString(", ")

    Row(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (spaceLabel.isNotEmpty()) {
                if (canManage) {
                    Row(
                        Modifier
                            .widthIn(min = 64.dp)
                            .weight(1f, fill = false)
                            .heightIn(min = 28.dp)
                            .clip(RoundedCornerShape(999.dp))
                            .background(Theme.sunken)
                            .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                            .clickable { model.panel = EntryPanel.Vaults(card.id) }
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(spaceLabel, Modifier.weight(1f, fill = false), fontSize = 12.5.sp, fontWeight = FontWeight.Medium, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Icon(Icons.Outlined.UnfoldMore, null, Modifier.size(14.dp), tint = Theme.muted)
                    }
                } else {
                    Text(spaceLabel, Modifier.widthIn(min = 64.dp).weight(1f, fill = false), fontSize = 12.5.sp, fontWeight = FontWeight.Medium, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (lastPageIndex > 0) {
                val pageScroll = rememberScrollState()
                LaunchedEffect(card.id) { pageScroll.scrollTo(0) }
                // Cap page-switcher width instead of sharing weight with the space pill so the pill shrinks smoothly without a 50/50 split.
                Row(
                    Modifier.widthIn(max = 128.dp).horizontalScroll(pageScroll),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (i in 0..lastPageIndex) {
                        Text(
                            "${i + 1}",
                            Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .background(if (page == i) Theme.accentSoft else Color.Transparent)
                                .border(1.dp, if (page == i) Theme.accent else Theme.line, CircleShape)
                                .clickable { onSelectPage(i) }
                                .wrapContentHeight(),
                            textAlign = TextAlign.Center,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = if (page == i) Theme.text else Theme.muted,
                        )
                    }
                    if (edit && page < savedPageCount) {
                        Box(
                            Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .border(1.dp, Theme.line, CircleShape)
                                .clickable(onClick = onAddPage),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Outlined.Add, "Add a page", Modifier.size(14.dp), tint = Theme.muted)
                        }
                    }
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
            Box {
                IconButton(onClick = { overflowOpen = true }, modifier = Modifier.size(36.dp)) {
                    Icon(Icons.Outlined.MoreHoriz, "More options", tint = Theme.muted)
                }
                overflowMenu(overflowOpen) { overflowOpen = false }
            }
            TextButton(onClick = onClose, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)) {
                Text("Done", color = Theme.accent, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/** Overflow menu for [EntrySheet] secondary and lifecycle actions: bottom [Sheet] on compact phones, anchored [DropdownMenu] on wide screens. */
@Composable
private fun EntryOverflowMenu(
    expanded: Boolean,
    card: Card,
    edit: Boolean,
    canManage: Boolean,
    showTitle: Boolean,
    page: Int,
    lastPageIndex: Int,
    onAddTitle: () -> Unit,
    onAddPage: () -> Unit,
    onTakeOutPage: () -> Unit,
    onFlush: () -> Unit,
    onClose: () -> Unit,
    onDismiss: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    val onLaterPage = page > 0
    val overflowContent: @Composable () -> Unit = {
        val canPin = model.canPin(card) && !card.archived && !card.template && !card.deleted
        val canViewOnly = model.canWrite(card) && !model.viewOnly && !card.deleted
        val canSaveTemplate = edit && !card.isStack && !card.template && model.isFeatureEnabled(FeatureFlags.TEMPLATES) &&
            model.vault(card.vaultId)?.isWritableTarget(model.lockedVaults) == true
        val canRestore = card.deleted && model.canWrite(card) && !model.viewOnly
        val stack = model.index.stackOf[card.id]
        val hasStructureItems = edit || canPin || canViewOnly

        if (edit && !card.isStack) {
            EntryOverflowItem(
                onDismiss,
                if (card.type == CardType.todo) "Make it a note" else "Make it a todo",
                if (card.type == CardType.todo) Icons.Outlined.Description else Icons.Outlined.CheckBox,
            ) {
                val targetType = if (card.type == CardType.todo) CardType.note else CardType.todo
                model.scope.launch {
                    onFlush()
                    model.flushOpenEditorsAndAwait()
                    model.perform { it.retype(card.id, targetType) }
                }
            }
        }
        if (edit && !showTitle) {
            EntryOverflowItem(onDismiss, "Add title", Icons.Outlined.Title, action = onAddTitle)
        }
        if (edit && lastPageIndex == 0) {
            EntryOverflowItem(onDismiss, "Add a page", Icons.AutoMirrored.Outlined.MenuBook, action = onAddPage)
        }
        if (edit && onLaterPage) {
            EntryOverflowItem(onDismiss, "Take out page ${page + 1}", Icons.AutoMirrored.Outlined.MenuBook, action = onTakeOutPage)
        }
        if (edit) {
            EntryOverflowItem(onDismiss, "Location", Icons.Outlined.LocationOn) { model.panel = EntryPanel.Place(card.id) }
        }
        if (canPin) {
            val pinning = card.pinnedAt == null
            EntryOverflowItem(onDismiss, if (pinning) "Pin" else "Unpin", Icons.Outlined.PushPin) { model.togglePin(card, pinning) }
        }
        if (canViewOnly) {
            EntryOverflowItem(
                onDismiss,
                if (card.viewOnly) "Turn off view only" else "View only",
                Icons.Outlined.Visibility,
            ) {
                model.update(card.id) { c -> c.withViewOnly(!card.viewOnly) }
            }
        }
        if (canSaveTemplate) {
            EntryOverflowItem(onDismiss, "Save a copy as a template", Icons.Outlined.FileCopy) {
                model.scope.launch {
                    onFlush()
                    model.flushOpenEditorsAndAwait()
                    model.saveAsTemplate(model.card(card.id) ?: card)
                }
            }
        }
        if (stack != null && edit) {
            EntryOverflowItem(onDismiss, "Take out of the stack", Icons.Outlined.Layers) {
                model.update(stack) { s -> s.withStack(s.stack.orEmpty().filter { x -> x != card.id }) }
            }
        }

        if (hasStructureItems) HorizontalDivider(color = Theme.line)

        EntryOverflowItem(onDismiss, "Copy", Icons.Outlined.ContentCopy) {
            model.scope.launch {
                onFlush()
                model.flushOpenEditorsAndAwait()
                copyEntry(context, model, model.card(card.id) ?: card)
            }
        }
        if (!card.deleted) {
            EntryOverflowItem(onDismiss, "Copy link", Icons.Outlined.Link) { copyEntryLink(context, model, card) }
        }
        if (!model.viewOnly && !card.deleted && !card.archived && !card.template && !card.isService) {
            val hasRem = model.entryReminders.remindersForCard(card.id).isNotEmpty()
            EntryOverflowItem(onDismiss, if (hasRem) "Edit reminder" else "Remind", Icons.Outlined.Notifications) {
                model.panel = EntryPanel.Remind(card.id)
            }
        }
        if (canManage && EntryReminders.canScheduleExistingCard(
                card = card,
                vault = model.vault(card.vaultId),
                lockedVaults = model.lockedVaults,
                canManage = true,
                viewOnly = model.viewOnly,
            )
        ) {
            EntryOverflowItem(onDismiss, "Schedule for later", Icons.Outlined.Schedule) {
                model.panel = EntryPanel.ScheduleExisting(card.id)
            }
        }
        EntryOverflowItem(onDismiss, "Version history", Icons.Outlined.History) { model.panel = EntryPanel.History(card.id) }
        if (canManage) {
            EntryOverflowItem(onDismiss, "Share", Icons.Outlined.Share) { model.panel = EntryPanel.Share(card.id) }
        }

        if (canManage || canRestore) HorizontalDivider(color = Theme.line)

        if (canRestore) {
            EntryOverflowItem(onDismiss, "Restore", Icons.Outlined.RestoreFromTrash) {
                model.perform { it.setDeleted(card.id, false) }
                model.say("Restored")
            }
        }
        if (canManage) {
            EntryOverflowItem(
                onDismiss,
                if (card.archived) "Unarchive" else "Archive",
                if (card.archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
            ) {
                val nextArchived = !card.archived
                model.scope.launch {
                    onFlush()
                    model.flushOpenEditorsAndAwait()
                    model.archive(listOf(card.id), nextArchived)
                    onClose()
                }
            }
            EntryOverflowItem(onDismiss, "Move to Trash", Icons.Outlined.Delete, color = Theme.alert) {
                model.scope.launch {
                    onFlush()
                    model.flushOpenEditorsAndAwait()
                    model.trashAndAwait(listOf(card.id))
                    onClose()
                }
            }
        }
    }
    if (LocalCompactLayout.current) {
        if (expanded) {
            Sheet(dismiss = onDismiss, full = true) {
                Column(Modifier.heightIn(max = cappedSheetHeight()).verticalScroll(rememberScrollState()).padding(bottom = 12.dp)) {
                    overflowContent()
                }
            }
        }
    } else {
        // Always composed so closing can run the menu's exit animation instead of vanishing.
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = onDismiss,
            containerColor = Theme.raised,
            shape = RoundedCornerShape(14.dp),
        ) {
            overflowContent()
        }
    }
}

/** One [EntryOverflowMenu] action. Every item closes the menu, so none can leave it hanging open over what it did. */
@Composable
private fun EntryOverflowItem(onDismiss: () -> Unit, label: String, icon: ImageVector, color: Color? = null, action: () -> Unit) {
    EntryMenuItem(label, icon, color = color) {
        onDismiss()
        action()
    }
}

/**
 * An entry's tags in its sheet, as the web's `TagChips` there: a grouped tag opens its group, to switch it in place (or,
 * in a group of any number, add or take off one), each one-choice group the entry has none from offers itself as
 * "+ Priority" to set one, and any other tag is only a label (tags are added and taken off from the bar's Tags).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SheetTags(card: Card, edit: Boolean) {
    val model = LocalModel.current
    val groups = model.index.tagGroups
    val tags = model.index.resolveTags(groups.order(card.tags))
    val unset = if (edit) groups.groups.filter { g -> g.choosesOne && g.members.isNotEmpty() && g.members.none { it.id in card.tags } } else emptyList()
    if (tags.isEmpty() && unset.isEmpty()) return
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (tag in tags) {
            val group = groups.groupOf[tag.id]
            if (edit && group != null) GroupChipMenu(card, group) { open -> TagChip(tag, Modifier.clickable(onClick = open), large = true) }
            else TagChip(tag, large = true)
        }
        for (g in unset) GroupChipMenu(card, g) { open ->
            Text(
                "+ ${g.title}", Modifier.clip(RoundedCornerShape(50)).border(1.dp, Theme.line, RoundedCornerShape(50)).clickable(onClick = open).padding(horizontal = 10.dp, vertical = 4.dp),
                fontSize = 13.sp, color = Theme.muted,
            )
        }
    }
}

/** A group's tags in a menu, as the web's `GroupChip`: in a group of one choice, picking one swaps it in, and "No priority" takes it off; in a group of any number, each is added or taken off. */
@Composable
private fun GroupChipMenu(card: Card, group: dev.notesapp.core.TagGroup, chip: @Composable (open: () -> Unit) -> Unit) {
    val model = LocalModel.current
    var open by remember { mutableStateOf(false) }
    fun pick(id: String?) {
        val inGroup = group.members.map { it.id }.toSet()
        val tags = card.tags
        val next = when {
            id == null -> tags.filter { it !in inGroup }
            group.choosesOne -> tags.filter { it !in inGroup } + id
            id in tags -> tags - id
            else -> tags + id
        }
        if (next != tags) model.update(card.id) { c -> c.withTags(next) }
        if (group.choosesOne) open = false
    }
    Box {
        chip { open = true }
        DropdownMenu(open, { open = false }, containerColor = Theme.raised) {
            Text(group.title, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
            for (m in group.members) MenuCheck(m.displayTitle, m.id in card.tags) { pick(m.id) }
            if (group.choosesOne) MenuCheck("No ${group.title.lowercase()}", false) { pick(null) }
        }
    }
}

/** Single writing-focused bottom row for [EntrySheet]: Aa, due date (todos), tags, color, Undo/Redo on the left; Edited and conditional Discard on the right. */
@Composable
private fun SheetBar(
    card: Card,
    edit: Boolean,
    tools: Boolean,
    isDirty: Boolean,
    onToggleTools: () -> Unit,
    onFlush: () -> Unit,
    onDiscard: () -> Unit,
) {
    val model = LocalModel.current
    var style by remember(card.id) { mutableStateOf(false) }

    @Composable
    fun tool(icon: ImageVector, label: String, action: () -> Unit) {
        Icon(
            icon,
            label,
            Modifier
                .size(36.dp)
                .clip(RoundedCornerShape(7.dp))
                .clickable(onClick = action)
                .padding(8.dp),
            tint = Theme.muted,
        )
    }

    Row(
        Modifier.fillMaxWidth().background(Theme.surface).padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            Modifier.weight(1f).horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (edit) {
                Text(
                    "Aa",
                    Modifier
                        .heightIn(min = 36.dp)
                        .clip(RoundedCornerShape(7.dp))
                        .background(if (tools) Theme.accentSoft else Color.Transparent)
                        .semantics { contentDescription = "Formatting" }
                        .clickable(onClick = onToggleTools)
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .wrapContentHeight(),
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (tools) Theme.accent else Theme.muted,
                )
                if (card.type == CardType.todo) {
                    Row(
                        Modifier
                            .heightIn(min = 36.dp)
                            .clip(RoundedCornerShape(7.dp))
                            .clickable { model.panel = EntryPanel.Due(card.id) }
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Outlined.CalendarMonth, null, Modifier.size(18.dp), tint = Theme.muted)
                        val t = dueText(card, model.today, short = true)
                        Text(t.ifEmpty { "Due date" }, fontSize = 13.sp, color = if (card.isOverdue(model.today)) Theme.alert else Theme.muted, maxLines = 1)
                    }
                }
                tool(Icons.AutoMirrored.Outlined.Label, "Tags") { model.panel = EntryPanel.Tags(card.id) }
                Box {
                    Box(
                        Modifier
                            .size(36.dp)
                            .clip(RoundedCornerShape(7.dp))
                            .semantics { contentDescription = "Color and previews" }
                            .clickable { style = true },
                        contentAlignment = Alignment.Center,
                    ) {
                        val tint = card.color?.let { Theme.tint(it) }
                        Box(Modifier.size(18.dp).clip(CircleShape).background(tint ?: Color.Transparent).border(1.5.dp, tint ?: Theme.muted, CircleShape))
                    }
                    DropdownMenu(style, { style = false }) { StyleItems(card) { style = false } }
                }
                tool(Icons.AutoMirrored.Outlined.Undo, "Undo") {
                    model.scope.launch {
                        onFlush()
                        model.flushOpenEditorsAndAwait()
                        model.undo()
                    }
                }
                tool(Icons.AutoMirrored.Outlined.Redo, "Redo") {
                    model.scope.launch {
                        onFlush()
                        model.flushOpenEditorsAndAwait()
                        model.redo()
                    }
                }
            }
        }
        Text(
            edited(card),
            Modifier
                .clip(RoundedCornerShape(7.dp))
                .clickable { model.panel = EntryPanel.History(card.id) }
                .padding(horizontal = 6.dp, vertical = 6.dp),
            fontSize = 12.5.sp,
            color = Theme.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (edit && isDirty) {
            TextButton(onClick = onDiscard, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp)) {
                Text("Discard", color = Theme.alert, fontSize = 13.sp, maxLines = 1, softWrap = false)
            }
        }
    }
}

/** "Edited 3:55 AM" today, "Edited Nov 18" before, as the web's. */
fun edited(card: Card): String {
    val at = Calendar.getInstance().apply { timeInMillis = card.updatedAt }
    val now = Calendar.getInstance()
    val sameDay = at.get(Calendar.YEAR) == now.get(Calendar.YEAR) && at.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)
    return "Edited " + if (sameDay) formatMillis(card.updatedAt, date = null) else java.text.SimpleDateFormat("MMM d", java.util.Locale.getDefault()).format(java.util.Date(card.updatedAt))
}

/** An entry's color, as swatches, and how its links and photos show, as the web's style menu. */
@Composable
private fun StyleItems(card: Card, close: () -> Unit) {
    val model = LocalModel.current
    Text("Color", Modifier.padding(horizontal = 16.dp, vertical = 4.dp), fontSize = 12.sp, color = Theme.muted)
    Swatches(card.color) { c -> close(); model.update(card.id) { it.withColor(c) } }
    HorizontalDivider()
    Text("Link previews", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.sp, color = Theme.muted)
    val links = card.payload["preview"]["links"].str ?: ""
    for ((v, l) in listOf("" to "As set on this device", "card" to "Cards", "compact" to "One line", "off" to "Off")) MenuCheck(l, links == v) { close(); setPreview(model, card, "links", v) }
    HorizontalDivider()
    Text("Photos", Modifier.padding(horizontal = 16.dp, vertical = 6.dp), fontSize = 12.sp, color = Theme.muted)
    val photos = card.payload["preview"]["photos"].str ?: ""
    for ((v, l) in listOf("" to "As set on this device", "large" to "Large", "thumbs" to "Thumbnails", "off" to "Off")) MenuCheck(l, photos == v) { close(); setPreview(model, card, "photos", v) }
}

/** The colors as a row of swatches, none struck through, as the web's. */
@Composable
fun Swatches(value: CardColor?, compact: Boolean = !LocalCompactLayout.current, pick: (CardColor?) -> Unit) {
    val swatchSize = if (compact) 18.dp else 22.dp
    val strikeWidth = if (compact) 11.dp else 14.dp
    val spacing = if (compact) 4.dp else 6.dp
    Row(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(spacing)) {
        Box(Modifier.size(swatchSize).clip(CircleShape).border(if (value == null) 2.dp else 1.dp, if (value == null) Theme.text else Theme.line, CircleShape).clickable { pick(null) }, contentAlignment = Alignment.Center) {
            Box(Modifier.size(strikeWidth, 2.dp).background(Theme.alert).graphicsLayer { rotationZ = -45f })
        }
        for (c in CardColor.entries) Box(Modifier.size(swatchSize).clip(CircleShape).background(Theme.tint(c)).border(if (value == c) 2.dp else 0.dp, Theme.text, CircleShape).clickable { pick(c) })
    }
}

@Composable
private fun TitleField(title: String, placeholder: String, edit: Boolean, bold: Boolean = true, set: (String) -> Unit) {
    val weight = if (bold) FontWeight.SemiBold else FontWeight.Normal
    BasicTextField(
        title, set, Modifier.fillMaxWidth(), enabled = edit,
        textStyle = androidx.compose.ui.text.TextStyle(color = Theme.text, fontSize = 20.sp, fontWeight = weight), cursorBrush = SolidColor(Theme.accent),
        decorationBox = { inner -> if (title.isEmpty()) Text(placeholder, color = Theme.muted, fontSize = 20.sp, fontWeight = weight); inner() },
    )
}

private fun savePage(model: AppModel, id: String, page: Int, doc: kotlinx.serialization.json.JsonElement) {
    model.perform { repo ->
        repo.update(id, typed = true) { card ->
            if (page == 0) card.withContent(doc) else {
                val more = card.morePages.toMutableList()
                while (more.size < page) more.add(Doc.empty)
                more[page - 1] = doc
                card.withMorePages(more)
            }
        }
    }
}

/** What links here, as the web's: "Linked from (2)", each entry named with a line of its text, opening it. */
@Composable
private fun Backlinks(card: Card) {
    val model = LocalModel.current
    val links = (model.index.backlinks[card.id] ?: return).filter { it.kind != dev.notesapp.core.Backlink.Kind.tag || card.type == CardType.tag }.distinctBy { it.from.id }
    if (links.isEmpty()) return
    var open by remember { mutableStateOf(true) }
    Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.clickable { open = !open }, verticalAlignment = Alignment.CenterVertically) {
            Text("${if (card.type == CardType.tag) "Tagged" else "Linked from"} (${links.size})", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, color = Theme.muted, fontSize = 14.sp)
            Icon(if (open) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, null, tint = Theme.muted)
        }
        if (open) for (link in links.take(30)) {
            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(10.dp)).clickable { model.openEntry = link.from.id }.padding(10.dp)) {
                Text(link.from.displayTitle, fontWeight = FontWeight.SemiBold, color = Theme.text, maxLines = 1)
                val preview = remember(link.from.id, link.from.updatedAt) { Doc.previewLines(link.from.content, hidden = Doc.Hidden.mask).joinToString(" ") }
                if (preview.isNotEmpty()) Text(preview, fontSize = 13.sp, color = Theme.muted, maxLines = 2)
            }
        }
    }
}

private enum class EntryMenuSub { More, Stack }

/** Leading icon size in the entry menu, shared with [LocationItems] when it renders inside that menu. */
internal val EntryMenuIconSize = 20.dp

/**
 * An entry's context menu, matching Web and Apple: fast everyday actions + quick organize (Tags, Due date, Color)
 * at the top level, secondary management actions grouped under More…, and Archive / Move to Trash at the bottom.
 * [fromEntrySheet] is set when the menu is opened from the entry's own sheet, which already offers Edit and Select and
 * closes once the entry is replied to, forwarded, or trashed.
 */
@Composable
fun EntryMenu(card: Card, open: Boolean, onDismiss: () -> Unit, onRevealHidden: () -> Unit, onPick: () -> Unit, fromEntrySheet: Boolean = false) {
    val model = LocalModel.current
    var forwarding by remember(card.id) { mutableStateOf(false) }
    var quoting by remember(card.id) { mutableStateOf(false) }
    var organizingSticker by remember(card.id) { mutableStateOf(false) }
    val forwardTargets = remember(model.vaults, model.lockedVaults) { ForwardEntry.destinations(model.vaults, model.lockedVaults) }
    if (!open && !forwarding && !quoting && !organizingSticker) return
    val cardSticker = remember(card.id, card.content) { Stickers.stickerOfCard(card) }
    val quoteText = remember(card.id, card.updatedAt) {
        val lines = buildList {
            if (card.title.isNotBlank()) add(card.title.trim())
            addAll(Doc.previewLines(card.content).map { it.trim() }.filter { it.isNotEmpty() })
        }
        lines.joinToString("\n")
    }
    // Keyed on `open` so the menu always reopens at its top level, however it was closed.
    var submenu by remember(open) { mutableStateOf<EntryMenuSub?>(null) }
    if (open) {
        val content: @Composable () -> Unit = {
            EntryMenuContent(
                card = card,
                cardSticker = cardSticker,
                quoteText = quoteText,
                forwardTargets = forwardTargets,
                fromEntrySheet = fromEntrySheet,
                submenu = submenu,
                onSubmenuChange = { submenu = it },
                onDismiss = onDismiss,
                onRevealHidden = onRevealHidden,
                onPick = onPick,
                onForward = { forwarding = true },
                onQuote = { quoting = true },
                onOrganizeSticker = { organizingSticker = true },
            )
        }
        if (LocalCompactLayout.current) {
            // Use a capped bottom sheet on phones so long entry menus never flip over the TopBar or draw behind the status bar.
            Sheet(dismiss = onDismiss, full = true) {
                val scrollState = rememberScrollState()
                LaunchedEffect(submenu) { scrollState.scrollTo(0) }
                Column(Modifier.heightIn(max = cappedSheetHeight()).verticalScroll(scrollState).padding(bottom = 12.dp)) {
                    content()
                }
            }
        } else {
            DropdownMenu(
                expanded = true,
                onDismissRequest = onDismiss,
                modifier = Modifier.widthIn(min = 228.dp, max = 264.dp),
                containerColor = Theme.raised,
                shape = RoundedCornerShape(14.dp),
            ) {
                content()
            }
        }
    }
    if (forwarding) {
        ForwardSpaceDialog(
            cards = listOf(card),
            destinations = forwardTargets,
            onDismiss = { forwarding = false },
            onSelect = { dest ->
                forwarding = false
                if (fromEntrySheet) model.openEntry = null
                model.forwardEntries(listOf(card), dest)
            },
        )
    }
    if (quoting) {
        ReplyQuoteDialog(
            initialText = quoteText,
            onDismiss = { quoting = false },
            onConfirm = { snippet ->
                quoting = false
                if (fromEntrySheet) model.openEntry = null
                model.startReply(card, snippet)
            },
        )
    }
    if (organizingSticker && cardSticker != null) {
        OrganizeStickerDialog(
            sticker = cardSticker,
            onDismiss = { organizingSticker = false },
        )
    }
}

@Composable
private fun EntryMenuItem(
    label: String,
    icon: ImageVector,
    color: Color? = null,
    maxLines: Int = Int.MAX_VALUE,
    trailingIcon: (@Composable () -> Unit)? = null,
    onClick: () -> Unit,
) {
    if (LocalCompactLayout.current) {
        DropdownMenuItem(
            text = { Text(label, color = color ?: Theme.text, maxLines = maxLines, overflow = TextOverflow.Ellipsis) },
            leadingIcon = { Icon(icon, null, Modifier.size(EntryMenuIconSize), tint = color ?: Theme.muted) },
            trailingIcon = trailingIcon,
            onClick = onClick,
        )
    } else {
        // Compact desktop/tablet menu rows keep More…, Archive, and Move to Trash visible above the fold on 800dp landscape screens.
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 34.dp)
                .clickable(onClick = onClick)
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(icon, null, Modifier.size(18.dp), tint = color ?: Theme.muted)
            Text(label, Modifier.weight(1f), color = color ?: Theme.text, fontSize = 14.sp, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
            if (trailingIcon != null) trailingIcon()
        }
    }
}

@Composable
private fun EntryMenuBackHeader(title: String, onClick: () -> Unit) {
    if (LocalCompactLayout.current) {
        DropdownMenuItem(
            text = { Text(title, fontWeight = FontWeight.SemiBold, color = Theme.muted) },
            leadingIcon = { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back", Modifier.size(EntryMenuIconSize), tint = Theme.muted) },
            onClick = onClick,
        )
    } else {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 34.dp)
                .clickable(onClick = onClick)
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back", Modifier.size(18.dp), tint = Theme.muted)
            Text(title, fontWeight = FontWeight.SemiBold, color = Theme.muted, fontSize = 14.sp)
        }
    }
    HorizontalDivider()
}

@Composable
private fun EntryMenuContent(
    card: Card,
    cardSticker: FavoriteSticker?,
    quoteText: String,
    forwardTargets: List<Vault>,
    fromEntrySheet: Boolean,
    submenu: EntryMenuSub?,
    onSubmenuChange: (EntryMenuSub?) -> Unit,
    onDismiss: () -> Unit,
    onRevealHidden: () -> Unit,
    onPick: () -> Unit,
    onForward: () -> Unit,
    onQuote: () -> Unit,
    onOrganizeSticker: () -> Unit,
) {
    val model = LocalModel.current
    val context = LocalContext.current
    val edit = model.canEdit(card)
    val stack = model.index.stackOf[card.id]
    val hasHiddenWords = remember(card.id, card.updatedAt) {
        Doc.previewLines(card.content, hidden = Doc.Hidden.mark).joinToString("").contains(Doc.HIDE_OPEN)
    }

    // Almost every item closes the menu before it acts; the few that open a submenu use EntryMenuItem directly.
    @Composable
    fun Item(
        label: String,
        icon: ImageVector,
        color: Color? = null,
        maxLines: Int = Int.MAX_VALUE,
        trailingIcon: (@Composable () -> Unit)? = null,
        action: () -> Unit,
    ) = EntryMenuItem(label, icon, color = color, maxLines = maxLines, trailingIcon = trailingIcon) {
        onDismiss()
        action()
    }

    // Only the More and Stack submenus need these, so the scan over every live card waits until one is open.
    fun stackTargets(): List<Card> =
        if (!card.isStack && !card.deleted && !model.viewOnly) {
            model.index.live.filter { it.isStack && !it.archived && it.id != stack && model.canEdit(it) }
        } else emptyList()

    if (submenu == EntryMenuSub.Stack) {
        EntryMenuBackHeader("Add to stack") { onSubmenuChange(EntryMenuSub.More) }
        for (target in stackTargets()) {
            Item(target.displayTitle, Icons.Outlined.Layers, maxLines = 1) {
                val stacks = model.index.live.filter { it.isStack }
                val plan = stackPlan(listOf(card.id), target, stacks)
                val group = model.repo.action()
                model.perform { repo ->
                    for ((stackId, list) in plan) repo.update(stackId, group) { it.withStack(list) }
                }
                model.say("Added to “${target.displayTitle}”", undoable = true)
            }
        }
        return
    }
    if (card.deleted) {
        if (model.canWrite(card)) Item("Restore", Icons.Outlined.RestoreFromTrash) { model.perform { it.setDeleted(card.id, false) }; model.say("Restored") }
        Item("Copy", Icons.Outlined.ContentCopy) { copyEntry(context, model, card) }
        return
    }
    if (card.viewOnce) {
        if (model.canManage(card) && !card.deleted) {
            Item("Delete", Icons.Outlined.Delete, color = Theme.alert) { model.scrubAndDeleteCard(card.id) }
        }
        return
    }
    if (card.isService) {
        Item("Copy", Icons.Outlined.ContentCopy) { copyEntry(context, model, card) }
        if (model.canWrite(card) && !model.viewOnly) {
            Item(if (card.archived) "Unarchive" else "Archive", if (card.archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive) {
                model.archive(listOf(card.id), !card.archived)
            }
            Item("Move to Trash", Icons.Outlined.Delete, color = Theme.alert) { model.trash(listOf(card.id)) }
        }
        return
    }

    val vaultForCard = model.vault(card.vaultId)
    val isOwnCard = SpacePresence.isOwnAuthor(card.author?.id, model.accountId, vaultForCard)
    val trRev = Translations.revision
    val trPieces = remember(card.id, card.updatedAt, model.index) {
        TranslationCore.extractCardTranslationPieces(card, model.index.titleOf)
    }
    val spaceTrCfg = remember(card.vaultId, trRev) { Translations.configFor(card.vaultId) }
    val resolvedTr = remember(card.id, card.updatedAt, trRev, trPieces, spaceTrCfg, isOwnCard) {
        if (trPieces != null) {
            TranslationCore.resolveBubbleTranslation(
                sentTranslation = card.sentTranslation,
                pieces = trPieces,
                translation = Translations.savedOf(card.id),
                autoOn = spaceTrCfg.enabled,
                targetTo = if (spaceTrCfg.enabled) spaceTrCfg.to else null,
                mode = if (spaceTrCfg.enabled) spaceTrCfg.mode else null,
                skipLangs = Translations.skipLangs,
                mine = isOwnCard,
            )
        } else {
            ResolvedBubbleTranslation(null, null, null, null, false, false, true)
        }
    }
    val isTranslated = resolvedTr.done != null
    val entryPlace = model.placeOf(card)

    fun setTranslationShown(show: Boolean) {
        val pieces = trPieces ?: return
        val saved = Translations.savedOf(card.id)
        val source = pieces.joinToString("\n")
        if (saved != null && saved.source == source) {
            Translations.show(card.id, show, manual = true)
        } else {
            val active = resolvedTr.done ?: resolvedTr.kept ?: return
            Translations.seedLocal(
                cardId = card.id,
                source = source,
                pieces = active.pieces,
                from = active.from,
                to = active.to,
                shown = show,
                auto = false,
                via = active.via,
                keep = false,
            )
        }
    }

    if (submenu == EntryMenuSub.More) {
        EntryMenuBackHeader("More") { onSubmenuChange(null) }
        val targetStacks = stackTargets()
        val showQuote = !model.viewOnly && !card.archived && quoteText.isNotEmpty()
        val hasOrganize = showQuote || edit || model.canManage(card) || targetStacks.isNotEmpty() || (stack != null && edit)
        if (showQuote) Item("Reply to selection…", Icons.Outlined.FormatQuote) { onQuote() }
        if (edit) {
            Item(
                if (card.type == CardType.todo) "Make it a note" else "Make it a todo",
                if (card.type == CardType.todo) Icons.Outlined.Description else Icons.Outlined.CheckBox,
            ) {
                model.perform { it.retype(card.id, if (card.type == CardType.todo) CardType.note else CardType.todo) }
            }
        }
        if (model.canManage(card)) Item("Spaces…", Icons.Outlined.Folder) { model.panel = EntryPanel.Vaults(card.id) }
        if (targetStacks.isNotEmpty()) {
            EntryMenuItem("Add to stack…", Icons.Outlined.Layers) { onSubmenuChange(EntryMenuSub.Stack) }
        }
        if (stack != null && edit) {
            Item("Take out of the stack", Icons.Outlined.Layers) {
                model.update(stack) { s -> s.withStack(s.stack.orEmpty().filter { x -> x != card.id }) }
            }
        }
        if (edit) Item(if (card.location == null) "Add location…" else "Location…", Icons.Outlined.LocationOn) { model.panel = EntryPanel.Place(card.id) }
        if (entryPlace != null) {
            if (hasOrganize) HorizontalDivider()
            LocationItems(entryPlace.first, card.id, entryPlace.second, close = onDismiss)
        }
        if (hasOrganize || entryPlace != null) HorizontalDivider()
        if (!isTranslated && trPieces != null) {
            val hidden = resolvedTr.kept
            if (hidden != null) {
                Item("Show in ${TranslationCore.languageName(hidden.to)}", Icons.Outlined.Translate) { setTranslationShown(true) }
            } else {
                Item("Translate", Icons.Outlined.Translate) {
                    Translations.translate(card, model, explicitTo = if (spaceTrCfg.enabled) spaceTrCfg.to else null)
                }
            }
        }
        if (!spaceTrCfg.enabled && trPieces != null) {
            Item("Translate whole space", Icons.Outlined.Translate) {
                Translations.updateSpaceConfig(card.vaultId) { it.copy(enabled = true) }
            }
        }
        if (model.canManage(card)) Item("Share…", Icons.Outlined.Share) { model.panel = EntryPanel.Share(card.id) }
        Item("Copy link", Icons.Outlined.Link) { copyEntryLink(context, model, card) }
        if (!card.template && card.isEntry && edit && model.isFeatureEnabled(FeatureFlags.TEMPLATES) &&
            model.vault(card.vaultId)?.isWritableTarget(model.lockedVaults) == true
        ) {
            Item("Save as template", Icons.Outlined.BookmarkBorder) { model.saveAsTemplate(card) }
        }
        if (model.canWrite(card) && !model.viewOnly) {
            Item(
                "View only",
                Icons.Outlined.Visibility,
                trailingIcon = { Switch(card.viewOnly, null) },
            ) { model.update(card.id) { c -> c.withViewOnly(!card.viewOnly) } }
        }
        return
    }

    val presence = LocalSpacePresence.current
    val seenByLabel = if (presence != null && presence.shareRead && isOwnCard) {
        SpacePresence.formatSeenBy(SpacePresence.seenByForEntry(card.createdAt, presence.members))
    } else ""
    if (seenByLabel.isNotEmpty()) {
        DropdownMenuItem(
            text = { Text(seenByLabel, fontSize = 12.sp, color = Theme.muted) },
            onClick = {},
            enabled = false,
        )
        HorizontalDivider()
    }
    // Group 1: everyday actions (+ contextual items only when relevant).
    if (!fromEntrySheet) Item(if (edit) "Edit" else "Open", Icons.Outlined.Edit) { model.openEntry = card.id }
    if (!model.viewOnly && !card.archived) {
        Item("Reply", Icons.AutoMirrored.Outlined.Reply) {
            model.startReply(card)
            if (fromEntrySheet) model.openEntry = null
        }
    }
    if (!model.viewOnly && forwardTargets.isNotEmpty()) {
        Item("Forward to…", Icons.AutoMirrored.Outlined.Forward) { onForward() }
    }
    if (!model.viewOnly && !card.archived && !card.template && !card.isService) {
        val remList = model.entryReminders.remindersForCard(card.id)
        val activeRem = remList.firstOrNull { it.userId == model.accountId && it.scope == "me" } ?: remList.firstOrNull()
        val remLabel = if (activeRem != null) "Reminder · ${EntryReminders.formatReminderTime(activeRem.remindAt)}" else "Remind…"
        Item(remLabel, Icons.Outlined.Notifications) { model.panel = EntryPanel.Remind(card.id) }
    }
    val canScheduleLater = EntryReminders.canScheduleExistingCard(
        card = card,
        vault = vaultForCard,
        lockedVaults = model.lockedVaults,
        canManage = model.canManage(card),
        viewOnly = model.viewOnly,
    )
    if (canScheduleLater) {
        Item("Schedule for later…", Icons.Outlined.Schedule) { model.panel = EntryPanel.ScheduleExisting(card.id) }
    }
    if (model.canPin(card) && !card.archived && !card.template) {
        val pinning = card.pinnedAt == null
        Item(if (pinning) "Pin" else "Unpin", Icons.Outlined.PushPin) { model.togglePin(card, pinning) }
    }
    if (!fromEntrySheet) Item("Select", Icons.Outlined.CheckCircle) { onPick() }
    if (card.template && !model.viewOnly) Item("Use this template", Icons.Outlined.AutoAwesome) { model.startFrom(card) }
    resolvedTr.done?.let { done ->
        val from = done.from.takeIf { it.isNotBlank() && it != "und" }?.let { TranslationCore.languageName(it) }
        val engine = translationEngineLabel(done.via, deviceLabel = "Android (on-device)")
        val detail = listOfNotNull(from, engine).joinToString(" · ")
        Item(if (detail.isNotEmpty()) "Show original ($detail)" else "Show original", Icons.Outlined.Translate) { setTranslationShown(false) }
        if (edit) {
            Item("Save translation as page", Icons.Outlined.Description) {
                val doc = Doc.fromText(done.pieces.filter { it.isNotBlank() }.joinToString("\n"))
                model.update(card.id) { c -> c.withMorePages(c.morePages.filter { p -> !Doc.isBlank(p) } + doc) }
                model.say("Saved as page ${card.turnPages.size + 2}", undoable = true)
            }
        }
        if (!spaceTrCfg.enabled) {
            Item("Translate whole space", Icons.Outlined.Translate) {
                Translations.updateSpaceConfig(card.vaultId) { it.copy(enabled = true) }
            }
        }
    }
    if (hasHiddenWords) {
        Item("Show hidden words", Icons.Outlined.Visibility) { onRevealHidden() }
    }
    if (cardSticker != null) {
        val isFavSticker = Stickers.isFavorite(model.favoriteStickers, cardSticker.id, cardSticker.sourceId)
        Item(if (isFavSticker) "Remove from favorite stickers" else "Add to favorite stickers", Icons.Outlined.StarBorder) {
            val (next, added) = Stickers.toggleFavorite(model.favoriteStickers, cardSticker)
            model.saveFavoriteStickers(next)
            model.say(if (added) "Added to favorite stickers" else "Removed from favorite stickers")
        }
        Item("Organize sticker…", Icons.Outlined.Folder) { onOrganizeSticker() }
    }
    // Group 2: quick organize (Tags, Due date on todos, Color swatches).
    if (edit) {
        HorizontalDivider()
        Item("Tags…", Icons.AutoMirrored.Outlined.Label) { model.panel = EntryPanel.Tags(card.id) }
        if (card.type == CardType.todo) Item("Due date…", Icons.Outlined.CalendarToday) { model.panel = EntryPanel.Due(card.id) }
        Text("Color", Modifier.padding(horizontal = 16.dp, vertical = 4.dp), fontSize = 12.sp, color = Theme.muted)
        Swatches(card.color) { c -> onDismiss(); model.update(card.id) { it.withColor(c) } }
        Spacer(Modifier.height(6.dp))
    }
    // Group 3: secondary actions under More….
    HorizontalDivider()
    EntryMenuItem("More…", Icons.Outlined.MoreHoriz) { onSubmenuChange(EntryMenuSub.More) }
    // Group 4: lifecycle actions.
    if (model.canManage(card)) {
        HorizontalDivider()
        Item(if (card.archived) "Unarchive" else "Archive", if (card.archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive) {
            model.archive(listOf(card.id), !card.archived)
        }
        val canDelTg = TelegramLiveService.currentUser != null &&
            TelegramMediaOut.canDeleteInTelegram(card, vaultForCard, model.accountId)
        Item("Move to Trash", Icons.Outlined.Delete, color = Theme.alert) {
            model.trash(listOf(card.id)); if (fromEntrySheet) model.openEntry = null
        }
        if (canDelTg) {
            Item("Remove here only", Icons.Outlined.Delete, color = Theme.alert) {
                model.trash(listOf(card.id), keepInTelegram = true); if (fromEntrySheet) model.openEntry = null
            }
        }
    }
}

/** Picks the space to forward or save to: the latest pinned first, by folder where there are any, and by name when there are 8 or more. */
@Composable
fun ForwardSpaceDialog(
    cards: List<Card>,
    destinations: List<dev.notesapp.core.Vault>,
    onDismiss: () -> Unit,
    titleOverride: String? = null,
    onSelect: (dev.notesapp.core.Vault) -> Unit,
) {
    val model = LocalModel.current
    var query by remember { mutableStateOf("") }
    var picked by remember { mutableStateOf(FolderTab.ALL) }
    val tabs = SpacePicker.tabs(destinations, model.chatFolders)
    val folder = picked.takeIf { id -> tabs.any { it.id == id } } ?: FolderTab.ALL
    val shown = SpacePicker.shown(destinations, folder, model.chatFolders, query)
    val singleVaultId = if (cards.size == 1) cards[0].vaultId else null
    val title = titleOverride ?: if (cards.size == 1) "Forward to" else "Forward ${cards.size} entries to"
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (destinations.size >= 8) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = { Text("Find a space…") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (tabs.size > 1) {
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (tab in tabs) FeedSmallChip("${tab.label} ${tab.count}", tab.id == folder) { picked = tab.id }
                    }
                }
                LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 360.dp)) {
                    items(shown, key = { it.id }) { dest ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { onSelect(dest) }
                                .padding(horizontal = 4.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            val icon = when {
                                dest.isPrivate -> Icons.Outlined.Lock
                                dest.isChatSpace -> Icons.Outlined.ChatBubbleOutline
                                else -> Icons.Outlined.Inbox
                            }
                            Box(Modifier.clearAndSetSemantics {}) { SpaceAvatar(dest, icon, 32.dp) }
                            Column(Modifier.weight(1f)) {
                                Text(dest.name, color = Theme.text, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(SpacePicker.about(dest), color = Theme.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            if (dest.id == singleVaultId) Text("Here", fontSize = 12.sp, color = Theme.muted)
                        }
                    }
                    if (shown.isEmpty()) {
                        item {
                            Text("No matching spaces", Modifier.padding(vertical = 8.dp), fontSize = 13.sp, color = Theme.muted)
                            if (folder != FolderTab.ALL || query.isNotBlank()) TextButton(onClick = { query = ""; picked = FolderTab.ALL }) { Text("Show every space") }
                        }
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** Dialog to select or trim an excerpt from an entry when replying to a specific passage. */
@Composable
private fun ReplyQuoteDialog(
    initialText: String,
    onDismiss: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    var excerpt by remember(initialText) { mutableStateOf(initialText.take(240)) }
    val lines = remember(initialText) { initialText.lines().map { it.trim() }.filter { it.isNotEmpty() } }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Reply to selection", fontSize = 18.sp, fontWeight = FontWeight.SemiBold) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Edit or tap a line below to quote part of this entry:", fontSize = 13.sp, color = Theme.muted)
                OutlinedTextField(
                    value = excerpt,
                    onValueChange = { excerpt = it.take(240) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 72.dp, max = 140.dp),
                    placeholder = { Text("Quoted passage") },
                )
                if (lines.size > 1) {
                    Column(Modifier.heightIn(max = 140.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        for (line in lines.take(8)) {
                            Text(
                                line,
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(Theme.sunken)
                                    .clickable { excerpt = line.take(240) }
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                fontSize = 12.5.sp,
                                color = Theme.text,
                                maxLines = 2,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(excerpt) },
                enabled = excerpt.trim().isNotEmpty(),
            ) { Text("Quote & Reply") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/**
 * An entry as the device's copy style says, as on the web: rich text (formatted for apps like Gmail, with the
 * Markdown as its plain text, so it pastes back whole), Markdown, or just its words. Entries with formatting show
 * a post-copy chip to switch styles; plain words alone just copy with a toast.
 */
private fun copyEntry(context: Context, model: AppModel, card: Card) = copyEntries(context, model, listOf(card))

/** Copies the direct `/journal/<id>` link to an entry with clear access-scope feedback. */
private fun copyEntryLink(context: Context, model: AppModel, card: Card) {
    val url = model.api.entryLink(card.id)
    val clip = ClipData.newPlainText("Entry link", url)
    (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(clip)
    val vault = model.vault(card.vaultId)
    val scopeMsg = when {
        vault != null && (vault.members ?: 1) > 1 -> "Link copied — people in “${vault.name}” can open it"
        vault != null -> "Link copied — only you can open it"
        else -> "Link copied"
    }
    model.say(scopeMsg)
}

/** Several entries at once, oldest first, as the device's copy style says, offering a format-switch chip when formatted. */
fun copyEntries(context: Context, model: AppModel, rawCards: List<Card>) {
    val cards = rawCards.filterNot { it.viewOnce }
    if (cards.isEmpty()) return
    val label = if (cards.size == 1) "Entry" else "Entries"
    val markdown = Markdown.entries(cards, model.index)
    val plain = cards.joinToString("\n\n") { Markdown.words(it, model.index) }
    val html = markdownHtml(markdown)
    if (!hasCopyFormatChoice(markdown, plain)) {
        writeEntryClip(context, label, CopyStyle.plain, markdown, plain, html)
        model.say(if (cards.size == 1) "Copied" else "Copied ${cards.size}")
        return
    }
    val style = CopyStyle.chosen
    writeEntryClip(context, label, style, markdown, plain, html)
    model.toast = null
    model.copyOffer = CopyOffer(label = label, count = cards.size, style = style, markdown = markdown, plain = plain, html = html)
}

/** Markdown as simple HTML, for apps that paste formatted text: bold, italics, links and lines. */
private fun markdownHtml(md: String): String {
    fun esc(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
    return md.lines().joinToString("<br>") { line ->
        esc(line)
            .replace(Regex("\\*\\*(.+?)\\*\\*"), "<b>$1</b>")
            .replace(Regex("(?<![*\\w])\\*(?!\\s)(.+?)\\*"), "<i>$1</i>")
            .replace(Regex("\\[([^\\]]+)]\\((https?://[^\\s)\"]+)\\)"), "<a href=\"$2\">$1</a>")
    }
}

/** One entry's own preview style; what it leaves out follows the device's setting. */
private fun setPreview(model: AppModel, card: Card, key: String, value: String) = model.update(card.id) { c ->
    var preview = c.payload["preview"].obj ?: JsonObject(emptyMap())
    preview = if (value.isEmpty()) preview.with(key, null) else preview.with(key, j(value))
    c.with("preview", if (preview.isEmpty()) null else preview)
}

/** A copy under Templates, to start new entries from; the entry stays where it is. */
private fun AppModel.saveAsTemplate(source: Card) {
    val targetVault = vault(source.vaultId)
    if (targetVault == null || !targetVault.isWritableTarget(lockedVaults)) {
        say("You can't save templates in this space.")
        return
    }
    perform { repo ->
        var extra = jobj("template" to j(true))
        source.color?.let { extra = extra.with("color", j(it.name)) }
        repo.createEntry(source.type == CardType.todo, title = source.title, content = source.content, pages = source.turnPages, tags = source.tags, vaultId = source.vaultId, extra = extra)
    }
    say("Saved as a template", undoable = true)
}

/** A new entry from a template: its words with the date filled in and its checklists unticked. */
fun AppModel.startFrom(template: Card) {
    if (viewOnly || template.deleted) return
    val targetVault = vault(template.vaultId)
    if (targetVault == null || !targetVault.isWritableTarget(lockedVaults)) {
        say(if (targetVault != null && targetVault.id in lockedVaults) "Unlock the space first." else "You can't post in this space.")
        return
    }
    val fields = template.fromTemplate(today)
    perform { repo ->
        val tags = fields["tags"].arr?.mapNotNull { it.str } ?: emptyList()
        val pages = fields["pages"].arr.orEmpty()
        var extra = jobj("author" to authorFor(template.vaultId)?.json)
        fields["color"]?.let { extra = extra.with("color", it) }
        fields["preview"]?.let { extra = extra.with("preview", it) }
        val card = repo.createEntry(fields["type"].str == "todo", title = fields["title"].str ?: "", content = fields["content"] ?: Doc.empty, pages = pages, tags = tags, vaultId = template.vaultId, extra = extra)
        openEntry = card.id
    }
}

/** The panels an entry's menu opens: its tags, due date, vaults, sharing and history. */
@Composable
fun EntryPanelView(panel: EntryPanel, dismiss: () -> Unit) {
    val model = LocalModel.current
    // Its own bar and buttons, as it's saved or not.
    if (panel is EntryPanel.Place) {
        PlacePicker("written", model.card(panel.id)?.location?.place, dismiss) { place ->
            model.update(panel.id) { it.withLocation(place?.let { p -> dev.notesapp.core.CardLocation(p.lat, p.lng) }) }
            model.say(if (place == null) "Location removed" else "Location saved", undoable = true)
        }
        return
    }
    if (panel is EntryPanel.Remind) {
        val card = model.card(panel.id)
        if (model.viewOnly || card == null || card.deleted || card.vaultId in model.lockedVaults) {
            LaunchedEffect(panel.id, model.viewOnly, card == null) { dismiss() }
            return
        }
        val vault = model.vault(card.vaultId)
        val canRemindEveryone = dev.notesapp.core.EntryReminders.canRemindEveryone(vault)
        val isEncrypted = vault?.isEncrypted == true
        val remList = model.entryReminders.remindersForCard(card.id)
        val active = remList.firstOrNull { it.id == panel.reminder } ?: remList.firstOrNull { it.userId == model.accountId && it.scope == "me" } ?: remList.firstOrNull()
        val editable = active?.takeIf {
            dev.notesapp.core.EntryReminders.canEditReminder(it, model.accountId, vault, model.viewOnly)
        }
        val cardLabel = card.displayTitle
        ReminderDialog(
            title = if (editable != null) "Edit reminder" else "Remind me",
            subtitle = cardLabel.ifBlank { null },
            mode = "remind",
            initialAt = editable?.remindAt,
            initialScope = editable?.scope ?: "me",
            canRemindEveryone = canRemindEveryone,
            onDismiss = dismiss,
            onPick = { pick ->
                if (editable != null && (editable.scope == pick.scope || editable.userId == model.accountId)) {
                    model.entryReminders.rescheduleReminder(editable.id, remindAt = pick.at, scope = pick.scope)
                } else {
                    model.entryReminders.setReminder(
                        cardId = card.id,
                        vaultId = card.vaultId,
                        remindAt = pick.at,
                        scope = pick.scope,
                        title = if (isEncrypted) "" else cardLabel,
                    )
                }
                Reminders.saySet(
                    if (pick.scope == "everyone") "Reminder set for everyone · ${dev.notesapp.core.EntryReminders.formatReminderTime(pick.at)}"
                    else "Reminder set · ${dev.notesapp.core.EntryReminders.formatReminderTime(pick.at)}",
                    model,
                )
                dismiss()
            },
            onClear = editable?.let { ed ->
                {
                    model.entryReminders.deleteReminder(ed.id)
                    model.say("Reminder cleared")
                    dismiss()
                }
            },
        )
        return
    }
    if (panel is EntryPanel.ScheduleExisting) {
        val card = model.card(panel.id)
        val vault = card?.let { model.vault(it.vaultId) }
        val allowed = card != null && dev.notesapp.core.EntryReminders.canScheduleExistingCard(
            card = card,
            vault = vault,
            lockedVaults = model.lockedVaults,
            canManage = model.canManage(card),
            viewOnly = model.viewOnly,
        )
        if (card == null || !allowed) {
            LaunchedEffect(panel.id, allowed) { dismiss() }
            return
        }
        val canRemindEveryone = dev.notesapp.core.EntryReminders.canRemindEveryone(vault)
        ReminderDialog(
            title = "Schedule for later",
            subtitle = card.displayTitle.ifBlank { null },
            note = "Moves this entry out of the stream until the scheduled time.",
            mode = "schedule",
            canRemindEveryone = canRemindEveryone,
            submitLabel = "Schedule",
            onDismiss = dismiss,
            onPick = { pick ->
                model.entryReminders.scheduleExistingEntry(card, pick.at, pick.remind, pick.scope)
                if (model.openEntry == card.id) model.openEntry = null
                dismiss()
            },
        )
        return
    }
    val title = when (panel) {
        is EntryPanel.Tags -> "Tags"
        is EntryPanel.Due -> "Due date"
        is EntryPanel.Place -> "Location"
        is EntryPanel.Vaults -> "Spaces"
        is EntryPanel.Share -> "Share “${model.card(panel.id)?.displayTitle ?: ""}”"
        is EntryPanel.History -> "History"
        is EntryPanel.Remind -> "Remind"
        is EntryPanel.ScheduleExisting -> "Schedule for later"
    }
    FullScreen(title, dismiss) {
        when (panel) {
            is EntryPanel.Tags -> TagPicker(panel.id)
            is EntryPanel.Due -> DuePicker(panel.id)
            is EntryPanel.Place -> {}
            is EntryPanel.Vaults -> VaultPicker(panel.id)
            is EntryPanel.Share -> SharePanel(panel.id)
            is EntryPanel.History -> EntryHistory(panel.id, dismiss)
            is EntryPanel.Remind -> {}
            is EntryPanel.ScheduleExisting -> {}
        }
    }
}

@Composable
internal fun CheckRow(label: String, checked: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .toggleable(value = checked, enabled = enabled, role = Role.Checkbox, onValueChange = { onClick() })
            .padding(horizontal = 20.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), color = if (enabled) Theme.text else Theme.muted)
        if (checked) Icon(Icons.Outlined.Check, null, tint = Theme.accent)
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, Modifier.padding(start = 20.dp, top = 18.dp, bottom = 4.dp), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
}

/** Picks an entry's tags: those offered in its vault, a group's tags by its rule, and a new one typed in. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TagPicker(id: String) {
    val model = LocalModel.current
    val card = model.card(id) ?: return
    val edit = model.canEdit(card)
    var query by remember(id) { mutableStateOf("") }
    val groups = model.index.tagGroups
    val offered = remember(model.index.tags, card.vaultId, model.sharedInto) {
        tagsFor(model.index.tags, card.vaultId, model.sharedInto)
    }
    val applied = remember(card.tags, groups, model.index) {
        model.index.resolveTags(groups.order(card.tags))
    }
    val appliedIds = remember(card.tags) { card.tags.toHashSet() }
    val shown = remember(offered, query) {
        if (query.isEmpty()) offered else offered.filter { it.title.contains(query, ignoreCase = true) }
    }
    val shownIds = remember(shown) { shown.mapTo(HashSet(shown.size)) { it.id } }
    fun change(transform: (List<String>) -> List<String>) =
        model.update(id) { c -> if (model.canEdit(c)) c.withTags(transform(c.tags)) else c }
    fun removeTag(tagId: String) = change { tags -> tags.filterNot { it == tagId } }
    fun toggleTag(tagId: String) = change { tags -> if (tagId in tags) tags.filterNot { it == tagId } else tags + tagId }
    fun make() {
        if (!edit) return
        val name = query.trim().replace("#", "")
        if (name.isEmpty()) return
        val existing = tagNamed(name, model.index.tags, card.vaultId, model.sharedInto)
        if (existing != null) change { groups.with(it, existing.id) }
        else model.perform { repo ->
            val group = repo.action()
            val tag = repo.createTag(title = name, vaultId = card.vaultId, group = group)
            repo.update(id, group) { c -> if (model.canEdit(c)) c.withTags(c.tags + tag.id) else c }
        }
        query = ""
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        if (applied.isNotEmpty()) {
            FlowRow(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (tag in applied) {
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(50))
                            .background(Theme.accentSoft)
                            .clickable(enabled = edit) { removeTag(tag.id) }
                            .padding(start = 10.dp, end = if (edit) 6.dp else 10.dp, top = 4.dp, bottom = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(tag.displayTitle, fontSize = 13.sp, color = Theme.accent, fontWeight = FontWeight.Medium)
                        if (edit) Icon(Icons.Outlined.Close, "Remove ${tag.displayTitle}", Modifier.size(14.dp), tint = Theme.accent)
                    }
                }
            }
        }
        Box(Modifier.padding(horizontal = 4.dp)) {
            PageSearchField(query, { query = it }) { query = "" }
        }
        if (edit && query.isNotBlank() && tagNamed(query, offered, card.vaultId, model.sharedInto) == null && !groups.isGroupName(query)) {
            Text("Make “${query.trim()}”", Modifier.fillMaxWidth().clickable { make() }.padding(horizontal = 20.dp, vertical = 13.dp), color = Theme.accent, fontWeight = FontWeight.SemiBold)
        }
        for (group in groups.groups) {
            val members = group.members.filter { it.id in shownIds }
            if (members.isEmpty()) continue
            SectionTitle(group.title + if (group.choosesOne) " (one)" else "")
            for (tag in members) CheckRow(tag.displayTitle, tag.id in appliedIds, enabled = edit) {
                change { tags -> group.pick(tags, if (tag.id in tags && group.choosesOne) null else tag.id) }
            }
        }
        SectionTitle("Tags")
        for (tag in shown.filter { groups.groupOf[it.id] == null }) {
            CheckRow(tag.displayTitle, tag.id in appliedIds, enabled = edit) {
                toggleTag(tag.id)
            }
        }
    }
}

@Composable
fun SwitchRow(label: String, on: Boolean, enabled: Boolean = true, set: (Boolean) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .toggleable(value = on, enabled = enabled, role = Role.Switch, onValueChange = set)
            .padding(horizontal = 20.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), color = Theme.text)
        Switch(on, null, enabled = enabled)
    }
}

/** A todo's due date, time, start, repeat and Waiting. */
@Composable
private fun DuePicker(id: String) {
    val model = LocalModel.current
    val context = LocalContext.current
    val card = model.card(id) ?: return
    var picking by remember { mutableStateOf<String?>(null) }
    fun set(change: (Card) -> Card) = model.update(id, change = change)
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        SwitchRow("Due date", card.due != null) { on ->
            // Taking the date off takes the time and repeat with it.
            set { c -> if (on) c.withDue(model.today) else c.withDue(null).with("dueTime", null).with("repeat", null) }
        }
        val due = card.due
        if (due != null) {
            Row(Modifier.fillMaxWidth().clickable { picking = "due" }.padding(horizontal = 20.dp, vertical = 13.dp)) {
                Text("Due", Modifier.weight(1f), color = Theme.text)
                Text(DateKey.relativeDay(due, model.today), color = Theme.accent, fontWeight = FontWeight.SemiBold)
            }
            Row(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((label, days) in listOf("Today" to 0, "Tomorrow" to 1, "Next week" to 7)) OutlinedButton(onClick = { set { it.withDue(DateKey.adding(days, model.today)) } }) { Text(label) }
            }
            SwitchRow("At a time", card.dueTime != null) { on -> set { it.withDueTime(if (on) "09:00" else null) } }
            card.dueTime?.let { time ->
                Row(Modifier.fillMaxWidth().clickable {
                    showTimeKeyPicker(context, time) { hhmm -> set { c -> c.withDueTime(hhmm) } }
                }.padding(horizontal = 20.dp, vertical = 13.dp)) {
                    Text("Time", Modifier.weight(1f), color = Theme.text)
                    Text(TimeKey.format(time), color = Theme.accent, fontWeight = FontWeight.SemiBold)
                }
            }
            ChoiceRow("Repeat", card.repeat?.label ?: "Never", inset = 20.dp) { close ->
                MenuCheck("Never", card.repeat == null) { close(); set { it.withRepeat(null).with("repeat", null) } }
                val choices = repeatChoices + listOfNotNull(card.repeat?.takeIf { it !in repeatChoices })
                for (r in choices) MenuCheck(r.label, card.repeat == r) { close(); set { it.withRepeat(r) } }
            }
            SwitchRow("Starts on a day", card.start != null) { on -> set { it.withStart(if (on) minOf(due, model.today) else null) } }
            card.start?.let { start ->
                Row(Modifier.fillMaxWidth().clickable { picking = "start" }.padding(horizontal = 20.dp, vertical = 13.dp)) {
                    Text("Start", Modifier.weight(1f), color = Theme.text)
                    Text(DateKey.relativeDay(start, model.today), color = Theme.accent, fontWeight = FontWeight.SemiBold)
                }
            }
        }
        HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Theme.line)
        SwitchRow("Waiting on someone or something", card.waiting) { on -> set { it.withWaiting(on) } }
    }
    picking?.let { which ->
        DayPicker(if (which == "due") card.due else card.start, { picking = null }) { day ->
            set { c -> if (which == "due") c.withDue(day) else c.withStart(c.due?.let { minOf(it, day) } ?: day) }
        }
    }
}


/** One day picked from a month. */
@Composable
private fun DayPicker(day: String?, dismiss: () -> Unit, pick: (String) -> Unit) {
    var month by remember { mutableStateOf(DateKey.monthKey(day ?: DateKey.today())) }
    Sheet(dismiss) {
        Column(Modifier.padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            MonthHeader(month) { month = it }
            MonthGrid(month, emptySet(), day?.let { it..it }) { pick(it); dismiss() }
        }
    }
}

/** Which vaults an entry is in: it lives in one, and can be shared into others. */
@Composable
private fun VaultPicker(id: String) {
    val model = LocalModel.current
    val card = model.card(id) ?: return
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        SectionTitle("Lives in")
        for (vault in model.shownVaults.filter { it.id == card.vaultId || (!it.isFeedSpace && !it.isWithheld && it.canPost) }) {
            val isLocked = vault.id in model.lockedVaults
            val label = vault.resolveLockedDisplay(isLocked).name
            CheckRow(label, card.vaultId == vault.id, enabled = !isLocked) {
                val fromVault = model.vault(card.vaultId)
                val needsReseal = fromVault?.isEncrypted != vault.isEncrypted
                model.perform {
                    it.move(id, vault.id)
                    if (needsReseal) {
                        model.refresh()
                        runCatching { VaultEncryption(model).reseal(vault.id, seal = vault.isEncrypted) }
                    }
                }
            }
        }
        val shared = model.sharedInto[card.id]?.filter { vid ->
            val v = model.vault(vid)
            !(v?.hidden == true && vid in model.lockedVaults)
        }
        if (!shared.isNullOrEmpty()) {
            SectionTitle("Also in")
            for (vid in shared) {
                val v = model.vault(vid)
                val text = if (v != null) v.resolveLockedDisplay(vid in model.lockedVaults).name else vid
                Text(text, Modifier.padding(horizontal = 20.dp, vertical = 13.dp), color = Theme.text)
            }
        }
    }
}
