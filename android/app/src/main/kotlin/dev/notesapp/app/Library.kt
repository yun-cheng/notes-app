package dev.notesapp.app

import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.VisibleForTesting
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Photo
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.notesapp.core.Card
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.PhotoFacts
import dev.notesapp.core.PhotoMeta
import dev.notesapp.core.PhotoStacks
import dev.notesapp.core.Stream
import dev.notesapp.core.StreamFilter
import kotlinx.coroutines.launch
import kotlin.math.abs

/** What entries hold on one day, for the Photos, Links and Files pages: each thing with the entry it's in. */
private data class HeldDay<T>(val day: String, val items: List<Pair<T, Card>>)

/**
 * What entries hold, as the web's `entryDays`: the journal's entries the filter leaves, newest first, by the day each was
 * written; each thing in an entry's pages once, and with `once`, a thing in two entries (a template's copy) once, with
 * the newer.
 */
private fun <T> heldDays(model: AppModel, filter: StreamFilter, once: Boolean, id: (T) -> String, take: (Card) -> List<T>): List<HeldDay<T>> {
    val now = System.currentTimeMillis()
    val filterVaultFeed = filter.vaultId?.let { model.vault(it)?.chat?.feed }
    val cards = Stream.items(model.index, model.scoped(filter).copy(sort = StreamFilter.Sort.Newest), model.today, model.sharedInto).map { it.card }
        .filterNot {
            val v = model.vault(it.vaultId)
            it.viewOnce ||
                it.isExpired(v?.chat, now) ||
                (it.feed != null && (
                    dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, v?.chat?.feed) ||
                        (filterVaultFeed != null && filterVaultFeed !== v?.chat?.feed && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, filterVaultFeed))
                    ))
        }
        .sortedWith(compareByDescending<Card> { it.createdAt }.thenBy { it.id })
    val seen = mutableSetOf<String>()
    val days = mutableListOf<Pair<String, MutableList<Pair<T, Card>>>>()
    for (card in cards) {
        val mine = mutableSetOf<String>()
        val found = take(card).filter { id(it) !in seen && mine.add(id(it)) }
        if (found.isEmpty()) continue
        val day = Stream.entryDay(card)
        if (days.lastOrNull()?.first != day) days.add(day to mutableListOf())
        for (t in found) {
            if (once) seen.add(id(t))
            days.last().second.add(t to card)
        }
    }
    return days.map { HeldDay(it.first, it.second) }
}

/**
 * Photos and videos grouped and filtered by their date taken (`PhotoInfo.shotAt`), newest first, matching `photos.ts`,
 * with what each one's entry says of it, by ID, so an entry is read once.
 */
private fun photoDays(
    model: AppModel, filter: StreamFilter, take: (Card, Doc.Media) -> Boolean, favoritesOnly: Boolean,
): Pair<List<HeldDay<Doc.Media>>, Map<String, PhotoFacts>> {
    val now = System.currentTimeMillis()
    val range = filter.`when`?.let { Stream.whenRange(it, model.today) }
    val filterVaultFeed = filter.vaultId?.let { model.vault(it)?.chat?.feed }
    val cards = Stream.items(model.index, filter.copy(`when` = null, sort = StreamFilter.Sort.Newest), model.today, model.sharedInto).map { it.card }
        .filterNot {
            val v = model.vault(it.vaultId)
            it.viewOnce ||
                it.isExpired(v?.chat, now) ||
                (it.feed != null && (
                    dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, v?.chat?.feed) ||
                        (filterVaultFeed != null && filterVaultFeed !== v?.chat?.feed && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(it.feed, filterVaultFeed))
                    ))
        }
        .sortedWith(compareByDescending<Card> { it.createdAt }.thenBy { it.id })
    val seen = HashSet<String>()
    val facts = HashMap<String, PhotoFacts>()
    data class Placed(val item: Doc.Media, val card: Card, val day: String, val at: Long, val order: Int)
    val placed = mutableListOf<Placed>()
    for (card in cards) {
        val pages = listOf(card.content) + card.morePages
        val found = pages.flatMap { Doc.media(it) }.filter { it.look != "sticker" && it.id !in seen && take(card, it) }
        if (found.isEmpty()) continue
        val mine = HashMap<String, PhotoFacts>()
        for (page in pages) for ((k, v) in PhotoMeta.mediaFacts(page)) mine.putIfAbsent(k, v)
        for (media in found) {
            if ((favoritesOnly && mine[media.id]?.favorite != true) || !seen.add(media.id)) continue
            val (day, at) = dev.notesapp.core.PhotoInfo.shotAt(mine[media.id], card)
            if (range != null && (day < range.first || day > range.second)) continue
            mine[media.id]?.let { facts[media.id] = it }
            placed.add(Placed(media, card, day, at, placed.size))
        }
    }
    placed.sortWith(compareByDescending<Placed> { it.day }.thenByDescending { it.at }.thenBy { it.order })
    val days = mutableListOf<Pair<String, MutableList<Pair<Doc.Media, Card>>>>()
    for (p in placed) {
        if (days.lastOrNull()?.first != p.day) days.add(p.day to mutableListOf())
        days.last().second.add(p.item to p.card)
    }
    return days.map { HeldDay(it.first, it.second) } to facts
}

/** "17 photos and 2 videos, in 12 entries", "3 links, in 2 entries". */
private fun countLine(what: String, entries: Int) = "$what, in ${if (entries == 1) "1 entry" else "${formatCount(entries)} entries"}"

/** The library pages' filter row, delegating to `FilterRow` with its page's mode, optional lead control, and Layout menu in a space. */
@Composable
fun LibraryFilterRow(
    filter: StreamFilter,
    set: (StreamFilter) -> Unit,
    mode: FilterRowMode = FilterRowMode.Photos,
    space: Boolean = true,
    compact: Boolean = true,
    leadOn: Boolean = false,
    onClear: (() -> Unit)? = null,
    inView: ((StreamFilter) -> Set<String>)? = null,
    lead: @Composable () -> Unit = {},
) {
    val layout = when (mode) {
        FilterRowMode.Map -> SpaceLayout.Map
        FilterRowMode.Photos -> SpaceLayout.Photos
        FilterRowMode.Links -> SpaceLayout.Links
        FilterRowMode.Files -> SpaceLayout.Files
        else -> SpaceLayout.List
    }
    FilterRow(
        filter, set, mode = mode, space = space, leadOn = leadOn, onClear = onClear, inView = inView, lead = lead,
        end = { LayoutMenu(layout, filter, compact = compact) },
    )
}

/**
 * A page listing what entries hold, newest first under the day each entry was written, each with its entry named
 * under it, pressed to open the entry, as the web's `HeldList`; a count over it, and its own search.
 */
