package dev.notesapp.app

import android.net.ConnectivityManager
import android.net.Network
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.absoluteValue
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.MapBounds
import dev.notesapp.core.MapCluster
import dev.notesapp.core.MapClusters
import dev.notesapp.core.MapPoint
import dev.notesapp.core.MapPoints
import dev.notesapp.core.MapShown
import dev.notesapp.core.MediaEntry
import dev.notesapp.core.MediaPatch
import dev.notesapp.core.PhotoFacts
import dev.notesapp.core.PhotoMeta
import dev.notesapp.core.PhotoPlace
import dev.notesapp.core.PhotoStackSlot
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Town
import kotlinx.coroutines.launch

/** What to show on the Map from elsewhere (Show on map): the place, and the entry or photo to mark there. */
class MapFocus(val place: PhotoPlace, val cardId: String? = null, val photoId: String? = null) {
    companion object {
        /** Near enough to see the neighbourhood, as the web's. */
        const val ZOOM = 14.0
    }
}

/** Opens the Map at a place, over whatever was open. */
fun AppModel.showOnMap(place: PhotoPlace, cardId: String? = null, photoId: String? = null) {
    openEntry = null
    mapFocus = MapFocus(place, cardId, photoId)
    page = Page.Map()
}

/** Where an entry goes on the Map, and the photo whose place it is: where it was written, else where its first photo with a place was taken. */
fun AppModel.placeOf(card: Card): Pair<PhotoPlace, String?>? {
    val points = MapPoints.of(listOf(card), places = photoPlaces)
    points.firstOrNull { !it.isPhoto }?.let { return it.place to null }
    return (listOf(card.content) + card.morePages).flatMap { Doc.media(it) }.firstNotNullOfOrNull { m -> points.firstOrNull { it.id == m.id } }?.let { it.place to it.id }
}

/** Where a photo or video was taken, set by hand: in this account's own record, so an old block's is cleared. */
fun AppModel.savePlaceOfPhoto(id: String, card: Card, place: PhotoPlace?) {
    if (place != null) {
        val files = listOf(id, PhotoMeta.originalId(id), PhotoMeta.motionId(id))
        putPhotoPlace(id, card.vaultId, place, placePatches.filterKeys { it in files })
    } else {
        removePhotoPlace(id, quiet = true)
    }
    if (PhotoMeta.mediaFactsIn(card, id)?.place != null) update(card.id) { c -> MediaPatch.apply(c, id, mapOf("place" to null)) ?: c }
    say(if (place == null) "Location removed" else "Location updated")
}

/**
 * Show on map and Open in Google Maps, for an entry, a photo or a video that has a place. [showIcons] is on in the entry
 * menu, whose items all have icons, and off in the photo menu, whose items have none.
 */
@Composable
fun LocationItems(place: PhotoPlace, cardId: String, photoId: String?, showIcons: Boolean = true, close: () -> Unit) {
    val model = LocalModel.current
    val uris = LocalUriHandler.current
    DropdownMenuItem(
        text = { Text("Show on map") },
        leadingIcon = if (showIcons) ({ Icon(Icons.Outlined.Map, null, Modifier.size(EntryMenuIconSize), tint = Theme.muted) }) else null,
        onClick = { close(); model.showOnMap(place, cardId, photoId) },
    )
    DropdownMenuItem(
        text = { Text("Open in Google Maps") },
        leadingIcon = if (showIcons) ({ Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(EntryMenuIconSize), tint = Theme.muted) }) else null,
        onClick = { close(); runCatching { uris.openUri(place.googleMapsUrl) } },
    )
}

