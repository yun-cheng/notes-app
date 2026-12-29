package dev.notesapp.app

import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.Add
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.CloudSync
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.automirrored.outlined.Label
import androidx.compose.material.icons.automirrored.outlined.ViewSidebar
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.RssFeed
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Timeline
import androidx.compose.material.icons.outlined.ViewKanban
import androidx.compose.material.icons.outlined.WbSunny
import androidx.compose.ui.focus.focusRequester
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.AppPause
import dev.notesapp.core.Account
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.isWritableTarget
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

@Composable
fun Root() {
    val model = LocalModel.current
    val rootKeys = Modifier.onKeyEvent { ev ->
        if (ev.type != KeyEventType.KeyDown || model.phase != AppModel.Phase.signedIn || model.addingAccount) return@onKeyEvent false
        val native = ev.nativeKeyEvent
        val shortcut = classifyGlobalShortcut(
            native.keyCode,
            native.isCtrlPressed || native.isMetaPressed,
            native.isShiftPressed,
            native.unicodeChar,
            outsideTextInput = true,
        )
        handleGlobalShortcut(model, shortcut, closeEntryOnEscape = true)
    }
    Box(Modifier.fillMaxSize().background(Theme.bg).then(rootKeys)) {
        when (model.phase) {
            AppModel.Phase.loading -> {}
            // Here too: a newer version may be what signing in needs.
            AppModel.Phase.signedOut -> Column {
                if (Updates.found != null && !Updates.put) UpdateBanner(statusBarTop())
                Box(Modifier.weight(1f)) { SignInView() }
            }
            AppModel.Phase.signedIn -> if (model.addingAccount) {
                BackHandler { model.addingAccount = false }
                SignInView()
            } else {
                val ended = model.syncStatus.state == SyncEngine.State.signedOut
                val paused = AppPause.words.collectAsState().value
                val update = !ended && paused == null && Updates.found != null && !Updates.put
                Column {
                    if (ended) SessionBanner() else if (paused != null) PausedBanner(paused, statusBarTop()) else if (update) UpdateBanner(statusBarTop())
                    androidx.compose.runtime.CompositionLocalProvider(LocalUnderBanner provides (ended || paused != null || update)) {
                        androidx.compose.foundation.layout.BoxWithConstraints(Modifier.weight(1f)) {
                            // A tablet or an unfolded phone shows the sidebar beside the page, as the web app does on a wide screen.
                            val compact = maxWidth < 840.dp
                            androidx.compose.runtime.CompositionLocalProvider(LocalCompactLayout provides compact) {
                                Frames(compact)
                            }
                        }
                    }
                }
            }
        }
        UpdateQuestion()
        CallOverlayHost()
        LaunchedEffect(model.pendingGuestCallToken, model.phase) {
            if (model.phase == AppModel.Phase.loading) return@LaunchedEffect
            val tok = model.pendingGuestCallToken ?: return@LaunchedEffect
            model.pendingGuestCallToken = null
            model.calls.openGuestCall(tok)
        }
        if (model.phase == AppModel.Phase.signedIn && !model.addingAccount) {
            LaunchedEffect(
                model.sharedText,
                model.sharedUris,
                model.pendingCaptureVault,
                model.pendingOpenVault,
                model.pendingOpenEntry,
                model.loaded,
            ) {
                if (!model.loaded) return@LaunchedEffect
                model.pendingOpenVault?.let { vid ->
                    model.pendingOpenVault = null
                    val v = model.vault(vid)
                    if (v != null && (!v.hidden || vid in model.openVaults)) {
                        model.page = Page.forSpace(v, vid in model.lockedVaults)
                    }
                }
                model.pendingOpenEntry?.let { cid ->
                    model.pendingOpenEntry = null
                    val lockedVid = model.index.lockedCards[cid]
                    if (lockedVid == null || model.vault(lockedVid)?.hidden != true) {
                        model.openEntry = cid
                    }
                }
                val capVault = model.pendingCaptureVault
                if (capVault != null) {
                    model.pendingCaptureVault = null
                    model.findCaptureVault(capVault)?.let {
                        model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = it.id))
                    }
                }
                if (model.sharedText == null && model.sharedUris.isEmpty()) return@LaunchedEffect
                val cur = model.page
                val curWritable = cur is Page.Journal &&
                    !cur.filter.mixesSpaces &&
                    !cur.filter.feeds &&
                    !cur.filter.archived &&
                    !cur.filter.template &&
                    cur.filter.board == null &&
                    cur.filter.vaultId?.let { model.vault(it)?.isWritableTarget(model.lockedVaults) } != false
                if (!curWritable) {
                    val target = model.quickNotesVault?.takeIf { it.isWritableTarget(model.lockedVaults) }?.id
                        ?: model.homeSpace?.takeIf { model.vault(it)?.isWritableTarget(model.lockedVaults) == true }
                        ?: model.vaults.firstOrNull { it.isWritableTarget(model.lockedVaults) }?.id
                    if (target != null) model.page = Page.Journal(dev.notesapp.core.StreamFilter(vaultId = target))
                }
            }
            FeedbackHost()
            if (model.commandPaletteOpen) {
                CommandPaletteDialog(onDismiss = { model.commandPaletteOpen = false })
            }
            if (model.shortcutsOpen) {
                ShortcutsDialog(onDismiss = { model.shortcutsOpen = false })
            }
            model.pendingJoinToken?.let { tok ->
                JoinInviteDialog(initialToken = tok, onDismiss = { model.pendingJoinToken = null })
            }
            model.pendingJoinFolderToken?.let { tok ->
                JoinFolderDialog(token = tok, onDismiss = { model.pendingJoinFolderToken = null })
            }
        }
    }
}

/**
 * Whether the page is in the phone frame rather than the wide one. Layout choices that should flip with the frame (like
 * the entry menu's bottom sheet) read this instead of measuring the screen again, so they can't disagree about where
 * "phone" ends.
 */
internal val LocalCompactLayout = androidx.compose.runtime.staticCompositionLocalOf { false }

/** Whether `SessionBanner` or `UpdateBanner` is over the page, under the status bar in its place. */
internal val LocalUnderBanner = androidx.compose.runtime.staticCompositionLocalOf { false }

/** Shown once the account's session has ended, as the web's `SessionBanner`. */
@Composable
private fun SessionBanner() {
    val model = LocalModel.current
    Row(
        Modifier.fillMaxWidth().background(Theme.accentSoft).padding(top = statusBarTop()).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text("Your session ended. Your notes are safe here, but they won't sync until you sign in again.", Modifier.weight(1f), fontSize = 14.sp, color = Theme.text)
        OutlinedButton(onClick = { model.addingAccount = true }) { Text("Sign in again") }
    }
}

/** Width of the fade over horizontally scrolling chip and folder tab strips. */
internal val ScrollStripFadeWidth = 18.dp

/** On a phone, the way back to the list of spaces from any other page, which its top bar shows as an arrow. */
private val LocalPhoneBack = androidx.compose.runtime.staticCompositionLocalOf<(() -> Unit)?> { null }

/**
 * The phone's frame or the wide one, with what goes over either. The page is carried from one to the other, and the rest
 * is kept here, so turning the phone loses nothing half typed or open.
 */
@Composable
private fun Frames(compact: Boolean) {
    val model = LocalModel.current
    val pageView = remember { movableContentOf { page: Page, openDrawer: (() -> Unit)? -> PageView(page, openDrawer) } }
    // The list of spaces shows for the bare journal on a phone: no stream mixes every space.
    val onList = compact && (model.page as? Page.Journal)?.filter?.mixesSpaces == true
    // Back (the arrow or the system's) goes to the page this one was opened from, or on a phone the list of spaces. On a
    // wide screen it stays in the space: from its root there's nowhere to go. Asked for before the page, whose own come first.
    BackHandler(if (compact) !onList else model.trail.isNotEmpty()) { model.back() }
    Box(Modifier.fillMaxSize()) {
        if (compact) PhoneFrame(onList, pageView) else WideFrame(pageView)
        if (model.openNewSpace) {
            NewSpacePage(
                back = { model.openNewSpace = false },
                onCreatedVault = { vaultId ->
                    model.openNewSpace = false
                    val created = model.vault(vaultId)
                    model.page = if (created != null) {
                        Page.forSpace(created, vaultId in model.lockedVaults)
                    } else {
                        Page.Journal(StreamFilter(vaultId = vaultId))
                    }
                },
            )
        }
        ToastView(Modifier.align(Alignment.BottomCenter).padding(bottom = if (onList && !model.openNewSpace) 144.dp else 0.dp))
    }
    OpenEntry(model)
    model.panel?.let { EntryPanelView(it) { model.panel = null } }
}

/**
 * The phone's frame: opens on `SpacesHome` (Spaces, More, and Account tabs, with Search in its top bar and New note
 * floating at its foot) for the bare journal. Any other page — a space or a view — fills the screen with a back arrow
 * to `SpacesHome`.
 */