@Composable
private fun <T> HeldList(
    title: String, noun: Pair<String, String>, days: List<HeldDay<T>>, filter: StreamFilter, setFilter: (StreamFilter) -> Unit, filtered: Boolean,
    text: (T) -> String, empty: String, emptyFiltered: String, openDrawer: (() -> Unit)?, id: (T) -> String,
    mode: FilterRowMode = FilterRowMode.Links, leadOn: Boolean = false, onClear: (() -> Unit)? = null,
    onAdd: (() -> Unit)? = null, addLabel: String = "Add files",
    lead: @Composable () -> Unit = {}, row: @Composable (T, Card) -> Unit,
) {
    val model = LocalModel.current
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var datesFrom by remember { mutableStateOf<String?>(null) }
    val inSpace = if (!filter.across) filter.vaultId else null
    val q = query.trim()
    val hits = if (q.isEmpty()) null else remember(q, model.index, model.readySearch, model.photoVision, model.readyPhotoText, model.vaults) { model.searchFor(q).map { it.card.id }.toSet() }
    val shown = remember(days, hits, q) {
        days.map { d -> d.copy(items = d.items.filter { hits == null || it.second.id in hits || text(it.first).contains(q, ignoreCase = true) }) }.filter { it.items.isNotEmpty() }
    }
    val all = remember(shown) { shown.flatMap { it.items } }
    val barTitle = inSpace?.let { model.vault(it)?.name } ?: title
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            barTitle, openDrawer, eye = false,
            search = if (searching) TopBarSearch(query, "Search $barTitle", { query = it }) { searching = false; query = "" } else null,
        ) {
            if (onAdd != null) {
                IconButton(onClick = onAdd) { Icon(Icons.Outlined.Add, addLabel, tint = Theme.text) }
            }
            IconButton(onClick = { searching = !searching; if (!searching) query = "" }) { Icon(Icons.Outlined.Search, "Search ${noun.second}", tint = Theme.text) }
            if (inSpace != null) SpaceMenuButton(inSpace)
        }
        BackHandler(searching) { searching = false; query = "" }
        LibraryFilterRow(filter, setFilter, mode = mode, space = filter.vaultId == null || filter.across, compact = openDrawer != null, leadOn = leadOn, onClear = onClear, lead = lead)
        if (all.isEmpty()) {
            Column(Modifier.fillMaxWidth().padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(if (q.isNotEmpty()) "No ${noun.second} here have “$q” in them or their entries." else if (filtered) emptyFiltered else empty, color = Theme.muted, textAlign = TextAlign.Center)
                if (onAdd != null && q.isEmpty() && !filtered) {
                    androidx.compose.material3.Button(onClick = onAdd) { Text(addLabel) }
                }
            }
        } else Box(Modifier.fillMaxSize().imePadding()) {
            val list = androidx.compose.foundation.lazy.rememberLazyListState()
            // Each one's key in the list, the thing and its entry (a link can be in two), and its row there.
            val keyOf = { t: T, card: Card -> "held:${id(t)}:${card.id}" }
            val ids = remember(shown) { shown.flatMap { d -> d.items.map { (t, card) -> keyOf(t, card) } } }
            val railDays = remember(shown) { shown.flatMap { d -> d.items.map { d.day } } }
            val rowOf = remember(ids, shown.size) {
                val m = mutableMapOf<String, Int>()
                var i = 1
                for (d in shown) { i++; for ((t, card) in d.items) m[keyOf(t, card)] = i++ }
                m
            }
            KeepPlace("${model.accountId} $title", list) { rowOf[it as? String] }
            LazyColumn(
                Modifier.fillMaxHeight().widthIn(max = 720.dp).fillMaxWidth().align(Alignment.TopCenter),
                list,
                contentPadding = androidx.compose.foundation.layout.PaddingValues(start = 16.dp, top = 16.dp, end = 16.dp, bottom = 72.dp),
            ) {
                item { Text(countLine(if (all.size == 1) "1 ${noun.first}" else "${formatCount(all.size)} ${noun.second}", all.map { it.second.id }.toSet().size), Modifier.padding(bottom = 8.dp), color = Theme.muted, fontSize = 14.sp) }
                for (day in shown) {
                    item(key = "day:${day.day}") {
                        Text(
                            DateKey.relativeDay(day.day, model.today),
                            Modifier.clickable { datesFrom = day.day }.padding(top = 12.dp, bottom = 6.dp),
                            fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Theme.text,
                        )
                    }
                    items(day.items, key = { (t, card) -> keyOf(t, card) }) { (t, card) ->
                        Column(Modifier.fillMaxWidth().padding(bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            row(t, card)
                            Row(Modifier.clickable { model.openEntry = card.id }.padding(start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(card.displayTitle.ifEmpty { "Untitled" }, fontSize = 12.sp, color = Theme.muted, maxLines = 1)
                                Icon(Icons.Outlined.ChevronRight, "Open the entry", Modifier.size(14.dp), tint = Theme.muted)
                            }
                        }
                    }
                }
            }
            // Each one by the day its entry was written, as the web's.
            LazyRail(list, railDays, ids, { DateKey.relativeDay(it, model.today) }, { rowOf[it] }, Modifier.align(Alignment.CenterEnd))
            if (all.size > 15) {
                val scope = androidx.compose.runtime.rememberCoroutineScope()
                var showJump by remember { mutableStateOf(false) }
                LaunchedEffect(list.isScrollInProgress) {
                    if (list.isScrollInProgress) {
                        showJump = true
                    } else if (showJump) {
                        kotlinx.coroutines.delay(1800L)
                        showJump = false
                    }
                }
                if (showJump) {
                    ScrollTopBottomButtons(
                        onTop = { scope.launch { list.animateScrollToItem(0) } },
                        onBottom = { scope.launch { list.animateScrollToItem(maxOf(0, list.layoutInfo.totalItemsCount - 1)) } },
                        modifier = Modifier.align(Alignment.BottomEnd),
                    )
                }
            }
        }
    }
    datesFrom?.let { d -> DatesDialog(filter, d, setFilter) { datesFrom = null } }
}

/** Every web link in the journal's entries, as the cards under an entry show them but with each one's whole address. */
@Composable
fun LinksPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(across = true)) {
    val model = LocalModel.current
    var filter by remember(initialFilter) { mutableStateOf(initialFilter) }
    val days = remember(model.index, filter, model.folderScope, model.today, model.sharedInto, model.vaults) {
        heldDays(model, filter, once = false, id = { it }) { card -> (listOf(card.content) + card.morePages).flatMap { Doc.linkUrls(it) }.distinct() }
    }
    HeldList("Links", "link" to "links", days, filter, { filter = it }, filter.isNarrowed, { it },
        "No links yet. Paste or type a web address into an entry and it shows here.", "No links here match. Take a filter off above, or pick another.", openDrawer, id = { it },
    ) { url, card ->
        ShortMediaCards(card, listOf(url), autoLoad = false) {
            LinkCard(it, compact = false, preview = model.vault(card.vaultId)?.isEncrypted == false, address = true, fullWidth = true)
        }
    }
}