/** The points a filter leaves, by the rules the web's Map has: a date is left to each point's own day. */
fun mapPoints(model: AppModel, filter: StreamFilter, show: MapShown, hits: Set<String>? = null): List<MapPoint> {
    val keep = Stream.matcher(filter.copy(`when` = null), model.today, model.sharedInto)
    val filterVaultFeed = filter.vaultId?.let { model.vault(it)?.chat?.feed }
    val cards = model.index.live.filter {
        if (!it.isEntry || it.archived || it.template) return@filter false
        if (it.feed != null) {
            val homeFeed = model.vault(it.vaultId)?.chat?.feed
            if (
                dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, homeFeed) ||
                (filterVaultFeed != null && filterVaultFeed !== homeFeed && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, filterVaultFeed))
            ) return@filter false
        }
        (hits == null || it.id in hits) && keep(it, null)
    }
    return MapPoints.of(cards, show, model.photoPlaces, filter.`when`?.let { w -> Stream.whenRange(w, model.today).let { it.first..it.second } })
}

/** The photos and videos among some points, in their order, each with its entry and day, and what their entries say of them. */
private class MapPhotos(points: List<MapPoint>, model: AppModel) {
    val facts = HashMap<String, PhotoFacts>()
    val items: List<Triple<Doc.Media, Card, String>>

    init {
        val media = HashMap<String, Pair<Doc.Media, Card>>()
        val photos = points.filter { it.isPhoto }
        for (id in photos.mapTo(LinkedHashSet()) { it.cardId }) {
            val card = model.card(id) ?: continue
            for (page in listOf(card.content) + card.morePages) {
                for (m in Doc.media(page)) media.putIfAbsent(m.id, m to card)
                for ((k, v) in PhotoMeta.mediaFacts(page)) facts.putIfAbsent(k, v)
            }
        }
        items = photos.mapNotNull { p -> media[p.id]?.let { (m, card) -> Triple(m, card, p.day) } }
    }

    val pairs get() = items.map { it.first to it.second }
}