@Composable
private fun PhoneFrame(onList: Boolean, pageView: @Composable (Page, (() -> Unit)?) -> Unit) {
    val model = LocalModel.current
    // Non-null marker telling pages they're in narrow/phone layout.
    val openDrawer: (() -> Unit) = {}
    val home = { model.back() }
    Box(Modifier.fillMaxSize().background(Theme.bg)) {
        if (onList) SpacesHome()
        else androidx.compose.runtime.CompositionLocalProvider(LocalPhoneBack provides home) { pageView(model.page, openDrawer) }
    }
}

/**
 * A phone's first page: its spaces, in their folders, with the views and tags beside them, as the sidebar has them, and
 * the account and its settings, the switch between them as its tabs at the foot; Search in its top bar and New note
 * floating over the tabs, into Quick notes, but for on the Account tab. It's titled by its tab.
 */
@Composable
private fun SpacesHome() {
    val model = LocalModel.current
    val tab = shownTab(Settings.sidebarTab, model.shownVaults.size, home = true)
    val onAccount = tab == "account"
    // Back from another tab goes to the first one (Spaces, or Views with a single space) before it leaves the app.
    val first = shownTab("", model.shownVaults.size, home = true)
    BackHandler(tab != first) { Settings.sidebarTabAs(first) }
    // One of the settings' own pages is open, with a title bar of its own.
    var inside by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxSize().background(Theme.bg)) {
        Column(Modifier.fillMaxSize()) {
            if (!onAccount || !inside) TopBar(tabLabel(tab), null, filters = false, eye = false) {
                if (model.openVaults.isNotEmpty()) {
                    IconButton(onClick = { model.lockAll() }) {
                        Icon(Icons.Outlined.Lock, "Lock private spaces", tint = Theme.text)
                    }
                }
                if (!onAccount) IconButton(onClick = { model.page = Page.Search }) { Icon(Icons.Outlined.Search, "Search", tint = Theme.text) }
            }
            Box(Modifier.weight(1f)) { Sidebar(onPick = {}, phone = true, home = true, inside = inside, onInside = { inside = it }) }
        }
        if (!onAccount) androidx.compose.material3.FloatingActionButton(
            onClick = { model.newNote() },
            Modifier.align(Alignment.BottomEnd).navigationBarsPadding().padding(end = 18.dp, bottom = 18.dp + 64.dp),
            containerColor = Theme.accent,
            contentColor = Theme.onAccent,
        ) { Icon(Icons.Outlined.Edit, "New note") }
    }
}

/**
 * The sidebar's tab to show, as the web's `shownTab`: the one picked, or Spaces when there's more than one space and
 * More when not. Account is the phone's list of spaces' only, as a wide screen has the account at the sidebar's foot.
 */
private fun shownTab(picked: String, spaces: Int, home: Boolean): String = when {
    picked == "vaults" || picked == "views" || (picked == "account" && home) -> picked
    spaces > 1 || picked == "account" -> "vaults"
    else -> "views"
}

/** A tab's name, as the phone's list of spaces is titled by the tab shown. */
private fun tabLabel(tab: String) = when (tab) {
    "views" -> "More"
    "account" -> "Account"
    else -> "Spaces"
}

/** A wide screen's frame: the sidebar beside the page, hidable on this device. */
@Composable
private fun WideFrame(pageView: @Composable (Page, (() -> Unit)?) -> Unit) {
    val model = LocalModel.current
    Row(Modifier.fillMaxSize().background(Theme.bg).navigationBarsPadding()) {
        if (!Settings.sidebarHidden) {
            Box(Modifier.width(280.dp).fillMaxSize().padding(top = pageTop())) { Sidebar(onPick = {}) }
            androidx.compose.material3.VerticalDivider(color = Theme.line)
        }
        Box(Modifier.weight(1f)) {
            pageView(model.page, null)
            if (Settings.sidebarHidden) {
                IconButton(
                    onClick = { Settings.sidebarHiddenAs(false) },
                    modifier = Modifier.align(Alignment.TopStart).padding(top = pageTop() + 4.dp, start = 4.dp),
                ) {
                    Icon(Icons.AutoMirrored.Outlined.ViewSidebar, "Show sidebar", tint = Theme.muted)
                }
            }
        }
    }
}

/** The page the main column shows. */
@Composable
private fun PageView(page: Page, openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    // Pages that need every card wait while they're read at launch: the journal shows the newest meanwhile.
    if (!model.loaded && page !is Page.Journal && page != Page.Settings && page != Page.Vaults && page !is Page.History && page !is Page.SpaceSettings) {
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            TopBar(destinations.firstOrNull { it.page == page }?.title ?: "", openDrawer)
            LoadingNotes()
        }
        return
    }
    // Gate all non-Journal space-scoped layouts (Calendar, Timeline, Photos, Map, Links, Files, Trash, History) behind quiet UnlockView.
    val scopedVaultId = if (page !is Page.Journal && page !is Page.SpaceSettings) page.scopedVaultId else null
    if (scopedVaultId != null && scopedVaultId in model.lockedVaults) {
        val lockedVault = model.vault(scopedVaultId)
        if (lockedVault != null) {
            if (lockedVault.hidden) {
                LaunchedEffect(lockedVault.id) { model.page = Page.Journal(StreamFilter(vaultId = model.homeSpace)) }
                return
            }
            Column(Modifier.fillMaxSize().background(Theme.bg)) {
                TopBar(lockedVault.resolveLockedDisplay(true).name, openDrawer, filters = false, eye = false)
                UnlockView(lockedVault, Modifier.weight(1f).navigationBarsPadding().imePadding())
            }
            return
        }
    }
    SpaceLayoutSeen(model, page)
    when (page) {
        // On a wide screen the bare journal opens the space last open here, or Quick notes, as no stream mixes every
        // space. (A phone shows its list of spaces instead.)
        is Page.Journal -> if (page.filter.mixesSpaces) {
            val home = model.homeSpace
            LaunchedEffect(home) {
                if (home != null) {
                    val v = model.vault(home)
                    model.page = if (v != null) Page.forSpace(v, home in model.lockedVaults) else Page.Journal(page.filter.copy(vaultId = home))
                }
            }
            Box(Modifier.fillMaxSize().background(Theme.bg))
        } else key(page.filter) { JournalView(page.filter, openDrawer) }
        is Page.Trash -> key(page.filter) { TrashPage(openDrawer, page.filter) }
        is Page.History -> key(page.filter) { HistoryPage(openDrawer, initialFilter = page.filter) }
        is Page.Calendar -> key(page.filter) { CalendarPage(openDrawer, page.filter) }
        is Page.Timeline -> key(page.filter) { TimelinePage(openDrawer, page.filter) }
        is Page.Map -> key(page.filter) { MapPage(openDrawer, page.filter) }
        is Page.Photos -> key(page.filter, page.personId) { PhotosPage(openDrawer, page.filter, initialPersonId = page.personId) }
        is Page.Links -> key(page.filter) { LinksPage(openDrawer, page.filter) }
        is Page.Files -> key(page.filter) { FilesPage(openDrawer, page.filter) }
        is Page.SpaceSettings -> key(page.vaultId, page.initialSection) {
            VaultDetail(page.vaultId, back = spaceBackAction(model, page.vaultId), fromSpace = true, initialSection = page.initialSection)
        }
        is Page.FeedPost -> key(page.cardId) {
            val postBack: () -> Unit = {
                val targetVid = page.vaultId ?: model.card(page.cardId)?.vaultId
                if (model.trail.isNotEmpty()) {
                    model.back()
                } else if (targetVid != null) {
                    val v = model.vault(targetVid)
                    model.page = if (v != null) Page.forSpace(v, targetVid in model.lockedVaults)
                    else Page.Journal(StreamFilter(vaultId = targetVid))
                } else {
                    model.back()
                }
            }
            // Intercept System Back on both Phone & Tablet so empty-trail FeedPost returns to its Space feed
            // rather than exiting the app on Tablet or skipping the Space feed on Phone.
            BackHandler(onBack = postBack)
            FeedPostDetailPage(page.cardId, back = postBack)
        }
        Page.Tags -> TagsPage(openDrawer)
        Page.Reminders -> RemindersPage(openDrawer)
        Page.Vaults -> VaultsPage(openDrawer)
        Page.Settings -> SettingsPage(openDrawer)
        Page.Search -> SearchPage(openDrawer)
    }
}

/** A page to go to by name, with its icon. `listed` ones are in the sidebar's list of pages. */
private class Destination(val key: String, val title: String, val icon: ImageVector, val page: Page, val listed: Boolean = true)

