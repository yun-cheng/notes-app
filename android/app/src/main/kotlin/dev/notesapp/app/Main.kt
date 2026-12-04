package dev.notesapp.app

import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.FilterList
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.CloudSync
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Label
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Timeline
import androidx.compose.material.icons.outlined.WbSunny
import androidx.compose.material3.Button
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Account
import dev.notesapp.core.Card
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.material.icons.outlined.Menu

@Composable
fun Root() {
    val model = LocalModel.current
    Box(Modifier.fillMaxSize().background(Theme.bg)) {
        when (model.phase) {
            AppModel.Phase.loading -> {}
            AppModel.Phase.signedOut -> SignInView()
            AppModel.Phase.signedIn -> if (model.addingAccount) SignInView() else androidx.compose.foundation.layout.BoxWithConstraints {
                // A tablet or an unfolded phone shows the sidebar beside the page, as the web app does on a wide screen.
                if (maxWidth >= 840.dp) WideFrame() else PhoneFrame()
            }
        }
    }
}

/** On a phone, the way back to the list of spaces from any other page, which its top bar shows as an arrow. */
val LocalPhoneBack = androidx.compose.runtime.staticCompositionLocalOf<(() -> Unit)?> { null }

/**
 * The phone's frame, as the web app's there: no tabs. It opens on the list of spaces, its only way around (Spaces,
 * Views and Tags), with Search in its top bar and New note (into Quick notes) floating at its foot. Any other page, a
 * space or a view, fills the screen with an arrow back to the list; Tags and spaces is in a sheet on the pages that
 * have it.
 */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
fun PhoneFrame() {
    val model = LocalModel.current
    var filtersOpen by remember { mutableStateOf(false) }
    // As the web's on a phone: no sidebar, but Tags and spaces in the title bar, opening its pages, groups, tags and
    // spaces in a sheet.
    val openDrawer: (() -> Unit)? = { filtersOpen = true }
    val page = model.page
    val filter = (page as? Page.Journal)?.filter
    // The list of spaces shows for the bare journal: no stream mixes every space.
    val onList = filter?.mixesSpaces == true
    val home = { model.page = Page.Journal(StreamFilter(sort = filter?.sort ?: StreamFilter.Sort.Written)) }
    BackHandler(!onList, home)
    if (filtersOpen) androidx.compose.material3.ModalBottomSheet({ filtersOpen = false }, containerColor = Theme.bg, sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Sidebar(onPick = { filtersOpen = false }, phone = true)
    }
    Box(Modifier.fillMaxSize().background(Theme.bg)) {
        if (onList) SpacesHome()
        else androidx.compose.runtime.CompositionLocalProvider(LocalPhoneBack provides home) { PageView(page, openDrawer) }
        ToastView(Modifier.align(Alignment.BottomCenter).padding(bottom = if (onList) 144.dp else 0.dp))
    }
    model.openEntry?.let { EntrySheet(it) { model.openEntry = null } }
    model.panel?.let { EntryPanelView(it) { model.panel = null } }
}

/**
 * A phone's first page: its spaces, in their folders, with the views and tags beside them, as the sidebar has them, the
 * switch between them as its tabs at the foot; Search in its top bar and New note floating over the tabs, into Quick notes.
 */
@Composable
fun SpacesHome() {
    val model = LocalModel.current
    Box(Modifier.fillMaxSize().background(Theme.bg)) {
        Column(Modifier.fillMaxSize()) {
            TopBar("Spaces", {}, filters = false, eye = false) {
                androidx.compose.material3.IconButton(onClick = { model.page = Page.Search }) { Icon(Icons.Outlined.Search, "Search", tint = Theme.text) }
            }
            Box(Modifier.weight(1f)) { Sidebar(onPick = {}, phone = true, home = true) }
        }
        androidx.compose.material3.FloatingActionButton(
            onClick = { model.newNote() },
            Modifier.align(Alignment.BottomEnd).navigationBarsPadding().padding(end = 18.dp, bottom = 18.dp + 64.dp),
            containerColor = Theme.accent,
            contentColor = Theme.onAccent,
        ) { Icon(Icons.Outlined.Edit, "New note") }
    }
}