/**
 * Where entries were written and photos taken, on a map, as the web's: a layout of a space, and across spaces from
 * More. The filter row narrows it, with Show (entries or photos alone) and Place (the cities written in, by how much);
 * the search finds entries, and towns to go to. The map stays above what's in view of it: the journal's bubbles by
 * day, or the Photos page's grid for photos alone.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MapPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(across = true)) {
    val model = LocalModel.current
    var filter by remember(initialFilter) { mutableStateOf(initialFilter) }
    var show by remember { mutableStateOf(MapShown.All) }
    var view by remember { mutableStateOf<MapBounds?>(null) }
    var go by remember { mutableStateOf<MapGo?>(null) }
    // Where the list was slid to over the map (`MapGrip`), kept while the page is: back from an entry it's as it was.
    var stop by remember { mutableStateOf(MapStop.Half) }
    /** Moves the map somewhere, showing more of it if the list was slid over all but a strip. */
    fun send(to: MapGo) { stop = MapStop.Half; go = to }
    var you by remember { mutableStateOf<PhotoPlace?>(null) }
    var town by remember { mutableStateOf<Town?>(null) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var semanticHits by remember { mutableStateOf<Set<String>>(emptySet()) }
    var unloaded by remember { mutableStateOf(false) }
    var datesFrom by remember { mutableStateOf<String?>(null) }
    var viewing by remember { mutableStateOf<Pair<List<Pair<Doc.Media, Card>>, String>?>(null) }
    LaunchedEffect(model.lockedVaults) {
        val current = viewing ?: return@LaunchedEffect
        val locked = model.lockedVaults
        val remaining = current.first.filter { it.second.vaultId !in locked }
        if (remaining.isEmpty() || remaining.none { it.first.id == current.second }) {
            viewing = null
        } else if (remaining.size != current.first.size) {
            viewing = remaining to current.second
        }
    }
    val inSpace = if (!filter.across) filter.vaultId else null
    LaunchedEffect(query, inSpace) {
        val trimmed = query.trim()
        if (trimmed.length < 2) {
            semanticHits = emptySet()
            return@LaunchedEffect
        }
        kotlinx.coroutines.delay(300)
        semanticHits = model.searchSemanticPhotos(trimmed, inSpace)
    }
    // Only the Map across spaces is opened at a place.
    val asked = model.mapFocus.takeIf { inSpace == null }
    val first = remember { asked }
    var focus by remember { mutableStateOf(first) }
    LaunchedEffect(asked) {
        if (asked == null) return@LaunchedEffect
        model.mapFocus = null
        focus = asked
        town = null
        viewing = null
        if (asked !== first) send(MapGo(asked.place, MapFocus.ZOOM))
    }
    val q = query.trim()
    val peopleData = PhotoPeopleStore.data
    val hits = if (q.isEmpty()) null else remember(q, model.index, model.readySearch, model.photoVision, model.readyPhotoText, model.vaults, peopleData, semanticHits) {
        val ids = model.searchFor(q).mapTo(HashSet()) { it.card.id }
        if (semanticHits.isNotEmpty()) {
            for ((card, photoIds) in model.readyPhotoText?.holders.orEmpty()) {
                if (photoIds.any { it in semanticHits }) ids.add(card.id)
            }
        }
        ids
    }
    val scoped = model.scoped(filter)
    val clusters = remember(model.index, model.today, model.sharedInto, model.vaults, scoped, show, hits, model.photoPlaces) { MapClusters(mapPoints(model, scoped, show, hits)) }
    val points = clusters.points
    val shown = remember(clusters, view) { view?.let { v -> points.filter { it.place in v } } ?: points }
    val towns = if (points.isEmpty() && q.isEmpty()) null else PlaceNames.ready
    val found = remember(q, towns) { if (q.isEmpty()) emptyList() else towns?.find(q, 4).orEmpty() }
    val photos = remember(shown, show) { if (show == MapShown.Photos) MapPhotos(shown, model) else null }
    // Each entry once, under the day of its newest point in view.
    val entries = remember(shown, show, model.index) {
        if (show == MapShown.Photos) emptyList() else shown.distinctBy { it.cardId }.mapNotNull { p -> model.card(p.cardId)?.let { p.day to it } }
    }
    val count = photos?.items?.size ?: entries.size

    fun goTo(to: Town) { town = to; focus = null; send(MapGo(PhotoPlace(to.lat, to.lng), 11.0)) }
    fun showAll() { town = null; focus = null; send(MapGo()) }
    fun openPhoto(id: String, among: List<MapPoint>) {
        val held = MapPhotos(among, model).pairs
        if (held.any { it.first.id == id }) viewing = held to id
    }
    // An entry opens over the page, a photo full screen among those in view. Several at one spot that no zoom tells
    // apart open as their photos, or, with none, as the list under the map.
    fun open(c: MapCluster) {
        val photo = c.points.firstOrNull { it.isPhoto }
        when {
            photo != null -> openPhoto(photo.id, if (c.count == 1) shown else c.points)
            c.count == 1 -> model.openEntry = c.points[0].cardId
            else -> send(MapGo(c.place, 18.5))
        }
    }

    val barTitle = inSpace?.let { model.vault(it)?.name } ?: "Map"
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            barTitle, openDrawer, subtitle = if (points.isEmpty()) null else formatCount(count), eye = false,
            countPill = true,
            search = if (searching) TopBarSearch(query, "Search the map", { query = it }) { searching = false; query = "" } else null,
        ) {
            IconButton(onClick = { searching = true }) { Icon(Icons.Outlined.Search, "Search the map", tint = Theme.text) }
            if (inSpace != null) SpaceMenuButton(inSpace)
        }
        BackHandler(searching) { searching = false; query = "" }
        LibraryFilterRow(
            filter, { filter = it }, mode = FilterRowMode.Map, space = filter.vaultId == null || filter.across, compact = openDrawer != null,
            leadOn = show != MapShown.All || town != null, onClear = { show = MapShown.All; showAll() },
            inView = { f -> mapPoints(model, f, show).filter { p -> view?.let { p.place in it } ?: true }.mapTo(HashSet()) { it.cardId } },
        ) {
            PickMenuChip("Show", if (show == MapShown.All) "Show" else show.name, show != MapShown.All) {
                listOf(
                    FilterPickItem("any", "Entries and photos", checked = show == MapShown.All) { show = MapShown.All },
                    FilterPickItem("entries", "Entries", Icons.Outlined.Description, checked = show == MapShown.Entries) { show = MapShown.Entries },
                    FilterPickItem("photos", "Photos", Icons.Outlined.Photo, checked = show == MapShown.Photos) { show = MapShown.Photos },
                )
            }
            if (towns != null && points.isNotEmpty()) PickMenuChip("Place", town?.name ?: "Place", town != null, searchNoun = "places", emptyText = "No towns near what’s here.") {
                listOf(FilterPickItem("any", "All places", checked = town == null) { showAll() }) + towns.places(points).map { (t, n) ->
                    FilterPickItem("${t.rank}", t.label(), Icons.Outlined.LocationOn, hint = "%,d".format(n), checked = town == t) { goTo(t) }
                }
            }
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val wide = maxWidth >= 600.dp
            val tall = if (wide) (maxHeight * 0.48f).coerceIn(240.dp, 430.dp) else (maxHeight * 0.46f).coerceIn(220.dp, 340.dp)
            Column(Modifier.fillMaxSize()) {
                val frame = if (wide) Modifier.padding(start = 16.dp, end = 16.dp, top = 12.dp).clip(RoundedCornerShape(14.dp)).border(1.dp, Theme.line, RoundedCornerShape(14.dp)) else Modifier.clipToBounds()
                // The map is as tall as at halfway; the list slides over all but a strip of it, the map staying where it is.
                var sliding by remember { mutableStateOf<Dp?>(null) }
                val settled by animateDpAsState(if (stop == MapStop.Half) tall else MapStop.STRIP, tween(220), label = "map")
                val showing = sliding ?: settled
                val px = LocalDensity.current
                Box(Modifier.fillMaxWidth().height(showing).then(frame)) {
                    val keep = "${model.accountId}|${filter.vaultId ?: ""}|${filter.across}"
                    val mark = focus?.let { f ->
                        val at = points.firstOrNull { if (f.photoId != null) it.id == f.photoId else it.cardId == f.cardId && it.place == f.place }
                        MapMark(at?.place ?: f.place, at?.thumb)
                    }
                    key(keep) {
                        MapCanvas(
                            clusters, MapLook.of(Settings.mapLook).shown(appDark()), keep, focus?.let { it.place to MapFocus.ZOOM }, go, you, mark, Settings.mapPins,
                            Modifier.fillMaxWidth().wrapContentHeight(Alignment.Top, unbounded = true).height(tall),
                            onView = { b -> view = b; if (town?.let { PhotoPlace(it.lat, it.lng) in b } == false) town = null },
                            onOpen = ::open, onProblem = { unloaded = it },
                            covered = with(px) { (tall - showing).coerceAtLeast(0.dp).roundToPx() },
                        )
                    }
                    // Current location isn't over a strip of the map: it'd be over what's to see.
                    MapTools(points.isNotEmpty(), locate = showing > MapStop.STRIP + 40.dp) { here -> town = null; focus = null; you = here; send(MapGo(here, 13.0)) }
                    if (unloaded || offline()) MapNote("The map needs a connection to draw. What’s on it is listed all the same.", Alignment.TopCenter)
                    if (points.isEmpty() && model.loaded) MapNote(
                        when {
                            q.isNotEmpty() -> "No entries with “$q” were written somewhere, nor have photos that say where they were taken."
                            (if (inSpace != null) filter.copy(vaultId = null) else filter).isFiltered || show != MapShown.All -> "Nothing here has a place. Entries show once written somewhere, and photos once they say where they were taken."
                            else -> "Nothing’s on the map yet. Entries show here once they’re written somewhere, with Add location to new entries on (Settings, Writing) or Current location from +, and photos once they say where they were taken."
                        },
                        Alignment.Center,
                    )
                }
                if (!wide) HorizontalDivider(color = Theme.line)
                MapGrip(stop, tall, onSlide = { sliding = it }, onStop = { sliding = null; stop = it })
                val scroll = rememberScrollState()
                val list = rememberLazyListState()
                val listScrollGate = rememberLazyListScrollGate(list)
                val listVisible = points.isNotEmpty() && count > 0 && photos == null
                // Moved, the map lists what's there now from its newest; come back to, it's where it was left.
                var listed by remember { mutableStateOf<MapBounds?>(null) }
                LaunchedEffect(view) {
                    if (listed != null && view != listed) {
                        scroll.scrollTo(0)
                        if (listVisible) listScrollGate.withLock { list.scrollToItem(0) }
                        else list.requestScrollToItem(0)
                    }
                    listed = view
                }
                when {
                    points.isEmpty() || count == 0 -> Column(Modifier.fillMaxWidth().padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        TownRows(found, ::goTo)
                        if (points.isNotEmpty() && found.isEmpty()) {
                            val what = when (show) { MapShown.Photos -> "photos"; MapShown.Entries -> "entries"; else -> "entries or photos" }
                            Text("No $what in this area. Zoom out or pan around.", Modifier.padding(top = 20.dp), color = Theme.muted, fontSize = 14.sp, textAlign = TextAlign.Center)
                            TextButton(onClick = { showAll() }) { Text("Show all places") }
                        }
                    }
                    photos != null -> {
                        val days = remember(photos) {
                            val out = mutableListOf<Pair<String, MutableList<PhotoStackSlot<Pair<Doc.Media, Card>>>>>()
                            for ((m, card, day) in photos.items) {
                                if (out.lastOrNull()?.first != day) out.add(day to mutableListOf())
                                out.last().second.add(PhotoStackSlot(m.id, m to card, listOf(m to card)))
                            }
                            out
                        }
                        PhotoScroll("${model.accountId} map photos", days, Modifier.weight(1f).imePadding(), scroll = scroll, head = { day, modifier ->
                            Text(DateKey.relativeDay(day, model.today), modifier.clickable { datesFrom = day }, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Theme.text, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        }, above = { TownRows(found, ::goTo) }) { slot ->
                            val (m, card) = slot.top
                            var menu by remember { mutableStateOf(false) }
                            FillThumb(m, card.vaultId, Modifier.fillMaxSize().combinedClickable(onClick = { openPhoto(m.id, shown) }, onLongClick = { menu = true }), facts = photos.facts[m.id], edge = 400, name = "${mediaName(m)} in ${card.displayTitle}")
                            if (photos.facts[m.id]?.favorite == true) FavoriteMark()
                            DropdownMenu(menu, { menu = false }) { PhotoMenu(m.id, card) { menu = false } }
                        }
                    }
                    else -> BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                        val bubbleWidth = if (maxWidth < 600.dp) maxWidth - 32.dp else minOf(560.dp, (minOf(maxWidth, 720.dp) - 32.dp) * 0.85f)
                        val days = remember(entries) { entries.groupBy({ it.first }, { it.second }).toList() }
                        val rowOf = remember(days, found.isEmpty()) {
                            val m = HashMap<String, Int>()
                            var i = if (found.isEmpty()) 0 else 1
                            for ((_, cards) in days) { i++; for (c in cards) m[c.id] = i++ }
                            m
                        }
                        KeepPlace("${model.accountId} map ${filter.vaultId}", list, scrollGate = listScrollGate) { rowOf[it as? String] }
                        // At the top it stays there as newer ones come in above, rather than with the entry that was first.
                        remember(entries) { if (list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) list.requestScrollToItem(0) }
                        LazyColumn(
                            Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter), list,
                            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (found.isNotEmpty()) item(key = "towns") { TownRows(found, ::goTo) }
                            for ((day, cards) in days) {
                                item(key = "day:$day") { DayBadge(day, StreamFilter.Sort.Newest) { datesFrom = it } }
                                items(cards, key = { it.id }) { card ->
                                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        if (MediaEntry.isPureMedia(card)) MediaBubbleView(card, bubbleWidth, picked = false, picking = false) {}
                                        else {
                                            BubbleView(card, bubbleWidth, picked = false, picking = false) {}
                                        }
                                        if (card.isStack && card.id in model.openStacks) StackCards(card, bubbleWidth)
                                    }
                                }
                            }
                        }
                        val railDays = remember(entries) { entries.map { it.first } }
                        val railIds = remember(entries) { entries.map { it.second.id } }
                        LazyRail(list, railDays, railIds, { DateKey.relativeDay(it, model.today) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd), scrollGate = listScrollGate)
                    }
                }
            }
        }
    }
    datesFrom?.let { d -> DatesDialog(filter, d, { filter = it }) { datesFrom = null } }
    viewing?.let { (items, start) ->
        val vaultId = items.firstOrNull { it.first.id == start }?.second?.vaultId ?: items.firstOrNull()?.second?.vaultId ?: return@let
        MediaViewer(items.map { it.first }, start, vaultId, items.associate { it.first.id to it.second }) { viewing = null }
    }
}