/** Every page with a name, in the sidebar's order: the sidebar and the drawer take them from here. */
private val destinations = listOf(
    // No longer a view of its own (no stream mixes every space): it opens the list of spaces, or a space.
    Destination("journal", "Journal", Icons.AutoMirrored.Outlined.Article, Page.Journal(), listed = false),
    // First of More, as the web's: open todos due by today, across the spaces in the folder picked.
    Destination("today", "Today", Icons.Outlined.WbSunny, Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today))),
    Destination("reminders", "Reminders", Icons.Outlined.Notifications, Page.Reminders),
    Destination("feeds", "Feeds", Icons.Outlined.RssFeed, Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest, across = true))),
    Destination("history", "History", Icons.Outlined.History, Page.History()),
    Destination("calendar", "Calendar", Icons.Outlined.CalendarMonth, Page.Calendar()),
    Destination("timeline", "Timeline", Icons.Outlined.Timeline, Page.Timeline()),
    Destination("map", "Map", Icons.Outlined.Map, Page.Map()),
    Destination("photos", "Photos", Icons.Outlined.Photo, Page.Photos()),
    Destination("links", "Links", Icons.Outlined.Link, Page.Links()),
    Destination("files", "Files", Icons.AutoMirrored.Outlined.InsertDriveFile, Page.Files()),
    Destination("archive", "Archive", Icons.Outlined.Archive, Page.Journal(StreamFilter(archived = true, across = true))),
    Destination("trash", "Trash", Icons.Outlined.Delete, Page.Trash()),
    Destination("tags", "All tags", Icons.AutoMirrored.Outlined.Label, Page.Tags, listed = false),
    Destination("vaults", "Spaces and folders", Icons.Outlined.Layers, Page.Vaults, listed = false),
    Destination("settings", "Settings", Icons.Outlined.Tune, Page.Settings, listed = false),
    Destination("search", "Search", Icons.Outlined.Search, Page.Search, listed = false),
)

private fun destination(key: String) = destinations.first { it.key == key }