/** A wide screen's frame: the sidebar always beside the page, as the web app's. */
@Composable
fun WideFrame() {
    val model = LocalModel.current
    Row(Modifier.fillMaxSize().background(Theme.bg).navigationBarsPadding()) {
        Box(Modifier.width(280.dp).fillMaxSize().padding(top = statusBarTop())) { Sidebar(onPick = {}) }
        androidx.compose.material3.VerticalDivider(color = Theme.line)
        Box(Modifier.weight(1f)) {
            PageView(model.page, null)
            ToastView(Modifier.align(Alignment.BottomCenter))
        }
    }
    model.openEntry?.let { EntrySheet(it) { model.openEntry = null } }
    model.panel?.let { EntryPanelView(it) { model.panel = null } }
}

/** The page the main column shows. */
@Composable
fun PageView(page: Page, openDrawer: (() -> Unit)?) {
    val model = LocalModel.current
    // Pages that need every card wait while they're read at launch: the journal shows the newest meanwhile.
    if (!model.loaded && page !is Page.Journal && page != Page.Settings && page != Page.Vaults && page != Page.History) {
        Column(Modifier.fillMaxSize().background(Theme.bg)) {
            TopBar(destinations.firstOrNull { it.page == page }?.title ?: "", openDrawer)
            LoadingNotes()
        }
        return
    }
    when (page) {
        // On a wide screen the bare journal opens the space last open here, or Quick notes, as no stream mixes every
        // space. (A phone shows its list of spaces instead.)
        is Page.Journal -> if (page.filter.mixesSpaces) {
            val home = model.homeSpace
            LaunchedEffect(home) { if (home != null) model.page = Page.Journal(page.filter.copy(vaultId = home)) }
            Box(Modifier.fillMaxSize().background(Theme.bg))
        } else androidx.compose.runtime.key(page.filter) { JournalView(page.filter, openDrawer) }
        Page.Trash -> TrashPage(openDrawer)
        Page.History -> HistoryPage(openDrawer)
        Page.Calendar -> CalendarPage(openDrawer)
        Page.Timeline -> TimelinePage(openDrawer)
        Page.Photos -> PhotosPage(openDrawer)
        Page.Links -> LinksPage(openDrawer)
        Page.Files -> FilesPage(openDrawer)
        Page.Tags -> TagsPage(openDrawer)
        Page.Vaults -> VaultsPage(openDrawer)
        Page.Settings -> SettingsPage(openDrawer)
        Page.Search -> SearchPage(openDrawer)
    }
}

/** A page to go to by name, with its icon. `listed` ones are in the sidebar's list of pages. */
class Destination(val key: String, val title: String, val icon: ImageVector, val page: Page, val listed: Boolean = true)

/** Every page with a name, in the sidebar's order: the sidebar and the drawer take them from here. */
val destinations = listOf(
    // No longer a view of its own (no stream mixes every space): it opens the list of spaces, or a space.
    Destination("journal", "Journal", Icons.AutoMirrored.Outlined.Article, Page.Journal(), listed = false),
    // First of Views, as the web's: open todos due by today, across the spaces in the folder picked.
    Destination("today", "Today", Icons.Outlined.WbSunny, Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today))),
    Destination("history", "History", Icons.Outlined.History, Page.History),
    Destination("calendar", "Calendar", Icons.Outlined.CalendarMonth, Page.Calendar),
    Destination("timeline", "Timeline", Icons.Outlined.Timeline, Page.Timeline),
    Destination("photos", "Photos", Icons.Outlined.Photo, Page.Photos),
    Destination("links", "Links", Icons.Outlined.Link, Page.Links),
    Destination("files", "Files", Icons.Outlined.InsertDriveFile, Page.Files),
    Destination("archive", "Archive", Icons.Outlined.Archive, Page.Journal(StreamFilter(archived = true))),
    Destination("trash", "Trash", Icons.Outlined.Delete, Page.Trash),
    Destination("tags", "All tags", Icons.Outlined.Label, Page.Tags, listed = false),
    Destination("vaults", "Manage spaces", Icons.Outlined.Layers, Page.Vaults, listed = false),
    Destination("settings", "Backup & settings", Icons.Outlined.Tune, Page.Settings, listed = false),
    Destination("search", "Search", Icons.Outlined.Search, Page.Search, listed = false),
)

fun destination(key: String) = destinations.first { it.key == key }