/** Whether the device has no connection. */
@Composable
private fun offline(): Boolean {
    val context = LocalContext.current
    val manager = remember { context.getSystemService(ConnectivityManager::class.java) }
    var off by remember { mutableStateOf(runCatching { manager?.activeNetwork == null }.getOrDefault(false)) }
    val scope = rememberCoroutineScope()
    DisposableEffect(manager) {
        val m = manager ?: return@DisposableEffect onDispose {}
        val watch = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { scope.launch { off = false } }
            override fun onLost(network: Network) { scope.launch { off = true } }
        }
        val registered = runCatching { m.registerDefaultNetworkCallback(watch) }.isSuccess
        onDispose { if (registered) runCatching { m.unregisterNetworkCallback(watch) } }
    }
    return off
}

@Composable
private fun BoxScope.MapNote(text: String, at: Alignment) = Text(
    text, Modifier.align(at).padding(12.dp).widthIn(max = 420.dp).clip(RoundedCornerShape(12.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(12.dp)).padding(horizontal = 14.dp, vertical = 10.dp),
    fontSize = 14.sp, color = Theme.text,
)

/** Along the map's foot: its theme and Pins at the left, the current location at the right, over the map's credits. */
@Composable
private fun BoxScope.MapTools(any: Boolean, locate: Boolean, onHere: (PhotoPlace) -> Unit) {
    val here by rememberUpdatedState(onHere)
    val locator = rememberLocationRequester(named = false) { here(it.place) }
    // Icons alone, as the web's, the size of Current location, filled while what they show is on.
    @Composable
    fun tool(on: Boolean, label: String, icon: androidx.compose.ui.graphics.vector.ImageVector, onClick: () -> Unit) = Box(
        Modifier.shadow(3.dp, RoundedCornerShape(10.dp)).clip(RoundedCornerShape(10.dp)).background(if (on) Theme.accent else Theme.surface)
            .border(1.dp, if (on) Theme.accent else Theme.line, RoundedCornerShape(10.dp)).clickable(onClickLabel = label, onClick = onClick).size(38.dp),
        contentAlignment = Alignment.Center,
    ) { Icon(icon, label, Modifier.size(19.dp), tint = if (on) Theme.onAccent else Theme.text) }
    Row(Modifier.align(Alignment.BottomStart).padding(10.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        var open by remember { mutableStateOf(false) }
        val look = MapLook.of(Settings.mapLook)
        Box {
            tool(false, "Map theme: ${look.label}", Icons.Outlined.Layers) { open = true }
            DropdownMenu(open, { open = false }, containerColor = Theme.raised) {
                for (l in MapLook.entries) DropdownMenuItem(
                    text = { Text(l.label, fontWeight = if (l == look) FontWeight.SemiBold else FontWeight.Normal, color = if (l == look) Theme.accent else Theme.text) },
                    leadingIcon = { MapSwatch(l) }, onClick = { open = false; Settings.mapLookAs(l.key) },
                )
            }
        }
        if (any) tool(Settings.mapPins, if (Settings.mapPins) "Hide pins" else "Show pins", Icons.Outlined.PushPin) { Settings.mapPinsAs(!Settings.mapPins) }
    }
    if (locate) Box(
        Modifier.align(Alignment.BottomEnd).padding(end = 10.dp, bottom = 34.dp).shadow(3.dp, RoundedCornerShape(10.dp)).clip(RoundedCornerShape(10.dp)).background(Theme.surface)
            .border(1.dp, Theme.line, RoundedCornerShape(10.dp)).clickable(enabled = !locator.locating) { locator.request() }.size(38.dp),
        contentAlignment = Alignment.Center,
    ) {
        if (locator.locating) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent)
        else Icon(Icons.Outlined.MyLocation, "Move to current location", Modifier.size(19.dp), tint = Theme.text)
    }
}

/** A map look's land and water, in a dot beside its name. */
@Composable
private fun MapSwatch(look: MapLook) {
    val l = look.shown(appDark())
    Box(
        Modifier.size(14.dp).clip(CircleShape).background(Brush.linearGradient(0f to l.land, 0.52f to l.land, 0.52f to l.water, 1f to l.water, start = Offset.Zero, end = Offset.Infinite))
            .border(1.dp, Theme.line, CircleShape),
    )
}

/** Towns the search found, to go to on the map. */
@Composable
private fun TownRows(towns: List<Town>, go: (Town) -> Unit) {
    if (towns.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (t in towns) Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Theme.surface).border(1.dp, Theme.line, RoundedCornerShape(10.dp)).clickable { go(t) }.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(11.dp),
        ) {
            Box(Modifier.size(38.dp).clip(RoundedCornerShape(8.dp)).background(Theme.sunken), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Map, null, Modifier.size(20.dp), tint = Theme.accent) }
            Column {
                Text(t.label(), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, maxLines = 1)
                Text("Go there on the map", fontSize = 12.5.sp, color = Theme.muted)
            }
        }
    }
}