/**
 * The sidebar, as the web app's: New note, the pages, tag groups with their tags, other tags, vaults, and the account
 * at the foot.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Sidebar(
    onPick: () -> Unit, phone: Boolean = false,
    /** The phone's first page, its list of spaces: the switch between Spaces, Views and Tags as its tabs, a page for each folder, and no Done. */
    home: Boolean = false,
    /** Whether a sub-page inside the Account tab is currently open. */
    inside: Boolean = false,
    /** Told as a page of the Account tab's settings opens, and as it closes. */
    onInside: (Boolean) -> Unit = {},
) {
    val model = LocalModel.current
    val index = model.index
    fun go(p: Page) { model.page = p; onPick() }
    val filter = (model.page as? Page.Journal)?.filter
    val archived = remember(index) { index.live.count { it.isEntry && it.archived } }
    val rawVaults = model.shownVaults
    val previews = remember(
        rawVaults,
        model.cardsVersion,
        model.lockedVaults,
        model.sharedInto,
        model.readFeedIds,
        FeedInteractionsStore.topPreviewVersion,
        Translations.revision,
    ) { model.vaultPreviews() }
    val sortedVaults = remember(rawVaults, previews) {
        rawVaults.filterNot { it.isArchived }.sortedWith(
            compareByDescending<Vault> { (it.pinned_at ?: 0L) > 0L }
                .thenByDescending { it.pinned_at ?: 0L }
                .thenByDescending { previews[it.id]?.lastAt ?: 0L }
        )
    }
    val archivedVaults = remember(rawVaults, previews) {
        rawVaults.filter { it.isArchived }.sortedByDescending { previews[it.id]?.lastAt ?: 0L }
    }
    var archivedExpanded by remember { mutableStateOf(false) }
    // The folder picked also keeps the views across spaces to its spaces (`AppModel.scoped`).
    val validFolder = model.pickedFolder.id
    val activeTab = shownTab(Settings.sidebarTab, rawVaults.size, home)
    val unreadCounts = model.unreadCounts()
    val totalUnread = remember(rawVaults, unreadCounts) { rawVaults.sumOf { unreadCounts[it.id] ?: 0 } }
    val tabsRow = @Composable {
        val tabBarBg = if (home) Theme.surface else Theme.bg
        Row(
            Modifier.fillMaxWidth().selectableGroup().padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            SidebarTabButton(
                "Spaces", Icons.Outlined.Layers, activeTab == "vaults",
                badge = totalUnread, dot = activeTab != "vaults" && totalUnread == 0 && filter?.vaultId != null,
                modifier = Modifier.weight(1f),
                cutoutColor = tabBarBg,
            ) { Settings.sidebarTabAs("vaults") }
            SidebarTabButton(
                "More", Icons.Outlined.MoreHoriz, activeTab == "views",
                badge = 0, dot = false,
                modifier = Modifier.weight(1f),
                cutoutColor = tabBarBg,
            ) { Settings.sidebarTabAs("views") }
            // The phone's list of spaces' third tab, the account and its settings, with the account's photo for its icon.
            if (home) SidebarTabButton(
                "Account", Icons.Outlined.AccountCircle, activeTab == "account",
                badge = 0, dot = Feedback.unread > 0,
                modifier = Modifier.weight(1f),
                avatar = model.account,
                cutoutColor = tabBarBg,
            ) { Settings.sidebarTabAs("account") }
        }
    }
    val spacesIn = { folderId: String -> dev.notesapp.core.FolderTab.spaces(folderId, sortedVaults, model.chatFolders) }
    val folderTabs = model.folderTabs
    // On the phone's list of spaces, a page for each folder, as a chat app's folders: a swipe across the list goes to
    // the next folder or the one before, following the finger, as the web's `useFolderSwipe` does.
    val paged = home && activeTab == "vaults" && sortedVaults.size > 1 && folderTabs.size > 1
    val pager = androidx.compose.foundation.pager.rememberPagerState(initialPage = folderTabs.indexOfFirst { it.id == validFolder }.coerceAtLeast(0)) { folderTabs.size }
    val pagerScope = rememberCoroutineScope()
    fun pickFolder(id: String) {
        val i = folderTabs.indexOfFirst { it.id == id }
        if (paged && i >= 0) pagerScope.launch { pager.animateScrollToPage(i) } else Settings.chatFolderAs(id)
    }
    if (paged) {
        // The page settled on is the folder picked, and a folder picked elsewhere (Search every space) turns the page.
        LaunchedEffect(pager.settledPage) { folderTabs.getOrNull(pager.settledPage)?.let { if (it.id != validFolder) Settings.chatFolderAs(it.id) } }
        LaunchedEffect(validFolder) { val i = folderTabs.indexOfFirst { it.id == validFolder }; if (i >= 0 && i != pager.settledPage) pager.animateScrollToPage(i) }
    }
    // The folders as tabs, with more than one space, and Edit, to the page that edits the spaces and the folders.
    // The row's end padding is the fade plus a little, so the last pill can scroll fully clear of the fade.
    val folderTabsRow = @Composable {
        val folderScroll = rememberScrollState()
        val bg = Theme.bg
        val edgeFade = remember(bg) { Brush.horizontalGradient(listOf(Color.Transparent, bg)) }
        val actionsRow = @Composable {
            Text(
                "+ New",
                Modifier
                    .padding(start = 4.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(Theme.accentSoft)
                    .clickable {
                        model.openNewSpace = true
                        onPick()
                    }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = Theme.accent,
                maxLines = 1,
            )
            Text(
                "Edit",
                Modifier.clip(RoundedCornerShape(999.dp)).clickable { go(Page.Vaults) }.padding(horizontal = 10.dp, vertical = 6.dp),
                fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Theme.accent, maxLines = 1,
            )
        }
        val pillsStrip = @Composable { stripMod: Modifier ->
            Box(stripMod) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(folderScroll)
                        .padding(start = if (paged) 8.dp else 4.dp, end = ScrollStripFadeWidth + 2.dp, top = 4.dp, bottom = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (rawVaults.size > 1) for (tab in folderTabs) {
                        val active = validFolder == tab.id
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(if (active) Theme.accent else Theme.surface)
                                .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                                .selectable(selected = active, role = androidx.compose.ui.semantics.Role.Tab) { pickFolder(tab.id) }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Text(
                                tab.label,
                                fontSize = 11.5.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (active) Theme.onAccent else Theme.muted,
                                maxLines = 1,
                            )
                        }
                    }
                }
                if (rawVaults.size > 1 && folderScroll.canScrollForward) {
                    // Soft right-edge fade so scrolled folder pills disappear smoothly into the edge rather than hard-clipping.
                    Box(Modifier.matchParentSize().wrapContentWidth(Alignment.End).width(ScrollStripFadeWidth).background(edgeFade))
                }
            }
        }
        if (paged) {
            Row(Modifier.fillMaxWidth().background(bg), verticalAlignment = Alignment.CenterVertically) {
                pillsStrip(Modifier.weight(1f))
                if (rawVaults.size > 1) Box(Modifier.width(1.dp).height(18.dp).background(Theme.line.copy(alpha = 0.6f)))
                actionsRow()
            }
        } else {
            // In the 280dp tablet sidebar, keep + New / Edit in a clean header row so All / Shared / Personal pills never clip.
            Column(Modifier.fillMaxWidth().background(bg)) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 6.dp, top = 2.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Spaces", Modifier.weight(1f), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    actionsRow()
                }
                if (rawVaults.size > 1) pillsStrip(Modifier.fillMaxWidth())
            }
        }
    }
    val spaceItems: androidx.compose.foundation.lazy.LazyListScope.(String) -> Unit = { folderId ->
        items(spacesIn(folderId), key = { "v:${it.id}" }) { vault ->
            val selected = model.page.place == "space:${vault.id}"
            val tgOnline = TelegramLiveService.presenceByVault[vault.id]?.isOnlineAt() == true
            ChatVaultRow(
                vault,
                previews[vault.id],
                selected,
                model.unreadCount(vault),
                vault.id in model.lockedVaults,
                online = vault.id in model.onlineSpaces || tgOnline,
                telegramAvatar = TelegramLiveService.presenceByVault[vault.id]?.avatarUrl,
                onPinToggle = {
                    val pinned = (vault.pinned_at ?: 0L) > 0L
                    model.scope.launch {
                        runCatching {
                            VaultEncryption(model).save(
                                vault,
                                if (pinned) dev.notesapp.core.VaultChanges(clearPinnedAt = true)
                                else dev.notesapp.core.VaultChanges(pinned_at = System.currentTimeMillis()),
                            )
                        }
                    }
                },
                onMarkRead = { model.markVaultSeen(vault.id, System.currentTimeMillis(), model.newestIn(vault.id).feedAt) },
                onMarkUnread = if (!vault.isWithheld) {
                    { model.markVaultUnread(vault.id) }
                } else null,
                onLock = if (vault.isPrivate && vault.id !in model.lockedVaults) {
                    { model.lockNow(vault.id) }
                } else null,
                onArchiveToggle = {
                    val arch = vault.isArchived
                    model.scope.launch {
                        runCatching {
                            VaultEncryption(model).save(
                                vault,
                                if (arch) dev.notesapp.core.VaultChanges(clearArchivedAt = true)
                                else dev.notesapp.core.VaultChanges(archived_at = System.currentTimeMillis()),
                            )
                            val displayName = vault.resolveLockedDisplay(vault.id in model.lockedVaults).name
                            model.say(if (arch) "Unarchived “$displayName”" else "Archived “$displayName”")
                        }
                    }
                },
                onSettings = { go(Page.SpaceSettings(vault.id)) },
            ) {
                if (selected) model.revisit(vault.id)
                go(Page.forSpace(vault, vault.id in model.lockedVaults))
            }
        }
        if (folderId == dev.notesapp.core.FolderTab.ALL && archivedVaults.isNotEmpty()) {
            item(key = "archived-spaces-hdr") {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(top = 8.dp, bottom = 2.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { archivedExpanded = !archivedExpanded }
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.Archive, null, Modifier.size(16.dp), tint = Theme.muted)
                    Text("Archived (${archivedVaults.size})", Modifier.weight(1f), fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                    Icon(
                        if (archivedExpanded) androidx.compose.material.icons.Icons.Outlined.KeyboardArrowUp else androidx.compose.material.icons.Icons.Outlined.KeyboardArrowDown,
                        if (archivedExpanded) "Collapse archived spaces" else "Expand archived spaces",
                        Modifier.size(16.dp),
                        tint = Theme.muted,
                    )
                }
            }
            if (archivedExpanded) {
                items(archivedVaults, key = { "av:${it.id}" }) { vault ->
                    val selected = model.page.place == "space:${vault.id}"
                    ChatVaultRow(
                        vault,
                        previews[vault.id],
                        selected,
                        badge = 0,
                        locked = vault.id in model.lockedVaults,
                        online = false,
                        telegramAvatar = TelegramLiveService.presenceByVault[vault.id]?.avatarUrl,
                        onPinToggle = {},
                        onMarkRead = {},
                        onMarkUnread = null,
                        onLock = if (vault.isPrivate && vault.id !in model.lockedVaults) {
                            { model.lockNow(vault.id) }
                        } else null,
                        onArchiveToggle = {
                            model.scope.launch {
                                runCatching {
                                    VaultEncryption(model).save(vault, dev.notesapp.core.VaultChanges(clearArchivedAt = true))
                                    val displayName = vault.resolveLockedDisplay(vault.id in model.lockedVaults).name
                                    model.say("Unarchived “$displayName”")
                                }
                            }
                        },
                        onSettings = { go(Page.SpaceSettings(vault.id)) },
                    ) {
                        go(Page.forSpace(vault, vault.id in model.lockedVaults))
                    }
                }
            }
        }
        if (spacesIn(folderId).isEmpty() && !(folderId == dev.notesapp.core.FolderTab.ALL && archivedVaults.isNotEmpty())) {
            item(key = "folder-empty") {
                Text("No spaces in this folder.", Modifier.padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 12.sp, color = Theme.muted)
            }
        }
    }
    Column(Modifier.fillMaxSize()) {
        if (home && activeTab == "account") {
            // Who's signed in and the others to switch to, then the settings, as the web's Account tab.
            Box(Modifier.weight(1f)) { SettingsPage(null, tab = true, onInside = onInside) }
        } else if (paged) {
            folderTabsRow()
            androidx.compose.foundation.pager.HorizontalPager(
                pager,
                Modifier.weight(1f),
                key = { folderTabs.getOrNull(it)?.id ?: "tab-$it" },
            ) { page ->
                LazyColumn(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentPadding = PaddingValues(top = 4.dp, bottom = 96.dp)) {
                    folderTabs.getOrNull(page)?.id?.let { spaceItems(it) }
                }
            }
        } else {
            // On a phone, New note is the floating button and the account/settings live in the Account tab.
            if (!phone) {
                Column(Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, top = 12.dp)) {
                    Row(Modifier.fillMaxWidth().padding(start = 10.dp, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("Notes", Modifier.weight(1f), fontFamily = Theme.titleFont, fontWeight = FontWeight.SemiBold, fontSize = 24.sp, color = Theme.text)
                        IconButton(onClick = { Settings.sidebarHiddenAs(true) }) {
                            Icon(Icons.AutoMirrored.Outlined.ViewSidebar, "Hide sidebar", tint = Theme.muted)
                        }
                    }
                    Button(onClick = { model.newNote(); onPick() }, Modifier.fillMaxWidth().padding(bottom = 8.dp)) { Text("New note") }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(bottom = 8.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (model.page == Page.Search) Theme.accentSoft else Theme.surface)
                            .border(1.dp, if (model.page == Page.Search) Theme.accent.copy(alpha = 0.35f) else Theme.line, RoundedCornerShape(10.dp))
                            .clickable { go(Page.Search) }
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = if (model.page == Page.Search) Theme.accent else Theme.muted)
                        Text("Search", Modifier.weight(1f), fontSize = 14.sp, color = if (model.page == Page.Search) Theme.accent else Theme.muted)
                    }
                }
            }
            LazyColumn(Modifier.weight(1f).padding(horizontal = 10.dp), contentPadding = PaddingValues(top = if (phone) 12.dp else 4.dp, bottom = 12.dp)) {
                when (activeTab) {
                    "views" -> {
                        val planningOn = model.isFeatureEnabled(dev.notesapp.core.FeatureFlags.PLANNING)
                        val middle = buildList {
                            if (planningOn) {
                                add("calendar")
                                add("timeline")
                            }
                            add("map")
                            add("photos")
                            add("links")
                            add("files")
                        }
                        val groups = listOf(
                            listOf("today", "reminders", "feeds", "history"),
                            middle,
                            listOf("archive", "trash"),
                        )
                        groups.forEachIndexed { gi, keys ->
                            if (gi > 0) item(key = "more-div-$gi") {
                                HorizontalDivider(Modifier.padding(vertical = 6.dp, horizontal = 8.dp), color = Theme.line)
                            }
                            items(keys.map(::destination), key = { "p:${it.key}" }) { d ->
                                val count = when (d.key) {
                                    "reminders" -> model.entryReminders.visibleUpcomingCount()
                                    "archive" -> archived
                                    "trash" -> index.trash.size
                                    else -> null
                                }
                                val selected = when (d.key) {
                                    "archive" -> filter?.archived == true
                                    "feeds" -> filter?.feeds == true
                                    else -> model.page == d.page
                                }
                                if (home) {
                                    Row(
                                        Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(RoundedCornerShape(10.dp)).clickable { go(d.page) }.padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                                    ) {
                                        Icon(d.icon, null, Modifier.size(22.dp), tint = Theme.muted)
                                        Text(d.title, Modifier.weight(1f), fontSize = 17.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        if (count != null && count > 0) Text("$count", color = Theme.muted, fontSize = 14.sp)
                                        Icon(Icons.Outlined.ChevronRight, null, tint = Theme.muted.copy(alpha = 0.6f))
                                    }
                                } else {
                                    SideRow(d.title, d.icon, selected, count) { go(d.page) }
                                }
                            }
                        }
                    }
                    else -> {
                        // Spaces tab: the folder tabs, pinned at the top as the list scrolls so another folder is a press away,
                        // then the spaces, pinned first and then by activity, chat-style.
                        stickyHeader(key = "folder-tabs") { folderTabsRow() }
                        spaceItems(validFolder)
                    }
                }
            }
        }
        // At the foot everywhere: on the phone's list of spaces, its tabs, over the system's navigation bar.
        // Hide the tab bar when drilled into an Account sub-page so sub-page forms & IME don't sit above a ~108dp bar.
        if (home) {
            if (activeTab != "account" || !inside) {
                HorizontalDivider(color = Theme.line)
                Box(Modifier.fillMaxWidth().background(Theme.surface).navigationBarsPadding()) { tabsRow() }
            }
            return@Column
        }
        HorizontalDivider(color = Theme.line)
        tabsRow()
        if (phone) {
            HorizontalDivider(color = Theme.line)
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).navigationBarsPadding()) {
                Spacer(Modifier.weight(1f))
                OutlinedButton(onClick = onPick) { Text("Done") }
            }
        } else {
            HorizontalDivider(color = Theme.line)
            Row(Modifier.fillMaxWidth().padding(end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { AccountBadge(onPick) }
                val onSettings = model.page == Page.Settings
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(if (onSettings) Theme.accentSoft else Color.Transparent)
                        .clickable { go(Page.Settings) },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Tune, "Settings", Modifier.size(19.dp), tint = if (onSettings) Theme.accent else Theme.muted)
                }
            }
        }
    }
}