/**
 * The sidebar, as the web app's: New note, the pages, tag groups with their tags, other tags, vaults, and the account
 * at the foot.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Sidebar(
    onPick: () -> Unit, phone: Boolean = false,
    /** The phone's first page, its list of spaces: the switch between Spaces, Views and Tags as its tabs, a page for each folder, and no Done. */
    home: Boolean = false,
) {
    val model = LocalModel.current
    val index = model.index
    fun go(p: Page) { model.page = p; onPick() }
    val filter = (model.page as? Page.Journal)?.filter
    val archived = index.live.count { it.isEntry && it.archived }
    var showFolders by remember { mutableStateOf(false) }
    val rawVaults = model.shownVaults
    val previews = remember(rawVaults, model.cardsVersion, model.lockedVaults, model.sharedInto) { model.vaultPreviews() }
    val sortedVaults = rawVaults.sortedWith(
        compareByDescending<dev.notesapp.core.Vault> { (it.pinned_at ?: 0L) > 0L }
            .thenByDescending { it.pinned_at ?: 0L }
            .thenByDescending { previews[it.id]?.lastAt ?: 0L }
    )
    // The folder picked also keeps the views across spaces to its spaces (`AppModel.scoped`).
    val validFolder = model.pickedFolder.id
    val activeTab = when (Settings.sidebarTab) {
        "vaults", "views", "tags" -> Settings.sidebarTab
        else -> if (rawVaults.size > 1) "vaults" else "views"
    }
    val totalUnread = rawVaults.sumOf { model.unreadCount(it) }
    val tabsRow = @Composable {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            SidebarTabButton(
                "Spaces", Icons.Outlined.Layers, activeTab == "vaults",
                badge = totalUnread, dot = activeTab != "vaults" && totalUnread == 0 && filter?.vaultId != null,
                modifier = Modifier.weight(1f),
            ) { Settings.sidebarTabAs("vaults") }
            SidebarTabButton(
                "Views", Icons.AutoMirrored.Outlined.Article, activeTab == "views",
                badge = 0, dot = false,
                modifier = Modifier.weight(1f),
            ) { Settings.sidebarTabAs("views") }
            SidebarTabButton(
                "Tags", Icons.Outlined.Label, activeTab == "tags",
                badge = 0, dot = activeTab != "tags" && filter?.tagId != null,
                modifier = Modifier.weight(1f),
            ) { Settings.sidebarTabAs("tags") }
        }
    }
    val spacesIn = { folderId: String -> dev.notesapp.core.FolderTab.spaces(folderId, sortedVaults, model.chatFolders) }
    val folderTabs = model.folderTabs
    // On the phone's list of spaces, a page for each folder, as a chat app's folders: a swipe across the list goes to
    // the next folder or the one before, following the finger, as the web's `useFolderSwipe` does.
    val paged = home && activeTab == "vaults" && sortedVaults.size > 1 && folderTabs.size > 1
    val pager = androidx.compose.foundation.pager.rememberPagerState(initialPage = folderTabs.indexOfFirst { it.id == validFolder }.coerceAtLeast(0)) { folderTabs.size }
    val pagerScope = androidx.compose.runtime.rememberCoroutineScope()
    val pickFolder = { id: String ->
        val i = folderTabs.indexOfFirst { it.id == id }
        if (paged && i >= 0) pagerScope.launch { pager.animateScrollToPage(i) } else Settings.chatFolderAs(id)
        Unit
    }
    if (paged) {
        // The page settled on is the folder picked, and a folder picked elsewhere (Search every space) turns the page.
        LaunchedEffect(pager.settledPage) { folderTabs.getOrNull(pager.settledPage)?.let { if (it.id != validFolder) Settings.chatFolderAs(it.id) } }
        LaunchedEffect(validFolder) { val i = folderTabs.indexOfFirst { it.id == validFolder }; if (i >= 0 && i != pager.settledPage) pager.animateScrollToPage(i) }
    }
    val folderTabsRow = @Composable {
        Row(
            Modifier
                .fillMaxWidth()
                .background(Theme.bg)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 6.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for ((tid, label) in model.folderTabs.map { it.id to it.label }) {
                val active = validFolder == tid
                Box(
                    Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (active) Theme.accent else Theme.surface)
                        .border(1.dp, if (active) Theme.accent else Theme.line, RoundedCornerShape(999.dp))
                        .clickable { pickFolder(tid) }
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(
                        label,
                        fontSize = 11.5.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (active) Theme.onAccent else Theme.muted,
                    )
                }
            }
            Box(
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .border(1.dp, Theme.line, RoundedCornerShape(999.dp))
                    .clickable { showFolders = true }
                    .padding(horizontal = 7.dp, vertical = 4.dp),
            ) {
                Icon(Icons.Outlined.Add, "Manage folders", Modifier.size(14.dp), tint = Theme.muted)
            }
        }
    }
    val spaceItems: androidx.compose.foundation.lazy.LazyListScope.(String) -> Unit = { folderId ->
        items(spacesIn(folderId), key = { "v:${it.id}" }) { vault ->
            val selected = filter?.vaultId == vault.id
            ChatVaultRow(
                vault,
                previews[vault.id],
                selected,
                model.unreadCount(vault),
                vault.id in model.lockedVaults,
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
            ) {
                // Opens the space as it is, in the order the journal has: no stream mixes every space, so
                // picking it again leaves it open.
                go(Page.Journal(StreamFilter(sort = filter?.sort ?: StreamFilter.Sort.Written, vaultId = vault.id)))
            }
        }
        if (spacesIn(folderId).isEmpty()) {
            item(key = "folder-empty") {
                Text("No spaces in this folder.", Modifier.padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 12.sp, color = Theme.muted)
            }
        }
        item { destination("vaults").let { d -> SideRow(d.title, null, model.page == d.page, quiet = true) { go(d.page) } } }
    }
    Column(Modifier.fillMaxSize()) {
        if (paged) {
            folderTabsRow()
            androidx.compose.foundation.pager.HorizontalPager(pager, Modifier.weight(1f), key = { folderTabs[it].id }) { page ->
                LazyColumn(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentPadding = androidx.compose.foundation.layout.PaddingValues(top = 4.dp, bottom = 96.dp)) {
                    spaceItems(folderTabs[page].id)
                }
            }
        } else LazyColumn(Modifier.weight(1f).padding(horizontal = 10.dp), contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 12.dp)) {
            // On a phone, as the web's Tags and vaults sheet: only the pages, groups, tags and vaults (New note, the settings
            // and the account are in the tabs and the account button there).
            if (!phone) item {
                Text("Notes", Modifier.padding(start = 10.dp, bottom = 10.dp), fontFamily = Theme.titleFont, fontWeight = FontWeight.SemiBold, fontSize = 24.sp, color = Theme.text)
                Button(onClick = { model.newNote(); onPick() }, Modifier.fillMaxWidth().padding(bottom = 8.dp)) { Text("New note") }
            }
            when (activeTab) {
                "views" -> {
                    items(destinations.filter { it.listed }, key = { "p:${it.key}" }) { d ->
                        when (d.key) {
                            // The Archive is the journal narrowed to archived entries, whatever else it's narrowed by.
                            "archive" -> SideRow(d.title, d.icon, filter?.archived == true, archived) { go(d.page) }
                            "trash" -> SideRow(d.title, d.icon, model.page == d.page, index.trash.size) { go(d.page) }
                            else -> SideRow(d.title, d.icon, model.page == d.page) { go(d.page) }
                        }
                    }
                }
                "tags" -> {
                    for (group in index.tagGroups.groups) {
                        val id = "group:${group.id}"
                        item { SideHeader(group.title, id) }
                        items(group.members.filter { !Settings.isFolded(id) || filter?.tagId == it.id }, key = { "g${group.id}:${it.id}" }) { tag -> TagRow(tag, filter?.tagId == tag.id) { go(Page.Journal(StreamFilter(tagId = tag.id))) } }
                    }
                    // As the web's: pinned tags outside a group, and the one the journal is narrowed to.
                    item { SideHeader("Tags", "tags") }
                    val pinned = index.pinnedTags.filter { index.tagGroups.groupOf[it.id] == null }
                    val narrowedTo = filter?.tagId
                    val tagsShown = if (narrowedTo == null || pinned.any { it.id == narrowedTo } || index.tagGroups.groupOf[narrowedTo] != null) pinned else pinned + index.tags.filter { it.id == narrowedTo }
                    items(tagsShown.filter { !Settings.isFolded("tags") || it.id == narrowedTo }, key = { "t:${it.id}" }) { tag -> TagRow(tag, filter?.tagId == tag.id) { go(Page.Journal(StreamFilter(tagId = tag.id))) } }
                    if (!Settings.isFolded("tags") || model.page == Page.Tags) item { destination("tags").let { d -> SideRow(d.title, null, model.page == d.page, quiet = true) { go(d.page) } } }
                }
                else -> {
                    // Spaces tab: the folder tabs, pinned at the top as the list scrolls so another folder is a press away,
                    // then the spaces, pinned first and then by activity, chat-style, then Manage spaces.
                    if (sortedVaults.size > 1) stickyHeader(key = "folder-tabs") { folderTabsRow() }
                    spaceItems(validFolder)
                }
            }
        }
        if (showFolders) ChatFoldersDialog(rawVaults) { showFolders = false }
        HorizontalDivider(color = Theme.line)
        // At the foot everywhere: on the phone's list of spaces, its tabs, over the system's navigation bar.
        if (home) {
            Box(Modifier.fillMaxWidth().background(Theme.surface).navigationBarsPadding()) { tabsRow() }
            return@Column
        }
        tabsRow()
        if (phone) {
            HorizontalDivider(color = Theme.line)
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).navigationBarsPadding()) {
                Spacer(Modifier.weight(1f))
                androidx.compose.material3.OutlinedButton(onClick = onPick) { Text("Done") }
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
                    Icon(Icons.Outlined.Tune, "Backup & settings", Modifier.size(19.dp), tint = if (onSettings) Theme.accent else Theme.muted)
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
    onClick: () -> Unit,
) {
    Column(
        modifier
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) Theme.accentSoft else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(vertical = 5.dp, horizontal = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(Modifier.width(38.dp).height(22.dp), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(18.dp), tint = if (selected) Theme.accent else Theme.muted)
            if (badge > 0) {
                Text(
                    if (badge > 99) "99+" else "$badge",
                    Modifier
                        .align(Alignment.TopEnd)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Theme.accent)
                        .padding(horizontal = 4.dp),
                    color = Theme.onAccent,
                    fontSize = 9.5.sp,
                    fontWeight = FontWeight.Bold,
                    lineHeight = 13.sp,
                )
            } else if (dot) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .padding(end = 6.dp, top = 1.dp)
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(Theme.accent),
                )
            }
        }
        Text(
            label,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) Theme.accent else Theme.muted,
            maxLines = 1,
        )
    }
}