/** Where the list stops when slid over the map: over all but a strip of it, or halfway, as the web's (`MapGrip`). */
private enum class MapStop {
    Strip, Half;

    companion object {
        /** How much of the map the strip leaves. */
        val STRIP = 124.dp
    }
}

/**
 * The grip between the Map and the list under it, as the web's (since 2026-12-09): dragged up, the list slides over the
 * map, as a photo library's sheet does, and the map stays where it is. Let go, it settles at the nearer of its two
 * stops, flicked, at the one it was going to; pressed, it goes to the other.
 */
@Composable
private fun MapGrip(stop: MapStop, tall: Dp, onSlide: (Dp) -> Unit, onStop: (MapStop) -> Unit) {
    val density = LocalDensity.current
    var at by remember { mutableStateOf<Dp?>(null) }
    val label = if (stop == MapStop.Half) "Enlarge the list" else "Show more of the map"
    val other = if (stop == MapStop.Half) MapStop.Strip else MapStop.Half
    val drag = rememberDraggableState { delta ->
        val now = ((at ?: if (stop == MapStop.Half) tall else MapStop.STRIP) + with(density) { delta.toDp() }).coerceIn(MapStop.STRIP, tall)
        at = now
        onSlide(now)
    }
    Box(
        Modifier.fillMaxWidth().height(28.dp)
            .draggable(drag, Orientation.Vertical, onDragStopped = { speed ->
                val from = at ?: return@draggable
                at = null
                // Where a flick was going, not only where it was let go: 180 ms ahead, as the web's.
                val to = from + with(density) { (speed * 0.18f).toDp() }
                onStop(if ((to - tall).value.absoluteValue < (to - MapStop.STRIP).value.absoluteValue) MapStop.Half else MapStop.Strip)
            })
            .clickable(onClickLabel = label) { onStop(other) }
            .semantics { contentDescription = label; role = Role.Button },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(40.dp, 4.dp).clip(CircleShape).background(if (at != null) Theme.accent else Theme.muted.copy(alpha = 0.45f)))
    }
}