@Composable
private fun SidebarTabButton(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    badge: Int,
    dot: Boolean,
    modifier: Modifier = Modifier,
    /** The account whose photo is the icon, for the Account tab. */
    avatar: Account? = null,
    /** Background color used to paint the unread badge's cutout ring when the tab is unselected. */
    cutoutColor: Color = Theme.bg,
    onClick: () -> Unit,
) {
    Column(
        modifier
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) Theme.accentSoft else Color.Transparent)
            .selectable(selected = selected, role = androidx.compose.ui.semantics.Role.Tab, onClick = onClick)
            .padding(vertical = 5.dp, horizontal = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.widthIn(min = 48.dp).heightIn(min = 22.dp), contentAlignment = Alignment.Center) {
            if (avatar != null) Box(Modifier.besideItsName()) { Avatar(avatar, 20.dp) } else Icon(icon, null, Modifier.size(18.dp), tint = if (selected) Theme.accent else Theme.muted)
            if (badge == 0 && dot) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .padding(end = 10.dp, top = 1.dp)
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(Theme.accent),
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                label,
                fontSize = 11.sp,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                color = if (selected) Theme.accent else Theme.muted,
                maxLines = 1,
                softWrap = false,
            )
            if (badge > 0) {
                Text(
                    if (badge > 99) "99+" else "$badge",
                    Modifier
                        .semantics { contentDescription = "$badge unread" }
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.accent)
                        .padding(horizontal = 4.5.dp, vertical = 0.5.dp),
                    color = Theme.onAccent,
                    fontSize = 9.5.sp,
                    fontWeight = FontWeight.Bold,
                    lineHeight = 11.sp,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatVaultRow(
    vault: Vault,
    preview: AppModel.VaultPreview?,
    selected: Boolean,
    badge: Int,
    locked: Boolean,
    online: Boolean = false,
    telegramAvatar: String? = null,
    onPinToggle: () -> Unit,
    onMarkRead: () -> Unit,
    onMarkUnread: (() -> Unit)?,
    onLock: (() -> Unit)? = null,
    onArchiveToggle: (() -> Unit)? = null,
    onSettings: () -> Unit,
    onClick: () -> Unit,
) {
    val shared = (vault.members ?: 1) > 1
    val display = vault.resolveLockedDisplay(locked)
    val layoutIcon = if (locked && display.showLockIcon) null else when (vault.chat?.defaultLayout) {
        "board" -> Icons.Outlined.ViewKanban
        "calendar" -> Icons.Outlined.CalendarMonth
        "timeline" -> Icons.Outlined.Timeline
        "map" -> Icons.Outlined.Map
        "photos" -> Icons.Outlined.Photo
        "links" -> Icons.Outlined.Link
        "files" -> Icons.AutoMirrored.Outlined.InsertDriveFile
        else -> null
    }
    val icon = when {
        display.showLockIcon -> Icons.Outlined.Lock
        layoutIcon != null -> layoutIcon
        shared -> Icons.Outlined.ChatBubbleOutline
        vault.isQuickNotes(LocalModel.current.accountId) -> Icons.Outlined.Description
        else -> Icons.Outlined.Inbox
    }
    val muted = shared && !vault.isArchived && (vault.notify?.isMuted() ?: false)
    val pinned = !vault.isArchived && (vault.pinned_at ?: 0L) > 0L
    var menuOpen by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(if (selected) Theme.accentSoft else Color.Transparent)
                .combinedClickable(onClick = onClick, onLongClick = { menuOpen = true })
                .padding(horizontal = 10.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Box(Modifier.besideItsName(online = online && !locked)) {
                SpaceAvatar(
                    vault = vault,
                    fallbackIcon = icon,
                    size = 28.dp,
                    selected = selected,
                    online = online && !locked,
                    telegramAvatar = if (locked) null else telegramAvatar,
                    locked = locked,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        display.name,
                        Modifier.weight(1f),
                        fontSize = 14.sp,
                        fontWeight = if (badge > 0 || selected) FontWeight.SemiBold else FontWeight.Normal,
                        color = Theme.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (muted) Icon(Icons.Outlined.NotificationsOff, "Muted", Modifier.size(12.dp), tint = Theme.muted)
                    if (pinned) Icon(Icons.Outlined.PushPin, "Pinned", Modifier.size(12.dp), tint = Theme.accent)
                    val t = preview?.timeLabel.orEmpty()
                    if (t.isNotEmpty()) Text(t, fontSize = 11.sp, color = Theme.muted)
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        preview?.preview.orEmpty(),
                        Modifier.weight(1f),
                        fontSize = 12.sp,
                        color = Theme.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (badge > 0) {
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Theme.accent)
                                .padding(horizontal = 6.dp, vertical = 1.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text("$badge", Modifier.semantics { contentDescription = "$badge unread" }, fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.Bold, color = Theme.onAccent)
                        }
                    }
                }
            }
        }
        DropdownMenu(menuOpen, { menuOpen = false }, containerColor = Theme.raised) {
            if (!vault.isArchived) {
                DropdownMenuItem(
                    text = { Text(if (pinned) "Unpin" else "Pin to top") },
                    leadingIcon = { Icon(Icons.Outlined.PushPin, null) },
                    onClick = { menuOpen = false; onPinToggle() },
                )
            }
            if (onArchiveToggle != null) {
                DropdownMenuItem(
                    text = { Text(if (vault.isArchived) "Unarchive space" else "Archive space") },
                    leadingIcon = { Icon(Icons.Outlined.Archive, null) },
                    onClick = { menuOpen = false; onArchiveToggle() },
                )
            }
            if (badge > 0) {
                DropdownMenuItem(
                    text = { Text("Mark as read") },
                    leadingIcon = { Icon(Icons.Outlined.Check, null) },
                    onClick = { menuOpen = false; onMarkRead() },
                )
            } else if (onMarkUnread != null) {
                DropdownMenuItem(
                    text = { Text("Mark as unread") },
                    leadingIcon = { Icon(Icons.Outlined.ChatBubbleOutline, null) },
                    onClick = { menuOpen = false; onMarkUnread() },
                )
            }
            if (onLock != null) {
                DropdownMenuItem(
                    text = { Text("Lock now") },
                    leadingIcon = { Icon(Icons.Outlined.Lock, null) },
                    onClick = { menuOpen = false; onLock() },
                )
            }
            if (!locked) {
                HorizontalDivider()
                DropdownMenuItem(
                    text = { Text("Space settings") },
                    leadingIcon = { Icon(Icons.Outlined.Settings, null) },
                    onClick = { menuOpen = false; onSettings() },
                )
            }
        }
    }
}

@Composable
private fun SideRow(title: String, icon: ImageVector?, selected: Boolean, count: Int? = null, badge: Int? = null, quiet: Boolean = false, tint: Color? = null, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(if (selected) Theme.accentSoft else Color.Transparent).clickable(onClick = onClick).padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // No icon lines the name up with those above it; a quiet link, All tags or Manage vaults, is fainter.
        if (icon != null) Icon(icon, null, Modifier.size(20.dp), tint = tint ?: if (selected) Theme.accent else Theme.muted) else Spacer(Modifier.width(20.dp))
        Text(title, Modifier.weight(1f), color = if (quiet) Theme.muted else Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (badge != null && badge > 0) {
            Text(
                "$badge",
                Modifier.clip(RoundedCornerShape(50)).background(Theme.accent).padding(horizontal = 7.dp, vertical = 1.dp),
                color = Theme.onAccent, fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.Bold,
            )
        } else if (count != null && count > 0) {
            Text("$count", color = Theme.muted, fontSize = 13.sp)
        }
    }
}