/** What sort of file one is, for the Files page's switch, as the web's `fileKind`. */
private enum class FileKind(val label: String) {
    pdf("PDFs"), document("Documents"), spreadsheet("Spreadsheets"), slides("Slides"), audio("Audio"), image("Images"), video("Video"), archive("Archives"), other("Other");

    companion object {
        private val byExtension: Map<String, FileKind> = buildMap {
            for ((kind, exts) in listOf(
                pdf to "pdf", document to "doc docx odt rtf txt md markdown pages epub tex", spreadsheet to "csv tsv xls xlsx xlsm ods numbers", slides to "ppt pptx odp key",
                audio to "mp3 m4a wav aac oga ogg opus flac aif aiff weba", image to "jpg jpeg png gif webp heic heif avif svg tif tiff bmp", video to "mp4 m4v mov webm mkv avi",
                archive to "zip gz tgz tar 7z rar bz2 xz",
            )) for (e in exts.split(" ")) put(e, kind)
        }

        fun of(file: Doc.FileInfo): FileKind {
            val ext = file.name.substringAfterLast('.', "").lowercase().takeIf { it.isNotEmpty() && file.name.contains('.') }
            val mime = (file.mime ?: "").substringBefore(';').trim().lowercase()
            val top = mime.substringBefore('/')
            val sub = mime.substringAfter('/', "")
            if (top == "audio") return audio
            if (top == "video") return video
            ext?.let { byExtension[it] }?.let { return it }
            if (sub == "pdf") return pdf
            if (top == "image") return image
            if (listOf("spreadsheet", "excel", "csv").any { it in sub }) return spreadsheet
            if (listOf("presentation", "powerpoint").any { it in sub }) return slides
            if (listOf("zip", "compressed", "tar", "rar", "7z").any { it in sub }) return archive
            if (top == "text" || listOf("wordprocessing", "msword", "rtf", "opendocument.text", "epub").any { it in sub }) return document
            return other
        }
    }
}

/** Every file attached to the journal's entries, as chips, and a voice message as it plays in its entry; videos are on the Photos page. */
@Composable
fun FilesPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(across = true)) {
    val model = LocalModel.current
    val context = LocalContext.current
    var filter by remember(initialFilter) { mutableStateOf(initialFilter) }
    var kind by remember { mutableStateOf<FileKind?>(null) }
    val inSpace = if (!filter.across) filter.vaultId else null
    val canUpload = inSpace != null && !model.viewOnly && model.vault(inSpace)?.isWritableTarget(model.lockedVaults) == true
    val filePicker = androidx.activity.compose.rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        val vid = inSpace ?: return@rememberLauncherForActivityResult
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        model.scope.launch {
            val ready = mutableListOf<Triple<String, kotlinx.serialization.json.JsonElement, String>>()
            val resolver = context.contentResolver
            for (uri in uris) {
                runCatching {
                    val (mime, name, data) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        val m = resolver.getType(uri) ?: "application/octet-stream"
                        val (queriedName, size) = resolver.queryOpenableMeta(uri)
                        val n = queriedName ?: "File"
                        val lim = if (m.startsWith("video/")) Attachments.MAX_IN_MEMORY_VIDEO_BYTES else Attachments.MAX_FILE_BYTES
                        if (size != null && size > lim) {
                            throw Attachments.AddError("$n is ${Attachments.size(size)}. ${if (m.startsWith("video/")) "Videos" else "Files"} can be up to ${Attachments.size(lim.toLong())}.")
                        }
                        val stream = resolver.openInputStream(uri)
                            ?: throw Attachments.AddError("$n couldn't be opened.")
                        val bytes = stream.use { it.readBounded(lim) }
                            ?: throw Attachments.AddError("$n is too large to attach on this device (max ${Attachments.size(lim.toLong())}).")
                        Triple(m, n, bytes)
                    }
                    val node = Attachments.addFile(data, name, mime, vid, model)
                    ready.add(Triple(if (mime.startsWith("audio/")) "audio" else "file", node, ""))
                }.onFailure { model.say(it.message ?: "That file couldn't be added.") }
            }
            if (ready.isNotEmpty()) {
                val ids = model.savePureMedia(items = ready, vaultId = vid, tags = listOfNotNull(filter.tagId))
                if (ids.isNotEmpty()) Attachments.tellKept(ready.map { it.second }, vid, model, sent = true)
            }
        }
    }
    val every = remember(model.index, filter, model.folderScope, model.today, model.sharedInto, model.vaults) {
        heldDays(model, filter, once = true, id = { it.id }) { card -> (listOf(card.content) + card.morePages).flatMap { Doc.files(it) }.filter { !it.isVideo } }
    }
    val held = remember(every) { every.flatMap { d -> d.items.map { FileKind.of(it.first) } }.toSet() }
    val kinds = remember(held, kind) { FileKind.entries.filter { it in held || it == kind } }
    val days = remember(every, kind) {
        kind?.let { k -> every.map { d -> d.copy(items = d.items.filter { FileKind.of(it.first) == k }) }.filter { it.items.isNotEmpty() } } ?: every
    }
    HeldList("Files", "file" to "files", days, filter, { filter = it }, filter.isNarrowed || kind != null, { it.name },
        "No files yet. Attach one to an entry with the paperclip, or upload directly here.",
        kind?.let { "No ${if (it == FileKind.audio || it == FileKind.video) "${it.label.lowercase()} files" else it.label.lowercase()} here. Pick All above, or take a filter off." } ?: "No files here match. Take a filter off above, or pick another.",
        openDrawer, id = { it.id }, mode = FilterRowMode.Files, leadOn = kind != null, onClear = { kind = null },
        onAdd = if (canUpload) ({ filePicker.launch(arrayOf("*/*")) }) else null, addLabel = "Add files",
        lead = {
            if (kinds.size > 1 || kind != null) {
                PickMenuChip("Type", kind?.label ?: "Type", kind != null) {
                    listOf(FilterPickItem("any", "Any type", checked = kind == null) { kind = null }) +
                        kinds.map { k ->
                            FilterPickItem(k.name, k.label, Icons.AutoMirrored.Outlined.InsertDriveFile, checked = kind == k) { kind = k }
                        }
                }
            }
        },
    ) { file, card -> FileChip(file, card.vaultId, fullWidth = true) }
}

/** Each photo's width over its height, once it's been shown, kept while the app runs, so the Photos page lays out at once next time. */
object PhotoShapes {
    val ratios = mutableStateMapOf<String, Float>()