/** The account's picture in a phone's title bar, as the web's: its menu has the account, the others to switch to, Add another account, Backup & settings and Sign out. */
@Composable
fun AccountButton() {
    val model = LocalModel.current
    val account = model.account ?: return
    var open by remember { mutableStateOf(false) }
    Box {
        Box(Modifier.size(40.dp).clip(androidx.compose.foundation.shape.CircleShape).clickable { open = true }, contentAlignment = Alignment.Center) { Avatar(account, 30.dp) }
        DropdownMenu(open, { open = false }, containerColor = Theme.raised) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Avatar(account, 32.dp)
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(account.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Theme.text)
                        if (account.email.lowercase().endsWith(".test")) Text("DEMO", Modifier.clip(RoundedCornerShape(50)).background(Theme.alert.copy(alpha = 0.18f)).padding(horizontal = 6.dp, vertical = 1.dp), fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Theme.alert)
                    }
                    Text(account.email, fontSize = 12.sp, color = Theme.muted)
                }
            }
            HorizontalDivider(color = Theme.line)
            val others = model.accounts.filter { it.id != account.id }
            if (others.isNotEmpty()) {
                Text("Switch to", Modifier.padding(horizontal = 14.dp, vertical = 4.dp), fontSize = 12.sp, color = Theme.muted)
                for (other in others) DropdownMenuItem(text = { Text("${other.name} (${other.email})") }, onClick = { open = false; model.switchTo(other) }, leadingIcon = { Avatar(other, 22.dp) })
            }
            DropdownMenuItem(text = { Text("Add another account") }, onClick = { open = false; model.addingAccount = true }, leadingIcon = { Icon(Icons.Outlined.Add, null) })
            DropdownMenuItem(text = { Text("Backup & settings") }, onClick = { open = false; model.page = Page.Settings }, leadingIcon = { Icon(Icons.Outlined.Tune, null) })
            DropdownMenuItem(text = { Text("Sign out") }, onClick = { open = false; model.signOut() }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Logout, null) })
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatVaultRow(
    vault: dev.notesapp.core.Vault,
    preview: AppModel.VaultPreview?,
    selected: Boolean,
    badge: Int,
    locked: Boolean,
    onPinToggle: () -> Unit,
    onClick: () -> Unit,
) {
    val shared = (vault.members ?: 1) > 1
    val icon = when {
        locked -> Icons.Outlined.Lock
        shared -> Icons.Outlined.ChatBubbleOutline
        vault.isQuickNotes(LocalModel.current.accountId) -> Icons.Outlined.Description
        else -> Icons.Outlined.Inbox
    }
    val muted = shared && (vault.notify?.isMuted() ?: false)
    val pinned = (vault.pinned_at ?: 0L) > 0L
    var menuOpen by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(if (selected) Theme.accentSoft else androidx.compose.ui.graphics.Color.Transparent)
                .combinedClickable(onClick = onClick, onLongClick = { menuOpen = true })
                .padding(horizontal = 10.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(icon, null, Modifier.padding(top = 2.dp).size(18.dp), tint = if (selected) Theme.accent else Theme.muted)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        vault.name,
                        Modifier.weight(1f),
                        fontSize = 14.sp,
                        fontWeight = if (badge > 0 || selected) FontWeight.SemiBold else FontWeight.Normal,
                        color = Theme.text,
                        maxLines = 1,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                    )
                    if (muted) Icon(Icons.Outlined.NotificationsOff, "Muted", Modifier.size(12.dp), tint = Theme.muted)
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
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                    )
                    if (pinned) Icon(Icons.Outlined.PushPin, "Pinned", Modifier.size(12.dp), tint = Theme.accent)
                    if (badge > 0) {
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(Theme.accent)
                                .padding(horizontal = 6.dp, vertical = 1.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text("$badge", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Theme.onAccent)
                        }
                    }
                }
            }
        }
        DropdownMenu(menuOpen, { menuOpen = false }, containerColor = Theme.raised) {
            DropdownMenuItem(
                text = { Text(if (pinned) "Unpin space" else "Pin space") },
                leadingIcon = { Icon(Icons.Outlined.PushPin, null) },
                onClick = { menuOpen = false; onPinToggle() },
            )
        }
    }
}