/** The account at the foot of the sidebar: who's signed in, with switching, Settings and signing out behind it. */
@Composable
private fun AccountBadge(onPick: () -> Unit) {
    val model = LocalModel.current
    val account = model.account ?: return
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.fillMaxWidth().clickable { open = true }.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.besideItsName()) { Avatar(account, 32.dp) }
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(account.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Theme.text, maxLines = 1)
                    // The demo account carries the web's DEMO tag.
                    if (account.email.lowercase().endsWith(".test")) {
                        Text(
                            "DEMO",
                            Modifier.clip(RoundedCornerShape(50)).background(Theme.alert.copy(alpha = 0.18f)).padding(horizontal = 6.dp, vertical = 1.dp),
                            fontSize = 10.sp, lineHeight = 14.sp, fontWeight = FontWeight.Bold, color = Theme.alert,
                        )
                    }
                }
                Text(account.email, fontSize = 12.sp, color = Theme.muted, maxLines = 1)
            }
            if (Feedback.unread > 0) NewDot()
            SyncBadge()
        }
        DropdownMenu(open, { open = false }) {
            val others = model.accounts.filter { it.id != account.id }
            if (others.isNotEmpty()) Text("Switch to", Modifier.padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 12.sp, color = Theme.muted)
            for (other in others) {
                DropdownMenuItem(
                    text = { Text("${other.name} (${other.email})") }, onClick = { open = false; model.switchTo(other) },
                    leadingIcon = { Avatar(other, 22.dp) },
                )
            }
            if (others.isNotEmpty()) HorizontalDivider()
            if (model.openVaults.isNotEmpty()) DropdownMenuItem(text = { Text("Lock private spaces") }, onClick = { open = false; model.lockAll() })
            DropdownMenuItem(text = { Text("Add another account") }, onClick = { open = false; model.addingAccount = true; onPick() })
            HorizontalDivider()
            DropdownMenuItem(text = { Text("Settings") }, onClick = { open = false; model.page = Page.Settings; onPick() })
            DropdownMenuItem(text = { Text("Send feedback") }, onClick = { open = false; onPick(); model.scope.launch { delay(350); Feedback.here(model) } })
            HorizontalDivider()
            DropdownMenuItem(text = { Text(if (others.isEmpty()) "Sign out" else "Sign out of ${account.name}", color = Theme.alert) }, onClick = { open = false; model.signOut() })
        }
    }
}

/**
 * Pictures from the web (an account's photo, a link's preview), fetched once and decoded no bigger than they're shown,
 * kept a while in a cache of bounded size. Two asking for the same one at once share one download.
 */
object WebImages {
    /** The longest edge kept, in pixels: a preview is shown at most about 360dp wide. */
    private const val EDGE = 1024
    private const val MAX_BYTES = 10 * 1024 * 1024
    private const val MAX_FAILED = 500
    private val lock = Any()
    private val cache = object : android.util.LruCache<String, ImageBitmap>(24 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
    }
    private val failed = mutableSetOf<String>()
    private val loading = mutableMapOf<String, CompletableDeferred<ImageBitmap?>>()

    fun clear() {
        cache.evictAll()
        moving.evictAll()
        synchronized(lock) { failed.clear() }
    }

    private const val MAX_REDIRECTS = 3

    private fun isAllowedUrl(url: String): Boolean {
        if (dev.notesapp.core.ShortMediaLink.isDestructiveUrl(url)) return false
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        return when (uri.scheme?.lowercase()) {
            "https" -> !uri.host.isNullOrBlank()
            "http" -> uri.host?.lowercase() in setOf("localhost", "127.0.0.1", "10.0.2.2")
            else -> false
        }
    }

    suspend fun load(url: String): ImageBitmap? {
        if (url.startsWith("data:image/")) {
            cache.get(url)?.let { return it }
            val decoded = withContext(Dispatchers.Default) {
                runCatching {
                    val b64 = url.substringAfter("base64,", "")
                    if (b64.isEmpty()) return@runCatching null
                    val bytes = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
                    if (bytes.size > MAX_BYTES) return@runCatching null
                    Attachments.decodeScaled(bytes, EDGE)?.asImageBitmap()
                }.getOrNull()
            }
            if (decoded != null) cache.put(url, decoded)
            return decoded
        }
        if (!isAllowedUrl(url)) return null
        cache.get(url)?.let { return it }
        val (deferred, isLoader) = synchronized(lock) {
            if (url in failed) return null
            val inFlight = loading[url]
            if (inFlight != null) inFlight to false
            else CompletableDeferred<ImageBitmap?>().also { loading[url] = it } to true
        }
        if (!isLoader) return deferred.await()
        var image: ImageBitmap? = null
        try {
            image = withContext(Dispatchers.IO) { runCatching { fetch(url)?.let { Attachments.decodeScaled(it, EDGE)?.asImageBitmap() } }.getOrNull() }
            if (image != null) {
                cache.put(url, image)
            } else {
                synchronized(lock) {
                    if (failed.size >= MAX_FAILED) failed.clear()
                    failed.add(url)
                }
            }
            return image
        } finally {
            synchronized(lock) { loading.remove(url) }
            deferred.complete(image)
        }
    }

    /** Previews that may move, as they came: a decoded one can't be shared by two places showing it. */
    private val moving = object : android.util.LruCache<String, ByteArray>(12 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ByteArray) = value.size
    }

    /** A picture as something that can play, when it moves: an `AnimatedImageDrawable`, not started. */
    suspend fun drawable(url: String): android.graphics.drawable.Drawable? = withContext(Dispatchers.IO) {
        val bytes = moving.get(url) ?: fetch(url)?.also { moving.put(url, it) } ?: return@withContext null
        runCatching { android.graphics.ImageDecoder.decodeDrawable(android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) }.getOrNull()
    }

    /** The bytes at an address, following its redirects while each is one we allow. Null when they can't be had. */
    private fun fetch(url: String): ByteArray? {
        var current = url
        for (hop in 0..MAX_REDIRECTS) {
            if (!isAllowedUrl(current)) return null
            var conn: java.net.HttpURLConnection? = null
            try {
                val uri = URI(current)
                val c = uri.toURL().openConnection() as? java.net.HttpURLConnection ?: return null
                conn = c
                c.connectTimeout = 10_000
                c.readTimeout = 15_000
                c.instanceFollowRedirects = false
                val code = c.responseCode
                if (code in 300..399) {
                    current = uri.resolve(c.getHeaderField("Location")?.trim() ?: return null).toString()
                    continue
                }
                if (code !in 200..299 || c.contentLengthLong > MAX_BYTES) return null
                return c.inputStream.use { it.readBounded(MAX_BYTES) }
            } catch (_: Exception) {
                return null
            } finally {
                conn?.disconnect()
            }
        }
        return null
    }
}

/** First user-perceived grapheme cluster (uppercased) for avatar monograms, keeping emoji/flag/surrogate pairs intact. */
internal fun firstGraphemeMonogram(name: String, fallback: String = "?"): String {
    val trimmed = name.trim()
    if (trimmed.isEmpty()) return fallback
    val graphemes = android.icu.text.BreakIterator.getCharacterInstance()
    graphemes.setText(trimmed)
    val end = graphemes.next().takeIf { it != android.icu.text.BreakIterator.DONE } ?: trimmed.length
    return trimmed.substring(0, end).uppercase(java.util.Locale.getDefault())
}

/** For an avatar beside the name it stands for: a screen reader says the name alone, not the circle's letter first. */
internal fun Modifier.besideItsName(online: Boolean = false): Modifier = clearAndSetSemantics { if (online) contentDescription = "Online" }

/** A letter or emoji in a circle of a set size, as big as the circle allows whatever text size the phone is set to. */
@Composable
internal fun CircleText(text: String, height: Dp, color: Color = Color.Unspecified, weight: FontWeight? = null) {
    val size = with(androidx.compose.ui.platform.LocalDensity.current) { height.toSp() }
    Text(text, color = color, fontWeight = weight, fontSize = size, lineHeight = size * 1.2f, maxLines = 1, softWrap = false)
}

/** An account's photo, custom emoji icon, or its first letter. */
@Composable
fun Avatar(account: Account, size: Dp) {
    val pic = account.picture
    val isImg = dev.notesapp.core.SpacePresence.isImageAvatar(pic)
    val image by produceState<ImageBitmap?>(null, pic) { value = if (isImg) WebImages.load(pic!!) else null }
    val monogram = remember(account.name) { firstGraphemeMonogram(account.name, fallback = "") }
    Box(
        Modifier.size(size).clip(CircleShape).background(if (pic != null && !isImg) Theme.sunken else Color(0xFFED8C73)),
        contentAlignment = Alignment.Center,
    ) {
        val i = image
        when {
            i != null -> Image(i, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            pic != null && !isImg -> CircleText(pic, size * 0.58f)
            else -> CircleText(monogram, size * 0.45f, color = Color.White, weight = FontWeight.SemiBold)
        }
    }
}

val OnlineGreen = Color(0xFF22C55E)

@Composable
private fun OnlineDotBadge(avatarSize: Dp, modifier: Modifier = Modifier) {
    Box(
        modifier
            .size((avatarSize.value * 0.34f).coerceIn(7f, 11f).dp)
            .clip(CircleShape)
            .background(Theme.bg)
            .padding(1.5.dp)
            .clip(CircleShape)
            .background(OnlineGreen),
    )
}

/** Glyph-to-circle ratio that keeps the same ring of background around a badge icon at every avatar size. */
private const val BADGE_ICON_SCALE = 0.57f

@Composable
private fun SpaceBadgeIcon(icon: ImageVector, size: Dp, selected: Boolean, showOnline: Boolean = false) {
    val badgeIconSize = (size.value * BADGE_ICON_SCALE).dp
    Box(Modifier.size(size)) {
        Box(Modifier.fillMaxSize().clip(CircleShape).background(Theme.sunken), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(badgeIconSize), tint = if (selected) Theme.accent else Theme.muted)
        }
        if (showOnline) OnlineDotBadge(size, Modifier.align(Alignment.BottomEnd))
    }
}