    /** Goes up with each shape learned. */
    var version by androidx.compose.runtime.mutableIntStateOf(0)
        private set

    fun keep(id: String, ratio: Float, knownRatio: Float? = null) {
        val current = ratios[id]
        if (current != null && abs(current - ratio) < 0.01f) return
        ratios[id] = ratio
        // If metadata already gave `PhotoRows.layout` this ratio, cache it without forcing a full-library relayout.
        if (current == null && knownRatio != null && abs(knownRatio - ratio) < 0.01f) return
        version++
    }

    fun clear() {
        ratios.clear()
        version++
    }
}

/**
 * Days of photos, each as its width over its height, laid out as the web's `layoutPhotos`: whole photos in rows of
 * about one height that fill the width; a day that fits in what's left of a row goes on beside the one before, under its
 * own heading.
 */
@VisibleForTesting
internal object PhotoRows {
    data class Tile(val x: Float = 0f, val y: Float = 0f, val w: Float = 0f, val h: Float = 0f)
    data class Options(val width: Float, val row: Float, val gap: Float, val dayGap: Float, val head: Float)

    fun options(width: Float) = if (width < 600) Options(width, 120f, 3f, 12f, 40f) else Options(width, 200f, 4f, 16f, 44f)

    fun layout(days: List<List<Float>>, o: Options): Triple<List<List<Tile>>, List<Tile>, Float> {
        data class Item(val d: Int, val i: Int, val r: Float)
        val fullWidth = maxOf(1f, o.width)
        val rowHeight = o.row
        fun gaps(line: List<Item>) = (1 until line.size).sumOf { k -> (if (line[k].d == line[k - 1].d) o.gap else o.dayGap).toDouble() }.toFloat()
        fun sumR(line: List<Item>) = line.sumOf { it.r.toDouble() }.toFloat()
        fun widthAt(line: List<Item>, h: Float) = sumR(line) * h + gaps(line)
        fun fitted(line: List<Item>) = (fullWidth - gaps(line)) / sumR(line)
        val lines = mutableListOf<Pair<List<Item>, Float>>()
        var line = mutableListOf<Item>()
        fun close(h: Float) { if (line.isNotEmpty()) lines.add(line.toList() to h); line = mutableListOf() }
        fun closeShort() { if (line.isNotEmpty()) close(if (widthAt(line, rowHeight) >= fullWidth * 0.8f) fitted(line) else rowHeight) }
        days.forEachIndexed { d, ratios ->
            val items = ratios.mapIndexed { i, r -> Item(d, i, if (r > 0 && r.isFinite()) r else 1f) }
            if (items.isEmpty()) return@forEachIndexed
            if (line.isNotEmpty()) {
                // Only merge a new day onto a single-row day's line, never onto a multi-row day's continuation row.
                val startsAtFirstPhoto = line.first().i == 0
                if (startsAtFirstPhoto && widthAt(line + items, rowHeight) <= fullWidth) { line.addAll(items); return@forEachIndexed }
                closeShort()
            }
            for (item in items) {
                val gapToAdd = if (line.isEmpty()) 0f else if (item.d == line.last().d) o.gap else o.dayGap
                val nextWidth = widthAt(line, rowHeight) + gapToAdd + item.r * rowHeight
                if (line.isNotEmpty() && nextWidth > fullWidth) {
                    val grown = fitted(line)
                    line.add(item)
                    val shrunk = fitted(line)
                    if (abs(shrunk - rowHeight) <= abs(grown - rowHeight)) { close(shrunk); continue }
                    line.removeAt(line.lastIndex)
                    close(grown)
                    line.add(item)
                } else line.add(item)
                if (line.size == 1 && widthAt(line, rowHeight) > fullWidth) close(fitted(line))
            }
        }
        if (line.isNotEmpty()) close(if (widthAt(line, rowHeight) > fullWidth) fitted(line) else rowHeight)
        val tiles = days.map { MutableList(it.size) { Tile() } }
        val heads = MutableList(days.size) { Tile() }
        var y = 0f
        lines.forEachIndexed { n, (items, h) ->
            if (n > 0) y += o.gap
            val top = if (items.any { it.i == 0 }) y + o.head else y
            var x = 0f
            items.forEachIndexed { k, item ->
                if (k > 0) x += if (item.d == items[k - 1].d) o.gap else o.dayGap
                val w = item.r * h
                tiles[item.d][item.i] = Tile(x, top, w, h)
                if (item.i == 0) heads[item.d] = Tile(x, y, 0f, o.head)
                if (items.any { o2 -> o2.d == item.d && o2.i == 0 }) heads[item.d] = heads[item.d].copy(w = x + w - heads[item.d].x)
                x += w
            }
            y = top + h
        }
        return Triple(tiles, heads, y)
    }
}