@Composable
private fun ChatFoldersDialog(visibleVaults: List<dev.notesapp.core.Vault>, onDismiss: () -> Unit) {
    val model = LocalModel.current
    var editingId by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf("") }
    var picked by remember { mutableStateOf<Set<String>>(emptySet()) }

    fun reset() {
        editingId = null; name = ""; picked = emptySet()
    }

    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Folders") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Group spaces and shared rooms into custom tabs. Synced across all your devices.", fontSize = 12.sp, color = Theme.muted)
                for (f in model.chatFolders) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(Theme.sunken)
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(f.name, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                            Text("${f.vaultIds.size} ${if (f.vaultIds.size == 1) "space" else "spaces"}", fontSize = 12.sp, color = Theme.muted)
                        }
                        androidx.compose.material3.TextButton(onClick = { editingId = f.id; name = f.name; picked = f.vaultIds.toSet() }) { Text("Edit") }
                        androidx.compose.material3.TextButton(onClick = {
                            model.saveChatFolders(model.chatFolders.filter { it.id != f.id })
                            if (editingId == f.id) reset()
                        }) { Text("Delete", color = Theme.alert) }
                    }
                }
                HorizontalDivider(color = Theme.line)
                Text(if (editingId == null) "New folder" else "Edit folder", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
                androidx.compose.material3.OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(40) },
                    placeholder = { Text("Folder name (e.g. Work, Family)…") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                for (v in visibleVaults) {
                    val checked = v.id in picked
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable { picked = if (checked) picked - v.id else picked + v.id }
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        androidx.compose.material3.Checkbox(checked = checked, onCheckedChange = { picked = if (it) picked + v.id else picked - v.id })
                        Text(v.name + if ((v.members ?: 1) > 1) " (${v.members} members)" else "", color = Theme.text, fontSize = 14.sp)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        enabled = name.trim().isNotEmpty() && picked.isNotEmpty(),
                        onClick = {
                            val clean = name.trim()
                            val ids = picked.toList()
                            if (editingId != null) {
                                model.saveChatFolders(model.chatFolders.map { if (it.id == editingId) dev.notesapp.core.ChatFolder(it.id, clean, ids) else it })
                                model.say("Updated “$clean”")
                            } else {
                                val fid = "f-${java.util.UUID.randomUUID().toString().take(8)}"
                                model.saveChatFolders(model.chatFolders + dev.notesapp.core.ChatFolder(fid, clean, ids))
                                model.say("Created folder “$clean”")
                            }
                            reset()
                        },
                    ) { Text(if (editingId == null) "Add folder" else "Save folder") }
                    if (editingId != null) androidx.compose.material3.OutlinedButton(onClick = ::reset) { Text("Cancel") }
                }
            }
        },
        containerColor = Theme.raised,
        confirmButton = { androidx.compose.material3.TextButton(onClick = onDismiss) { Text("Done") } },
    )
}