/** Any person's avatar (member, anonymous alias, or 1-on-1 peer): photo, emoji, or colored initial + optional green online dot. */
@Composable
fun PersonAvatar(id: String, name: String, picture: String? = null, size: Dp = 28.dp, online: Boolean = false) {
    val isImg = dev.notesapp.core.SpacePresence.isImageAvatar(picture)
    val image by produceState<ImageBitmap?>(null, picture) { value = if (isImg) WebImages.load(picture!!) else null }
    val monogram = remember(name) { firstGraphemeMonogram(name) }
    val tint = Theme.sender(id)
    Box(Modifier.size(size)) {
        Box(
            Modifier
                .fillMaxSize()
                .clip(CircleShape)
                .background(if (picture != null && !isImg) Theme.sunken else tint.copy(alpha = 0.22f)),
            contentAlignment = Alignment.Center,
        ) {
            val bmp = image
            when {
                bmp != null -> Image(bmp, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                picture != null && !isImg -> CircleText(picture, size * 0.58f)
                else -> CircleText(monogram, size * 0.45f, color = tint, weight = FontWeight.Bold)
            }
        }
        if (online) OnlineDotBadge(size, Modifier.align(Alignment.BottomEnd))
    }
}

/**
 * True when a space is still named after its peer, i.e. a 1:1 DM. Only those show the peer's own face: a named topic
 * space that happens to have two members must not show the other member as its avatar. Same rule as Web's
 * isPeerNamedSpace and Apple's avatar resolution.
 */
internal fun Vault.isPeerNamedDm(): Boolean {
    val peerName = peer?.name?.trim().orEmpty()
    return peerName.isNotEmpty() && name.trim().equals(peerName, ignoreCase = true)
}

/** What [SpaceAvatar] draws for a space, so callers that only need to know whether there is an avatar agree with it. */
internal sealed interface SpaceAvatarKind {
    data object LockIcon : SpaceAvatarKind
    data class CustomIcon(val icon: String) : SpaceAvatarKind
    data object Disguise : SpaceAvatarKind
    data object Telegram : SpaceAvatarKind
    data object Peer : SpaceAvatarKind
    data object Monogram : SpaceAvatarKind
    data object Badge : SpaceAvatarKind
}

internal fun resolveSpaceAvatarKind(vault: Vault, locked: Boolean, hasTelegram: Boolean): SpaceAvatarKind {
    val lockedDisplay = if (locked) vault.resolveLockedDisplay(true) else null
    if (lockedDisplay?.showLockIcon == true) return SpaceAvatarKind.LockIcon
    val customIcon = if (lockedDisplay != null) lockedDisplay.icon else vault.chat?.icon?.takeIf { it.isNotBlank() }
    if (customIcon != null) return SpaceAvatarKind.CustomIcon(customIcon)
    if (lockedDisplay?.style == "disguise") return SpaceAvatarKind.Disguise
    if (!locked && hasTelegram) return SpaceAvatarKind.Telegram
    // A locked hidden space must not hint at who is in it.
    if (locked && vault.hidden) return SpaceAvatarKind.Badge
    if (vault.isPeerNamedDm()) return SpaceAvatarKind.Peer
    if ((vault.members ?: 1) > 1) return SpaceAvatarKind.Monogram
    return SpaceAvatarKind.Badge
}

/** A space's avatar in the sidebar or header: custom emoji icon, Telegram photo, peer-named DM avatar, per-space shared monogram, or circular badge icon, plus optional green online dot. */
@Composable
fun SpaceAvatar(
    vault: Vault,
    fallbackIcon: ImageVector,
    size: Dp = 28.dp,
    selected: Boolean = false,
    online: Boolean = false,
    telegramAvatar: String? = null,
    locked: Boolean = false,
) {
    when (val kind = resolveSpaceAvatarKind(vault, locked, hasTelegram = !telegramAvatar.isNullOrBlank())) {
        SpaceAvatarKind.LockIcon -> SpaceBadgeIcon(Icons.Outlined.Lock, size, selected)
        is SpaceAvatarKind.CustomIcon -> Box(Modifier.size(size)) {
            Box(Modifier.fillMaxSize().clip(CircleShape).background(Theme.sunken), contentAlignment = Alignment.Center) {
                CircleText(kind.icon, size * 0.56f)
            }
            if (online) OnlineDotBadge(size, Modifier.align(Alignment.BottomEnd))
        }
        SpaceAvatarKind.Disguise -> SpaceBadgeIcon(fallbackIcon, size, selected)
        SpaceAvatarKind.Telegram -> PersonAvatar(vault.id, vault.name, telegramAvatar, size = size, online = online)
        SpaceAvatarKind.Peer -> {
            val peer = vault.peer!!
            PersonAvatar(peer.id, peer.name, peer.picture, size = size, online = online)
        }
        SpaceAvatarKind.Monogram -> PersonAvatar(vault.id, vault.name, picture = null, size = size, online = online)
        SpaceAvatarKind.Badge -> SpaceBadgeIcon(fallbackIcon, size, selected, showOnline = online)
    }
}

/** A short message at the foot of the screen, with Undo when it can be taken back, or a post-copy format switcher chip. */
@Composable
internal fun ToastView(modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val context = androidx.compose.ui.platform.LocalContext.current
    val toast = model.toast
    val copyOffer = model.copyOffer
    LaunchedEffect(toast?.id) {
        if (toast == null || toast.choices.isNotEmpty()) return@LaunchedEffect
        delay(if (toast.settings || toast.action != null) 7000 else 5000)
        if (model.toast?.id == toast.id) model.toast = null
    }
    LaunchedEffect(copyOffer?.id) {
        if (copyOffer == null) return@LaunchedEffect
        delay(10_000)
        if (model.copyOffer?.id == copyOffer.id) model.copyOffer = null
    }
    val visible = toast != null || copyOffer != null
    AnimatedVisibility(visible, modifier.padding(bottom = 96.dp), enter = slideInVertically { it } + fadeIn(), exit = slideOutVertically { it } + fadeOut()) {
        if (toast != null && toast.choices.isNotEmpty()) {
            Surface(Modifier.padding(horizontal = 16.dp), shape = RoundedCornerShape(22.dp), color = Theme.raised, shadowElevation = 8.dp) {
                Column(Modifier.padding(start = 18.dp, end = 8.dp, top = 14.dp, bottom = 4.dp)) {
                    Text(toast.message, Modifier.padding(end = 10.dp), color = Theme.text)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End), modifier = Modifier.align(Alignment.End)) {
                        for ((name, run) in toast.choices + ("Dismiss" to {})) {
                            TextButton(onClick = { model.toast = null; run() }, contentPadding = PaddingValues(horizontal = 10.dp)) {
                                Text(name, color = if (name == "Dismiss") Theme.muted else Theme.accent, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
            }
        } else if (toast != null) {
            Surface(Modifier.padding(horizontal = 16.dp), shape = RoundedCornerShape(22.dp), color = Theme.raised, shadowElevation = 8.dp) {
                Row(Modifier.padding(horizontal = 18.dp, vertical = 11.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(toast.message, Modifier.weight(1f, fill = false), color = Theme.text)
                    if (toast.settings) Text("Settings", Modifier.clickable { model.toast = null; model.openYourData = true; model.page = Page.Settings }, color = Theme.accent, fontWeight = FontWeight.SemiBold)
                    toast.action?.let { (name, run) -> Text(name, Modifier.clickable { model.toast = null; run() }, color = Theme.accent, fontWeight = FontWeight.SemiBold) }
                    if (toast.undo) Text("Undo", Modifier.clickable { model.toast = null; toast.onUndo?.invoke() ?: model.undo() }, color = Theme.accent, fontWeight = FontWeight.SemiBold)
                }
            }
        } else if (copyOffer != null) {
            Surface(Modifier.padding(horizontal = 16.dp), shape = RoundedCornerShape(22.dp), color = Theme.raised, shadowElevation = 8.dp) {
                CopyChoiceChip(
                    offer = copyOffer,
                    pick = { nextStyle ->
                        writeEntryClip(context, copyOffer.label, nextStyle, copyOffer.markdown, copyOffer.plain, copyOffer.html)
                        model.copyOffer = copyOffer.copy(id = System.nanoTime(), style = nextStyle)
                    },
                    dismiss = { model.copyOffer = null },
                )
            }
        }
    }
}

@Composable
fun SyncBadge() {
    val model = LocalModel.current
    val sync = model.sync ?: return
    val s = model.syncStatus
    val waiting = s.pending
    val changes = if (waiting == 1) "1 change" else "$waiting changes"
    data class SyncInfo(val label: String, val detail: String, val icon: ImageVector, val trouble: Boolean)
    val info = when (s.state) {
        SyncEngine.State.offline -> SyncInfo(
            "Offline",
            if (waiting > 0) "$changes saved on this device will sync when you're back online." else "What you write is saved on this device and syncs when you're back online.",
            Icons.Outlined.CloudOff,
            false,
        )
        SyncEngine.State.signedOut -> SyncInfo(
            "Sign in to sync",
            if (waiting > 0) "$changes saved on this device will sync once you sign in again." else "Sign in again to sync with your other devices.",
            Icons.Outlined.ErrorOutline,
            true,
        )
        SyncEngine.State.error -> SyncInfo(
            "Not synced",
            if (waiting > 0) "$changes couldn't be sent. They're safe on this device, and sending them will be tried again." else "The last sync didn't finish. It will be tried again.",
            Icons.Outlined.ErrorOutline,
            true,
        )
        else -> if (waiting > 0) SyncInfo("Syncing…", "Sending $changes to the server.", Icons.Outlined.CloudSync, false)
        else SyncInfo("Synced", "Everything on this device is on the server too, for your other devices.", Icons.Outlined.CloudDone, false)
    }
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) {
            Icon(
                info.icon,
                "Sync: ${info.label}",
                Modifier.size(20.dp),
                tint = if (info.trouble) Theme.alert else Theme.muted,
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.background(Theme.surface).width(260.dp)) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(info.label, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Theme.text)
                Text(info.detail, fontSize = 13.sp, color = Theme.muted)
                s.lastSyncedAt?.let { whenMs ->
                    Text("Last synced at ${formatMillis(whenMs, date = null)}", fontSize = 12.sp, color = Theme.muted)
                }
                if (s.state != SyncEngine.State.signedOut) {
                    OutlinedButton(
                        onClick = { model.scope.launch { sync.sync() } },
                        enabled = s.state != SyncEngine.State.syncing,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                    ) {
                        Text(if (s.state == SyncEngine.State.syncing) "Syncing…" else "Sync now", fontSize = 13.sp)
                    }
                }
            }
        }
    }
}

/** Inline title-bar search state when a page's search field takes the title's place. */
data class TopBarSearch(val query: String, val placeholder: String, val onQuery: (String) -> Unit, val onClose: () -> Unit)

/**
 * A page's top bar: the drawer's button, its title (or inline search field while searching), and what it offers on the right.
 * `eye` lets the page show the view-only indicator (only while view-only is on).
 */
@Composable
fun TopBar(
    title: String, openDrawer: (() -> Unit)?, subtitle: String? = null, filters: Boolean = true, eye: Boolean = true, status: Boolean = true,
    /** A way back before the title, as a space's back to the list of spaces on a phone. */
    back: (() -> Unit)? = null,
    search: TopBarSearch? = null,
    leading: (@Composable () -> Unit)? = null,
    subtitleColor: Color? = null,
    stackedSubtitle: Boolean = false,
    countPill: Boolean = false,
    onTitleClick: (() -> Unit)? = null,
    actions: @Composable () -> Unit = {},
) {
    val model = LocalModel.current
    // A minimum rather than a fixed height: a stacked subtitle, or a larger font scale, needs room to grow the bar.
    Row(
        Modifier.fillMaxWidth().background(Theme.bg).padding(top = pageTop()).padding(start = 4.dp, end = 8.dp).heightIn(min = 52.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // On a phone every page but the list of spaces has its way back to it.
        val phoneBack = LocalPhoneBack.current
        val goBack = search?.onClose ?: back ?: phoneBack
        if (goBack != null) IconButton(onClick = goBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, if (search != null) "Close search" else "Back", tint = Theme.text) }
        else Spacer(Modifier.width(12.dp))
        if (search != null) {
            val focus = remember { androidx.compose.ui.focus.FocusRequester() }
            LaunchedEffect(Unit) { focus.requestFocus() }
            Row(
                Modifier.weight(1f).heightIn(min = 38.dp).clip(RoundedCornerShape(10.dp)).background(Theme.surface)
                    .border(1.dp, Theme.accent, RoundedCornerShape(10.dp)).padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Theme.muted)
                androidx.compose.foundation.text.BasicTextField(
                    search.query, search.onQuery, Modifier.weight(1f).focusRequester(focus), singleLine = true,
                    textStyle = androidx.compose.ui.text.TextStyle(color = Theme.text, fontSize = 15.sp),
                    cursorBrush = androidx.compose.ui.graphics.SolidColor(Theme.accent),
                    decorationBox = { inner -> if (search.query.isEmpty()) Text(search.placeholder, color = Theme.muted, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis); inner() },
                )
                Box(
                    Modifier.sizeIn(minWidth = 30.dp, minHeight = 30.dp).clip(CircleShape).clickable(onClick = search.onClose),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Close, "Close search", Modifier.size(18.dp), tint = Theme.muted)
                }
            }
            return@Row
        }
        // The tappable title keeps its vertical padding small so a stacked title and subtitle still fit the 52dp bar.
        Row(
            Modifier
                .weight(1f)
                .then(if (onTitleClick != null) Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClick = onTitleClick).padding(horizontal = 4.dp, vertical = 2.dp) else Modifier),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (leading != null) {
                Box(Modifier.padding(end = 8.dp)) { leading() }
            }
            if (subtitle != null && stackedSubtitle) {
                Column(Modifier.weight(1f)) {
                    PageTitle(title)
                    TopBarSubtitle(subtitle, subtitleColor, stacked = true)
                }
            } else {
                PageTitle(title)
                if (subtitle != null) TopBarSubtitle(subtitle, subtitleColor, Modifier.weight(1f, fill = false), countPill = countPill)
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
            // As the web's on every page: the sync state, plus the view-only indicator while active. The journal
            // places its own (`status = false`).
            if (status) {
                SyncBadge()
                if (eye) ViewOnlyIndicator()
            }
            actions()
        }
    }
}