/**
 * Every photo and video in the journal's entries, as the web app's Photos page: whole, in rows that fill the width
 * under the day each was taken, a day beside the one before when it fits; a count of them over it; opening full
 * screen to page through them all; picked to share. A switch shows them all, the photos alone or the videos alone.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PhotosPage(openDrawer: (() -> Unit)?, initialFilter: StreamFilter = StreamFilter(across = true), initialPersonId: String? = null) {
    val model = LocalModel.current
    val context = LocalContext.current
    var kind by remember { mutableStateOf("All") }
    var favoritesOnly by remember { mutableStateOf(false) }
    var filter by remember(initialFilter) { mutableStateOf(initialFilter) }
    var selectedPersonId by remember(initialPersonId) { mutableStateOf(initialPersonId) }
    var viewing by remember { mutableStateOf<String?>(null) }
    var picked by remember { mutableStateOf(setOf<String>()) }
    var datesFrom by remember { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var semanticHits by remember { mutableStateOf<Set<String>>(emptySet()) }
    LaunchedEffect(model.pendingPhotosQuery) {
        val pending = model.pendingPhotosQuery
        if (!pending.isNullOrBlank()) {
            query = pending
            searching = true
            model.pendingPhotosQuery = null
        }
    }
    LaunchedEffect(query, filter.vaultId, filter.across) {
        val trimmed = query.trim()
        if (trimmed.length < 2) {
            semanticHits = emptySet()
            return@LaunchedEffect
        }
        kotlinx.coroutines.delay(300)
        semanticHits = model.searchSemanticPhotos(trimmed, filter.vaultId.takeIf { !filter.across })
    }
    val inSpace = if (!filter.across) filter.vaultId else null
    val canUpload = inSpace != null && !model.viewOnly && model.vault(inSpace)?.isWritableTarget(model.lockedVaults) == true
    val addVisuals = androidx.activity.compose.rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(),
    ) { uris ->
        val vid = inSpace ?: return@rememberLauncherForActivityResult
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        model.scope.launch {
            val loaded = uris.mapNotNull { readVisualUri(context, it) }
            val paired = pairStagedDrafts(loaded)
            val ready = mutableListOf<Triple<String, kotlinx.serialization.json.JsonElement, String>>()
            for (draft in paired) {
                runCatching {
                    ready.add(Triple(if (draft.isVideo) "video" else "photo", addStaged(context, draft, vid, model), ""))
                }.onFailure { model.say(it.message ?: "That couldn't be added.") }
            }
            if (ready.isNotEmpty()) {
                val ids = model.savePureMedia(items = ready, vaultId = vid, tags = listOfNotNull(filter.tagId))
                if (ids.isNotEmpty()) Attachments.tellKept(ready.map { it.second }, vid, model, sent = true)
            }
        }
    }
    val q = query.trim()
    val hits = if (q.isEmpty()) null else remember(q, model.index, model.readySearch, model.vaults) { model.textSearchFor(q).map { it.card.id }.toSet() }
    val read = if (q.isEmpty()) emptySet() else {
        val known = model.photoTextMatches(q)
        remember(known) { known }
    }
    val semantic = if (q.isEmpty()) emptySet() else semanticHits
    val scoped = model.scoped(filter)
    val allowedVaults = remember(model.vaults, model.lockedVaults, scoped) {
        val unlocked = model.unlockedVaultIds()
        val vaultId = scoped.vaultId
        val vaultIds = scoped.vaultIds
        when {
            vaultId != null -> if (vaultId in unlocked) setOf(vaultId) else emptySet()
            vaultIds != null -> unlocked.intersect(vaultIds)
            else -> unlocked
        }
    }
    val peopleData = PhotoPeopleStore.data
    val visiblePeople = remember(peopleData, allowedVaults, selectedPersonId) {
        dev.notesapp.core.PhotoPeople.visiblePeople(peopleData, allowedVaults, includeHidden = selectedPersonId != null)
    }
    val selectedPersonPhotos = remember(visiblePeople, selectedPersonId) {
        selectedPersonId?.let { pid -> visiblePeople.firstOrNull { it.id == pid }?.photoIds?.toSet() }
    }
    val personQueryPhotos = remember(peopleData, allowedVaults, q) {
        if (q.isEmpty()) emptySet() else dev.notesapp.core.PhotoPeople.photosMatchingPersonQuery(peopleData, allowedVaults, q)
    }
    val scannableInScope = remember(model.index, allowedVaults) {
        model.scannablePeoplePhotos().filter { it.vaultId in allowedVaults }
    }
    val unscannedPeopleCount = remember(scannableInScope, peopleData) {
        val scanned = peopleData.scanned.toSet()
        scannableInScope.count { it.photoId !in scanned }
    }
    // Worked out again only when something it's made of changes: the page is drawn again for much less.
    val (days, facts) = remember(model.index, model.today, model.sharedInto, model.vaults, scoped, kind, favoritesOnly, hits, read, semantic, selectedPersonPhotos, personQueryPhotos) {
        photoDays(model, scoped, { card, m ->
            !((kind == "Photos" && m is Doc.Media.Video) || (kind == "Videos" && m is Doc.Media.Photo)) &&
                (selectedPersonPhotos == null || m.id in selectedPersonPhotos) &&
                (hits == null || card.id in hits || m.id in read || m.id in semantic || m.id in personQueryPhotos)
        }, favoritesOnly)
    }
    val all = remember(days) { days.flatMap { it.items } }
    val count = remember(all) { countLine(mediaCount(all.map { it.first }), all.mapTo(HashSet()) { it.second.id }.size) }
    var viewingCustom by remember { mutableStateOf<Triple<List<Pair<Doc.Media, Card>>, String, String?>?>(null) }
    LaunchedEffect(model.lockedVaults, all) {
        val locked = model.lockedVaults
        viewing?.let { id ->
            if (all.none { it.first.id == id && it.second.vaultId !in locked }) viewing = null
        }
        viewingCustom?.let { (items, start, stackKey) ->
            val remaining = items.filter { it.second.vaultId !in locked }
            if (remaining.isEmpty() || remaining.none { it.first.id == start }) {
                viewingCustom = null
            } else if (remaining.size != items.size) {
                viewingCustom = Triple(remaining, start, stackKey)
            }
        }
    }
    val withMemories = q.isEmpty() && !filter.isFiltered && !favoritesOnly
    val towns = if (withMemories) PlaceNames.ready else null
    val memories = remember(all, withMemories, model.today, model.photoPlaces, towns) {
        if (!withMemories) return@remember emptyList()
        val dayOf = HashMap<String, String>()
        for (d in days) for ((m, _) in d.items) dayOf[m.id] = d.day
        dev.notesapp.core.PhotoMemories.buildOnThisDay(
            items = all,
            today = model.today,
            dayOf = { (m, _) -> dayOf[m.id] ?: "" },
            isVideo = { (m, _) -> m is Doc.Media.Video },
            isFavorite = { (m, _) -> facts[m.id]?.favorite == true },
        ) + dev.notesapp.core.PhotoMemories.buildTrips(
            items = all,
            today = model.today,
            shotAt = { (m, card) -> dev.notesapp.core.PhotoInfo.shotAt(facts[m.id], card) },
            placeOf = { (m, _) -> model.placeOfPhoto(m.id, facts[m.id]) },
            isVideo = { (m, _) -> m is Doc.Media.Video },
            isFavorite = { (m, _) -> facts[m.id]?.favorite == true },
            idOf = { (m, _) -> m.id },
            gazetteer = towns,
        )
    }
    val stacks = Settings.photoStacks && !favoritesOnly && kind != "Videos"
    // Photos taken moments apart are looked at to see whether they're one shot retaken: those of the days near the
    // screen, as the web's, since a library holds thousands.
    var nearDays by remember { mutableStateOf<List<Int>>(emptyList()) }
    LaunchedEffect(nearDays, days, stacks) {
        if (!stacks) return@LaunchedEffect
        val wanted = nearDays.mapNotNull { days.getOrNull(it) }.flatMap { d ->
            PhotoStacks.burstCandidates(d.items, { (m, _) -> facts[m.id] }, { it.first is Doc.Media.Video })
        }.associate { (m, card) -> PhotoMeta.displayPhotoId(m.id, facts[m.id]) to card.vaultId }
        if (wanted.isNotEmpty()) model.looks.look(wanted, model)
    }
    val signatures = model.looks.signatures
    val stackedDays = remember(days, stacks, Settings.unstackedPhotoStacks, Settings.photoStackTopPicks, signatures) {
        fun shown(m: Doc.Media) = PhotoMeta.displayPhotoId(m.id, facts[m.id])
        days.map { d ->
            d.day to PhotoStacks.groupDay(
                items = d.items,
                enabled = stacks,
                idOf = { it.first.id },
                factsOf = { (m, _) -> facts[m.id] },
                isVideo = { it.first is Doc.Media.Video },
                unstacked = Settings.unstackedPhotoStacks,
                topPicks = Settings.photoStackTopPicks,
                visuallySimilar = { a, b -> PhotoStacks.looksAlike(shown(a.first), shown(b.first), signatures) },
            )
        }
    }
    val chosenItems = if (picked.isEmpty()) emptyList() else all.filter { it.first.id in picked }
    val editableChosen = chosenItems.filter { model.canEdit(it.second) }
    val allChosenFav = editableChosen.isNotEmpty() && editableChosen.all { facts[it.first.id]?.favorite == true }
    val trashableCardIds = chosenItems.map { it.second }.distinctBy { it.id }
        .filter { dev.notesapp.core.MediaEntry.isPureMedia(it) && model.canManage(it) }.map { it.id }
    val baseTitle = inSpace?.let { model.vault(it)?.name } ?: "Photos"
    Column(Modifier.fillMaxSize().background(Theme.bg)) {
        TopBar(
            if (picked.isEmpty()) baseTitle else "${picked.size} picked", openDrawer, eye = false,
            search = if (searching && picked.isEmpty()) TopBarSearch(query, "Search $baseTitle", { query = it }) { searching = false; query = "" } else null,
        ) {
            if (picked.isNotEmpty()) {
                if (editableChosen.isNotEmpty()) {
                    TextButton(onClick = {
                        model.setMediaFavorites(editableChosen.map { it.second.id to it.first.id }, !allChosenFav)
                    }) { Text(if (allChosenFav) "Unfavorite" else "Favorite") }
                }
                if (trashableCardIds.isNotEmpty()) {
                    TextButton(onClick = {
                        model.trash(trashableCardIds)
                        picked = emptySet()
                    }) { Text("Trash", color = Theme.alert) }
                }
                TextButton(onClick = {
                    model.scope.launch {
                        val files = chosenItems.mapNotNull { (m, _) -> Attachments.fileFor(m.id, if (m is Doc.Media.Video) m.file.name else "Photo ${m.id.take(8)}.jpg", model) }
                        if (files.isNotEmpty()) shareFiles(context, files)
                    }
                }) { Text("Share") }
                TextButton(onClick = { picked = emptySet() }) { Text("Done") }
            } else {
                if (canUpload) {
                    IconButton(onClick = {
                        addVisuals.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                    }) {
                        Icon(Icons.Outlined.Add, "Add photos or videos", tint = Theme.text)
                    }
                }
                IconButton(onClick = { searching = !searching; if (!searching) query = "" }) {
                    Icon(Icons.Outlined.Search, "Search photos", tint = Theme.text)
                }
                if (inSpace != null) SpaceMenuButton(inSpace)
            }
        }
        BackHandler(searching) { searching = false; query = "" }
        BackHandler(picked.isNotEmpty()) { picked = emptySet() }
        LibraryFilterRow(
            filter, { filter = it },
            mode = FilterRowMode.Photos,
            space = filter.vaultId == null || filter.across,
            compact = openDrawer != null,
            leadOn = kind != "All" || favoritesOnly,
            onClear = { kind = "All"; favoritesOnly = false },
        ) {
            PickMenuChip("Type", if (kind == "All") "Type" else kind, kind != "All") {
                listOf(
                    FilterPickItem("any", "Any type", checked = kind == "All") { kind = "All" },
                    FilterPickItem("photos", "Photos", Icons.Outlined.Photo, checked = kind == "Photos") { kind = "Photos" },
                    FilterPickItem("videos", "Videos", Icons.Outlined.Videocam, checked = kind == "Videos") { kind = "Videos" },
                )
            }
            Row(
                Modifier.clip(RoundedCornerShape(50))
                    .background(if (favoritesOnly) Theme.accent else Theme.surface)
                    .border(1.dp, if (favoritesOnly) Theme.accent else Theme.line, RoundedCornerShape(50))
                    .toggleable(
                        value = favoritesOnly,
                        role = androidx.compose.ui.semantics.Role.Checkbox,
                        onValueChange = { favoritesOnly = it },
                    )
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    if (favoritesOnly) Icons.Outlined.Star else Icons.Outlined.StarBorder,
                    null,
                    Modifier.size(14.dp),
                    tint = if (favoritesOnly) Theme.onAccent else Theme.text,
                )
                Text("Favorites", fontSize = 13.sp, color = if (favoritesOnly) Theme.onAccent else Theme.text)
            }
        }
        var importingLibrary by remember { mutableStateOf(false) }
        if (all.isEmpty()) {
            Column(Modifier.fillMaxWidth().padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    when {
                        q.isNotEmpty() -> "No photos here have “$q” in their entries."
                        favoritesOnly -> "No favorited photos here yet. Star any photo from its viewer or menu."
                        filter.isNarrowed || kind != "All" -> "No photos here match. Take a filter off above, or pick another."
                        else -> "No photos yet. Add one to an entry with the photo button, or upload directly here."
                    },
                    color = Theme.muted, textAlign = TextAlign.Center,
                )
                if (canUpload && q.isEmpty() && !favoritesOnly && !filter.isNarrowed && kind == "All") {
                    androidx.compose.material3.Button(onClick = {
                        addVisuals.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                    }) { Text("Add photos or videos") }
                    androidx.compose.material3.OutlinedButton(onClick = { importingLibrary = true }) {
                        Text("Import photo library")
                    }
                }
            }
            if (importingLibrary) PhotoLibraryImportDialog(defaultVaultId = filter.vaultId) { importingLibrary = false }
            return@Column
        }
        PhotoScroll("${model.accountId} photos", stackedDays, Modifier.weight(1f).imePadding(), nearDays = { nearDays = it }, head = { day, modifier ->
            Text(DateKey.relativeDay(day, model.today), modifier.clickable {
                if (picked.isNotEmpty()) {
                    val ids = days.first { it.day == day }.items.map { it.first.id }
                    picked = if (ids.all { it in picked }) picked - ids.toSet() else picked + ids
                } else {
                    datesFrom = day
                }
            }, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }, above = {
            if (visiblePeople.isNotEmpty() || selectedPersonId != null || PhotoPeopleStore.running) {
                PeopleStripView(
                    people = visiblePeople,
                    selectedId = selectedPersonId,
                    unscannedCount = unscannedPeopleCount,
                    onSelect = { selectedPersonId = it },
                    onScan = { PhotoPeopleStore.scanPhotos(model, scannableInScope) },
                )
            }
            if (memories.isNotEmpty() && selectedPersonId == null) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    for (mem in memories) {
                        val (coverMedia, coverCard) = mem.cover
                        val coverFacts = facts[coverMedia.id]
                        Box(
                            Modifier.size(170.dp, 120.dp).clip(RoundedCornerShape(12.dp)).border(1.dp, Theme.line, RoundedCornerShape(12.dp))
                                .clickable { viewingCustom = Triple(mem.items, coverMedia.id, null) },
                        ) {
                            FillThumb(coverMedia, coverCard.vaultId, Modifier.fillMaxSize(), facts = coverFacts, edge = 400, name = "")
                            Box(
                                Modifier.fillMaxSize().background(
                                    androidx.compose.ui.graphics.Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.72f))),
                                ),
                            )
                            Column(Modifier.align(Alignment.BottomStart).padding(10.dp)) {
                                Text(mem.title, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                // A trip's dates and count can take two.
                                Text(mem.subtitle, color = Color.White.copy(alpha = 0.85f), fontSize = 11.sp, lineHeight = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            }
            Text(count, Modifier.padding(bottom = 4.dp), color = Theme.muted, fontSize = 14.sp)
        }) { slot ->
            val (m, card) = slot.top
            var menu by remember { mutableStateOf(false) }
            val told = facts[m.id]
            FillThumb(
                m, card.vaultId,
                Modifier.testTag("photo-tile").fillMaxSize().semantics { if (picked.isNotEmpty()) selected = m.id in picked }.combinedClickable(
                    onClick = {
                        if (picked.isNotEmpty()) {
                            picked = if (m.id in picked) picked - m.id else picked + m.id
                        } else if (slot.items.size > 1) {
                            viewingCustom = Triple(slot.items, m.id, slot.stackKey)
                        } else {
                            viewing = m.id
                        }
                    },
                    onLongClick = { menu = true },
                ),
                facts = told,
                edge = 400,
                name = if (slot.items.size > 1) "Photo stack of ${slot.items.size} shots in ${card.displayTitle}" else "${mediaName(m)} in ${card.displayTitle}",
            )
            if (told?.favorite == true) FavoriteMark()
            if (picked.isNotEmpty()) {
                Icon(if (m.id in picked) Icons.Outlined.CheckCircle else Icons.Outlined.RadioButtonUnchecked, null, Modifier.align(Alignment.TopStart).padding(6.dp).size(22.dp), tint = Color.White)
            } else if (slot.items.size > 1) {
                Row(
                    Modifier.align(Alignment.TopStart).padding(5.dp).clip(RoundedCornerShape(50))
                        .background(Color.Black.copy(alpha = 0.6f)).padding(horizontal = 6.dp, vertical = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Layers, null, Modifier.size(11.dp), tint = Color.White)
                    Text("${slot.items.size}", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            DropdownMenu(menu, { menu = false }) {
                DropdownMenuItem(text = { Text("Pick") }, onClick = { menu = false; picked = picked + m.id })
                PhotoMenu(m.id, card) { menu = false }
            }
        }
    }
    datesFrom?.let { d -> DatesDialog(filter, d, { filter = it }) { datesFrom = null } }
    viewingCustom?.let { (items, start, stackKey) ->
        MediaViewer(items.map { it.first }, start, items.firstOrNull { it.first.id == start }?.second?.vaultId ?: "", items.associate { it.first.id to it.second }, stackKey = stackKey) { viewingCustom = null }
    }
    viewing?.let { start -> MediaViewer(all.map { it.first }, start, all.firstOrNull { it.first.id == start }?.second?.vaultId ?: "", all.associate { it.first.id to it.second }) { viewing = null } }
}

/** What a screen reader calls a photo or a video. */
fun mediaName(media: Doc.Media): String = when {
    media.look == "sticker" -> "Sticker"
    media.look == "gif" -> "GIF"
    media.look == "round" -> "Video message"
    media is Doc.Media.Video -> "Video"
    else -> "Photo"
}