@Composable
private fun TagRow(tag: Card, selected: Boolean, onClick: () -> Unit) {
    val model = LocalModel.current
    // Every entry it's on, archived and templates too, as the web counts.
    val count = model.index.backlinks[tag.id]?.count { it.kind == dev.notesapp.core.Backlink.Kind.tag } ?: 0
    SideRow(tag.displayTitle, Icons.Outlined.Label, selected, count, tint = tag.color?.let { Theme.tint(it) }, onClick = onClick)
}

/** A section's name; with `fold`, pressed to fold it, as the web's: folded, it keeps only the choice in use in sight. */
@Composable
fun SideHeader(text: String, fold: String? = null) {
    Row(
        Modifier.padding(start = 10.dp, top = 16.dp, bottom = 4.dp).then(if (fold != null) Modifier.clickable { Settings.toggleFolded(fold) } else Modifier),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Theme.muted)
        if (fold != null) Icon(if (Settings.isFolded(fold)) Icons.AutoMirrored.Outlined.KeyboardArrowRight else Icons.Outlined.KeyboardArrowDown, null, Modifier.size(14.dp), tint = Theme.muted)
    }
}

@Composable
fun SideRow(title: String, icon: ImageVector?, selected: Boolean, count: Int? = null, badge: Int? = null, quiet: Boolean = false, tint: Color? = null, onClick: () -> Unit) {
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
                color = Theme.onAccent, fontSize = 11.sp, fontWeight = FontWeight.Bold,
            )
        } else if (count != null && count > 0) {
            Text("$count", color = Theme.muted, fontSize = 13.sp)
        }
    }
}