/** A count as the title bars show it, with thousands separators. */
internal fun formatCount(n: Int): String = "%,d".format(n)

/**
 * A title's count or presence line: quiet sunken pill for pure numeric counts, or muted text beside/below the title.
 * A colored subtitle is presence, not a count, so it never becomes a pill.
 */
@Composable
private fun TopBarSubtitle(text: String, color: Color?, modifier: Modifier = Modifier, stacked: Boolean = false, countPill: Boolean = false) {
    if (!stacked && countPill && color == null) {
        Text(
            text,
            modifier
                .padding(start = 8.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(Theme.sunken)
                .padding(horizontal = 8.dp, vertical = 2.dp),
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = Theme.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
        )
        return
    }
    Text(
        text,
        if (stacked) modifier else modifier.padding(start = 10.dp, top = 2.dp),
        fontSize = if (stacked) 12.sp else 14.sp,
        lineHeight = if (stacked) 14.sp else TextUnit.Unspecified,
        fontWeight = FontWeight.Medium,
        color = color ?: Theme.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** The title bar's view-only indicator: shown only while view-only is on; pressing it turns view-only off. */
@Composable
fun ViewOnlyIndicator() {
    val model = LocalModel.current
    if (!model.viewOnly) return
    IconButton(onClick = { model.viewOnly = false }) {
        Icon(Icons.Outlined.Visibility, "Turn off view only", tint = Theme.accent)
    }
}

/** The status bar's height over a page, unless a banner is there. */
@Composable
private fun pageTop(): Dp = if (LocalUnderBanner.current) 0.dp else statusBarTop()

@Composable
fun statusBarTop(): Dp = with(androidx.compose.ui.platform.LocalDensity.current) {
    androidx.compose.foundation.layout.WindowInsets.statusBars.getTop(this).toDp()
}

/**
 * Marks a space seen when it's opened in another layout than the journal's, which marks its own: a space that opens as
 * Photos, Files or a map would otherwise keep its unread badge for good. Only in the layout it opens in, as looking at the
 * photos of a chat isn't reading it. The web's `useSpaceLayoutSeen`.
 */
@Composable
private fun SpaceLayoutSeen(model: AppModel, page: Page) {
    val vault = page.scopedVaultId?.takeIf { it !in model.lockedVaults }?.let(model::vault)
        ?.takeIf { !it.isWithheld && page !is Page.Journal && Page.forSpace(it, false)::class == page::class }
    var opened by remember { mutableStateOf("") }
    LaunchedEffect(vault?.id, if (vault == null) 0 else model.cardsVersion) {
        val justOpened = opened != vault?.id.orEmpty()
        opened = vault?.id.orEmpty()
        if (vault == null) return@LaunchedEffect
        val newest = model.newestIn(vault.id)
        // Marked unread by hand while it's open, it stays so until it's opened again.
        val manual = model.isVaultManuallyUnread(vault.id)
        val counts = (vault.members ?: 1) > 1 || (vault.isChatSpace && !vault.isSavedMessages) || newest.feedAt > 0L
        if (if (manual) justOpened else counts && newest.at > 0L) {
            model.markVaultSeen(vault.id, if (newest.at > 0L) newest.at else System.currentTimeMillis(), newest.feedAt)
        }
    }
}

/** The entry being looked at, over the page; a feed's post on its own page instead, wherever it was opened from. */
@Composable
internal fun OpenEntry(model: AppModel) {
    val id = model.openEntry ?: return
    val post = model.card(id)?.takeIf { it.feed != null }
    if (post == null) EntrySheet(id) { model.openEntry = null }
    else LaunchedEffect(id) { model.openFeedPost(post) }
}