/** The star on a favorite's tile. */
@Composable
fun androidx.compose.foundation.layout.BoxScope.FavoriteMark() =
    Icon(Icons.Outlined.Star, "Favorited", Modifier.align(Alignment.BottomStart).padding(5.dp).size(16.dp), tint = Color(0xFFFFD54F))

/**
 * Days of photos laid out in rows that fill the width (`PhotoRows`), scrolled as a whole under what's `above` them,
 * with the rail: the Photos page, and the Map's photos. It opens where `keep` was left.
 */
@Composable
fun PhotoScroll(
    keep: String,
    days: List<Pair<String, List<dev.notesapp.core.PhotoStackSlot<Pair<Doc.Media, Card>>>>>,
    modifier: Modifier = Modifier,
    head: @Composable (day: String, modifier: Modifier) -> Unit,
    scroll: androidx.compose.foundation.ScrollState = rememberScrollState(),
    /** Told which days (by place in `days`) are near the screen, as they change. */
    nearDays: ((List<Int>) -> Unit)? = null,
    above: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit = {},
    tile: @Composable androidx.compose.foundation.layout.BoxScope.(dev.notesapp.core.PhotoStackSlot<Pair<Doc.Media, Card>>) -> Unit,
) {
    val model = LocalModel.current
    KeepPlace(keep, scroll)
    val railKeys = remember(days) { days.flatMap { (day, slots) -> slots.map { day } } }
    // Where the photos' box is in the scrolled content, and each photo there, in pixels, for the rail.
    var content by remember { mutableStateOf<androidx.compose.ui.layout.LayoutCoordinates?>(null) }
    var boxTop by remember { mutableStateOf(0f) }
    var laidTiles by remember { mutableStateOf(emptyList<PhotoRows.Tile>()) }
    val density = androidx.compose.ui.platform.LocalDensity.current.density
    // The stretch of the scrolled content near what's in view, in pixels: only photos in it are drawn, as on the
    // web, since thousands at once each load and decode their picture. It moves in steps of half a screen.
    val near by remember {
        derivedStateOf {
            val screen = scroll.viewportSize.coerceAtLeast(1).toFloat()
            val step = maxOf(200f * density, screen / 2)
            kotlin.math.floor((scroll.value - screen * 1.5f) / step) * step to kotlin.math.ceil((scroll.value + screen * 2.5f) / step) * step
        }
    }
    Box(modifier) {
        Column(Modifier.verticalScroll(scroll).onGloballyPositioned { content = it }.padding(16.dp)) {
            above()
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val width = maxWidth.value
                val laid = remember(days, width, PhotoShapes.version) {
                    PhotoRows.layout(days.map { (_, slots) ->
                        slots.map { slot ->
                            val m = slot.top.first
                            val h = (m as? Doc.Media.Video)?.file?.height
                            PhotoShapes.ratios[m.id] ?: (m as? Doc.Media.Photo)?.ratio?.toFloat()
                                ?: (if (m is Doc.Media.Video && h != null && h > 0) (m.file.width ?: 1.0).toFloat() / h.toFloat() else 1f)
                        }
                    }, PhotoRows.options(width))
                }
                val (tiles, heads, height) = laid
                val flatTiles = remember(laid) { tiles.flatten() }
                SideEffect { if (laidTiles !== flatTiles) laidTiles = flatTiles }
                // In bands no taller than BAND, each starting with a day below all that's above it: one box as tall as
                // thousands of photos is more than a layout can say (its constraints top out at about 260,000 pixels).
                val bands = remember(heads, tiles, height) {
                    val starts = mutableListOf(0)
                    var top = 0f
                    var foot = 0f
                    heads.forEachIndexed { d, head ->
                        if (d > 0 && head.y >= foot && head.y - top > BAND) { starts.add(d); top = head.y }
                        foot = maxOf(foot, head.y + head.h, tiles[d].maxOfOrNull { it.y + it.h } ?: 0f)
                    }
                    starts.mapIndexed { k, first ->
                        val next = starts.getOrNull(k + 1)
                        Triple(first, next ?: heads.size, if (k == 0) 0f else heads[first].y) to (next?.let { heads[it].y } ?: height)
                    }
                }
                Column(Modifier.fillMaxWidth().onGloballyPositioned { box -> content?.let { boxTop = it.localPositionOf(box, androidx.compose.ui.geometry.Offset.Zero).y } }) {
                    val (from, to) = near
                    // Where a stretch of the laid-out photos is in the scrolled content, and whether it's near the screen.
                    fun shown(y: Float, h: Float) = boxTop + (y + h) * density >= from && boxTop + y * density <= to
                    if (nearDays != null) {
                        val nearDayIndices = days.indices.filter { d -> shown(heads[d].y, (tiles[d].maxOfOrNull { it.y + it.h } ?: (heads[d].y + heads[d].h)) - heads[d].y) }
                        LaunchedEffect(nearDayIndices) { nearDays(nearDayIndices) }
                    }
                    for ((span, bottom) in bands) {
                        val (firstDay, endDay, top) = span
                        Box(Modifier.fillMaxWidth().height((bottom - top).dp)) {
                            if (shown(top, bottom - top)) for (d in firstDay until endDay) {
                                val (day, slots) = days[d]
                                val at = heads[d]
                                if (shown(at.y, tiles[d].maxOfOrNull { it.y + it.h - at.y } ?: at.h)) {
                                    // As wide as the day's photos on its row, as the web's, so it never runs into the next day's.
                                    Row(Modifier.offset(at.x.dp, (at.y - top).dp).width(at.w.dp).height(at.h.dp).padding(bottom = 8.dp), verticalAlignment = Alignment.Bottom) {
                                        head(day, Modifier)
                                    }
                                    slots.forEachIndexed { i, slot ->
                                        val b = tiles[d][i]
                                        if (shown(b.y, b.h)) key(slot.id) {
                                            Box(Modifier.offset(b.x.dp, (b.y - top).dp).size(b.w.dp, b.h.dp)) { tile(slot) }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Each photo by the day it was taken, as the web's.
        val railTops = remember(laidTiles, boxTop, density) { laidTiles.map { boxTop + it.y * density } }
        val railFeet = remember(laidTiles, boxTop, density) { laidTiles.map { boxTop + (it.y + it.h) * density } }
        LaidRail(scroll, railKeys, railTops, railFeet, { DateKey.relativeDay(it, model.today) }, Modifier.align(Alignment.CenterEnd), topClearancePx = boxTop)
        if (railKeys.size > 20 && scroll.maxValue > 0) {
            val scope = androidx.compose.runtime.rememberCoroutineScope()
            var showJump by remember { mutableStateOf(false) }
            LaunchedEffect(scroll.isScrollInProgress) {
                if (scroll.isScrollInProgress) {
                    showJump = true
                } else if (showJump) {
                    kotlinx.coroutines.delay(1800L)
                    showJump = false
                }
            }
            if (showJump) {
                ScrollTopBottomButtons(
                    onTop = { scope.launch { scroll.animateScrollTo(0) } },
                    onBottom = { scope.launch { scroll.animateScrollTo(scroll.maxValue) } },
                    modifier = Modifier.align(Alignment.BottomEnd),
                )
            }
        }
    }
}

/** The tallest band of the Photos page's layout, in points: see `bands` there. */
private const val BAND = 20_000f

/** A photo or a video's still filling its tile, cut to its shape; its shape kept once it's seen. */
@Composable
fun FillThumb(
    media: Doc.Media,
    vaultId: String,
    modifier: Modifier = Modifier,
    facts: PhotoFacts? = null,
    cornerRadius: Dp = 6.dp,
    edge: Int = 800,
    /** What a screen reader calls it; empty where words beside it already say. */
    name: String = mediaName(media),
) {
    val model = LocalModel.current
    val id = when (media) {
        is Doc.Media.Photo -> PhotoMeta.displayPhotoId(media.id, facts)
        is Doc.Media.Video -> media.file.poster ?: Doc.posterId(media.file.id)
    }
    val knownRatio = when (media) {
        is Doc.Media.Photo -> media.ratio?.toFloat()
        is Doc.Media.Video -> media.file.height?.takeIf { it > 0 }?.let { h -> (media.file.width ?: 1.0).toFloat() / h.toFloat() }
    }
    val image by produceState<android.graphics.Bitmap?>(null, id, edge) {
        value = Attachments.bitmap(id, model, edge)
        value?.let { if (it.height > 0) PhotoShapes.keep(media.id, it.width.toFloat() / it.height, knownRatio) }
    }
    val isSticker = media.look == "sticker"
    val boxMod = if (cornerRadius > 0.dp) modifier.clip(RoundedCornerShape(cornerRadius)) else modifier
    val named = if (name.isEmpty()) boxMod else boxMod.semantics { contentDescription = name }
    Box(named.background(if (isSticker) Color.Transparent else Theme.sunken), contentAlignment = Alignment.Center) {
        val b = image
        val img = remember(b) { b?.asImageBitmap() }
        if (img != null) androidx.compose.foundation.Image(
            img, null, Modifier.fillMaxSize(),
            contentScale = if (isSticker) ContentScale.Fit else ContentScale.Crop,
        )
        else Icon(if (media is Doc.Media.Video) Icons.Outlined.Videocam else Icons.Outlined.Photo, null, tint = Theme.muted)
        if (media is Doc.Media.Video && !isSticker) {
            if (media.look == "gif") GifBadge(Modifier.align(Alignment.TopEnd))
            else VideoMark(media.file.duration, Modifier.align(if (media.look == "round") Alignment.BottomCenter else Alignment.TopEnd))
        } else if (PhotoMeta.liveMotion(facts) != null) {
            LiveBadge(modifier = Modifier.align(Alignment.TopEnd))
        }
    }
}