/** The account at the foot of the sidebar: who's signed in, with switching, Settings and signing out behind it. */
@Composable
fun AccountBadge(onPick: () -> Unit) {
    val model = LocalModel.current
    val account = model.account ?: return
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.fillMaxWidth().clickable { open = true }.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Avatar(account, 32.dp)
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(account.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Theme.text, maxLines = 1)
                    // The demo account carries the web's DEMO tag.
                    if (account.email.lowercase().endsWith(".test")) Text("DEMO", Modifier.clip(RoundedCornerShape(50)).background(Theme.alert.copy(alpha = 0.18f)).padding(horizontal = 6.dp, vertical = 1.dp), fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Theme.alert)
                }
                Text(account.email, fontSize = 12.sp, color = Theme.muted, maxLines = 1)
            }
            SyncBadge()
        }
        DropdownMenu(open, { open = false }) {
            for (other in model.accounts) {
                DropdownMenuItem(
                    text = { Text("${other.name} (${other.email})") }, onClick = { open = false; model.switchTo(other) },
                    leadingIcon = { if (other.id == account.id) Icon(Icons.Outlined.CheckCircle, null, tint = Theme.accent) else Avatar(other, 22.dp) },
                )
            }
            DropdownMenuItem(text = { Text("Add another account") }, onClick = { open = false; model.addingAccount = true; onPick() })
            HorizontalDivider()
            DropdownMenuItem(text = { Text("Backup & settings") }, onClick = { open = false; model.page = Page.Settings; onPick() })
            if (model.openVaults.isNotEmpty()) DropdownMenuItem(text = { Text("Lock private spaces") }, onClick = { open = false; model.lockAll() })
            HorizontalDivider()
            DropdownMenuItem(text = { Text("Sign out", color = Theme.alert) }, onClick = { open = false; model.signOut() })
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
    private val cache = object : android.util.LruCache<String, ImageBitmap>(24 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
    }
    private val failed = mutableSetOf<String>()
    private val loading = mutableMapOf<String, kotlinx.coroutines.CompletableDeferred<ImageBitmap?>>()

    suspend fun load(url: String): ImageBitmap? {
        cache.get(url)?.let { return it }
        if (url in failed) return null
        loading[url]?.let { return it.await() }
        val waiting = kotlinx.coroutines.CompletableDeferred<ImageBitmap?>()
        loading[url] = waiting
        val image = withContext(Dispatchers.IO) {
            runCatching {
                val c = URI(url).toURL().openConnection()
                c.connectTimeout = 10_000
                c.readTimeout = 15_000
                val bytes = c.getInputStream().use { it.readBytes() }
                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= EDGE) sample *= 2
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
            }.getOrNull()
        }
        if (image != null) cache.put(url, image) else failed.add(url)
        loading.remove(url)
        waiting.complete(image)
        return image
    }
}

/** An account's Google photo, or its first letter. */
@Composable
fun Avatar(account: Account, size: Dp) {
    val image by produceState<ImageBitmap?>(null, account.picture) { value = account.picture?.let { WebImages.load(it) } }
    Box(Modifier.size(size).clip(CircleShape).background(Color(0xFFED8C73)), contentAlignment = Alignment.Center) {
        val i = image
        if (i != null) Image(i, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else Text(account.name.take(1).uppercase(), color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = (size.value * 0.45f).sp)
    }
}

/** A short message at the foot of the screen, with Undo when it can be taken back. */
@Composable
fun ToastView(modifier: Modifier = Modifier) {
    val model = LocalModel.current
    val toast = model.toast
    LaunchedEffect(toast?.id) {
        if (toast == null) return@LaunchedEffect
        delay(5000)
        if (model.toast?.id == toast.id) model.toast = null
    }
    AnimatedVisibility(toast != null, modifier.padding(bottom = 96.dp), enter = slideInVertically { it } + fadeIn(), exit = slideOutVertically { it } + fadeOut()) {
        val t = toast ?: return@AnimatedVisibility
        Surface(shape = RoundedCornerShape(50), color = Theme.raised, shadowElevation = 8.dp) {
            Row(Modifier.padding(horizontal = 18.dp, vertical = 11.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(t.message, color = Theme.text)
                if (t.undo) Text("Undo", Modifier.clickable { model.toast = null; model.undo() }, color = Theme.accent, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
fun SyncBadge() {
    val model = LocalModel.current
    val sync = model.sync ?: return
    val s = model.syncStatus
    val (label, icon) = when (s.state) {
        SyncEngine.State.offline -> "Offline" to Icons.Outlined.CloudOff
        SyncEngine.State.signedOut -> "Sign in to sync" to Icons.Outlined.ErrorOutline
        SyncEngine.State.error -> "Not synced" to Icons.Outlined.ErrorOutline
        else -> if (s.pending > 0) "Syncing…" to Icons.Outlined.CloudSync else "Synced" to Icons.Outlined.CloudDone
    }
    Icon(icon, label, Modifier.size(18.dp).clickable { model.scope.launch { sync.sync() } }, tint = Theme.muted)
}

/** A page's top bar: the drawer's button, its title, and what it offers on the right. */
@Composable
fun TopBar(
    title: String, openDrawer: (() -> Unit)?, subtitle: String? = null, filters: Boolean = true, eye: Boolean = true, status: Boolean = true,
    /** A way back before the title, as a space's back to the list of spaces on a phone. */
    back: (() -> Unit)? = null,
    /** The account's picture on a phone, which shows on the list of spaces only. */
    account: Boolean = true,
    actions: @Composable () -> Unit = {},
) {
    val model = LocalModel.current
    Row(
        Modifier.fillMaxWidth().background(Theme.bg).padding(top = statusBarTop()).padding(start = 4.dp, end = 8.dp).height(52.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // On a phone every page but the list of spaces has its way back to it.
        val phoneBack = LocalPhoneBack.current
        val goBack = back ?: phoneBack
        if (goBack != null) androidx.compose.material3.IconButton(onClick = goBack) { Icon(androidx.compose.material.icons.Icons.AutoMirrored.Outlined.ArrowBack, "All spaces", tint = Theme.text) }
        else Spacer(Modifier.width(12.dp))
        Row(Modifier.weight(1f), verticalAlignment = Alignment.Bottom) {
            // The name first, the count or members in the room left after it.
            PageTitle(title)
            if (subtitle != null) Text(subtitle, Modifier.weight(1f, fill = false).padding(start = 10.dp, bottom = 3.dp), fontSize = 15.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.Medium, color = Theme.muted, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
            // As the web's on every page: the sync state, and the eye where something can be changed. The journal
            // places its own (`status = false`).
            if (status) {
                SyncBadge()
                if (eye) androidx.compose.material3.IconButton(onClick = { model.viewOnly = !model.viewOnly }) {
                    Icon(Icons.Outlined.Visibility, if (model.viewOnly) "Turn off view only" else "View only", tint = if (model.viewOnly) Theme.accent else Theme.muted)
                }
            }
            actions()
            // A phone's, as the web's there: Tags and vaults on the pages that have it, and the account's picture.
            if (openDrawer != null) {
                if (filters) {
                    val narrowed = (model.page as? Page.Journal)?.filter?.let { it.tagId != null || it.vaultId != null } == true
                    androidx.compose.material3.IconButton(onClick = openDrawer) { Icon(Icons.Outlined.FilterList, "Tags and spaces", tint = if (narrowed) Theme.accent else Theme.text) }
                }
                // Only on the list of spaces, as the web's, leaving the other pages' titles room.
                if (account && phoneBack == null) AccountButton()
            }
        }
    }
}

@Composable
fun statusBarTop(): Dp = with(androidx.compose.ui.platform.LocalDensity.current) {
    androidx.compose.foundation.layout.WindowInsets.statusBars.getTop(this).toDp()
}
