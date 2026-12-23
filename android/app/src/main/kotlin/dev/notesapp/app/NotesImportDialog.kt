package dev.notesapp.app

import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.ExternalImporters
import dev.notesapp.core.MarkdownImport
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.WhatsAppImport
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.util.zip.ZipInputStream

private const val NOTES_MAX_ZIP_ENTRIES = 25_000
private const val NOTES_MAX_ENTRY_BYTES = 100L * 1024L * 1024L
private const val NOTES_MAX_TOTAL_BYTES = 1024L * 1024L * 1024L
private const val NOTES_MAX_JSON_BYTES = 25 * 1024 * 1024
private const val NOTES_MAX_MD_BYTES = 10 * 1024 * 1024

private enum class NotesImportKind(val label: String) {
    Keep("Google Keep Takeout"),
    DayOne("Day One Journal"),
    NotionZip("Notion Export (ZIP)"),
    Markdown("Markdown / Obsidian"),
}

private data class MdSourceFile(val path: String, val file: File)

private data class ScannedNotesImport(
    val kind: NotesImportKind,
    val keepNotes: List<ExternalImporters.ParsedKeepNote> = emptyList(),
    val dayOneEntries: List<ExternalImporters.ParsedDayOneEntry> = emptyList(),
    val markdownFiles: List<MdSourceFile> = emptyList(),
    val mediaByPath: Map<String, File> = emptyMap(),
    val mediaByBase: Map<String, File> = emptyMap(),
)

private fun scanNotesUris(context: Context, uris: List<Uri>, dir: File): ScannedNotesImport {
    val keepNotes = mutableListOf<ExternalImporters.ParsedKeepNote>()
    val dayOneEntries = mutableListOf<ExternalImporters.ParsedDayOneEntry>()
    val mdFiles = mutableListOf<MdSourceFile>()
    val mediaByPath = LinkedHashMap<String, File>()
    val mediaByBase = LinkedHashMap<String, File>()
    var fileCounter = 0
    var totalBytes = 0L

    fun inspectJsonText(text: String) {
        val el = runCatching { json.parseToJsonElement(text) }.getOrNull() ?: return
        when {
            ExternalImporters.isKeepNoteJson(el) -> ExternalImporters.parseKeepNote(el)?.let { if (!it.trashed) keepNotes.add(it) }
            ExternalImporters.isDayOneJson(el) -> dayOneEntries.addAll(ExternalImporters.parseDayOneExport(el))
        }
    }

    fun handleEntry(relPath: String, file: File) {
        val norm = relPath.replace('\\', '/').trimStart('/')
        val base = norm.substringAfterLast('/')
        if (norm.contains("__MACOSX/") || base.startsWith("._") || base.isEmpty()) return
        val lower = base.lowercase()
        when {
            lower.endsWith(".json") -> runCatching {
                file.inputStream().use { it.readBounded(NOTES_MAX_JSON_BYTES) }?.decodeToString()?.let(::inspectJsonText)
            }
            lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdown") || lower.endsWith(".txt") -> {
                if (file.length() <= NOTES_MAX_MD_BYTES) {
                    mdFiles.add(MdSourceFile(norm, file))
                }
            }
            else -> {
                mediaByPath[norm.lowercase()] = file
                mediaByBase[base.lowercase()] = file
            }
        }
    }

    for (uri in uris) {
        val name = context.contentResolver.queryOpenableMeta(uri).first ?: "import.bin"
        val stream = context.contentResolver.openInputStream(uri) ?: continue
        stream.use { input ->
            if (name.endsWith(".zip", ignoreCase = true)) {
                ZipInputStream(input).use { zis ->
                    while (true) {
                        val entry = zis.nextEntry ?: break
                        if (entry.isDirectory) continue
                        if (++fileCounter > NOTES_MAX_ZIP_ENTRIES) break
                        val norm = entry.name.replace('\\', '/').trimStart('/')
                        val base = norm.substringAfterLast('/')
                        if (norm.contains("__MACOSX/") || base.startsWith("._") || base.isEmpty()) continue
                        val out = File(dir, "${fileCounter}_${base.replace(Regex("[^a-zA-Z0-9._-]"), "_")}")
                        var entryBytes = 0L
                        out.outputStream().use { fos ->
                            val buf = ByteArray(16 * 1024)
                            while (true) {
                                val n = zis.read(buf)
                                if (n <= 0) break
                                entryBytes += n
                                totalBytes += n
                                if (entryBytes > NOTES_MAX_ENTRY_BYTES || totalBytes > NOTES_MAX_TOTAL_BYTES) {
                                    throw IllegalArgumentException("Archive exceeds the on-device import size limit.")
                                }
                                fos.write(buf, 0, n)
                            }
                        }
                        handleEntry(norm, out)
                    }
                }
            } else {
                val bytes = input.readBounded(50 * 1024 * 1024) ?: throw IllegalArgumentException("File too large to import.")
                val out = File(dir, "${++fileCounter}_${name.replace(Regex("[^a-zA-Z0-9._-]"), "_")}")
                out.writeBytes(bytes)
                handleEntry(name, out)
            }
        }
    }

    return when {
        keepNotes.isNotEmpty() -> ScannedNotesImport(NotesImportKind.Keep, keepNotes = keepNotes, mediaByPath = mediaByPath, mediaByBase = mediaByBase)
        dayOneEntries.isNotEmpty() -> ScannedNotesImport(NotesImportKind.DayOne, dayOneEntries = dayOneEntries, mediaByPath = mediaByPath, mediaByBase = mediaByBase)
        mdFiles.isNotEmpty() -> {
            val isNotion = mdFiles.any { ExternalImporters.hasNotionUuid(it.path) }
            ScannedNotesImport(
                kind = if (isNotion) NotesImportKind.NotionZip else NotesImportKind.Markdown,
                markdownFiles = mdFiles,
                mediaByPath = mediaByPath,
                mediaByBase = mediaByBase,
            )
        }
        else -> throw IllegalArgumentException("No Google Keep, Day One, Notion, or Markdown notes were found in those files.")
    }
}

internal suspend fun resolveImportTagIds(
    model: AppModel,
    expectedRepo: dev.notesapp.core.Repository,
    vaultId: String,
    names: List<String>,
    cache: MutableMap<String, String>,
    group: String?,
    canStillWrite: () -> Boolean,
): List<String> {
    if (names.isEmpty() || !canStillWrite()) return emptyList()
    if (cache.isEmpty()) {
        for (t in model.index.tags) {
            if (t.vaultId == vaultId || t.payload["scope"]?.toString()?.contains("vault") != true) {
                cache[t.title.trim().lowercase()] = t.id
            }
        }
    }
    val out = mutableListOf<String>()
    for (raw in names) {
        if (!canStillWrite()) break
        val clean = raw.trim()
        if (clean.isEmpty()) continue
        val key = clean.lowercase()
        val id = cache[key] ?: run {
            val created = expectedRepo.createTag(title = clean, vaultId = vaultId, group = group)
            cache[key] = created.id
            created.id
        }
        if (id !in out) out.add(id)
    }
    return out
}

internal suspend fun attachLocalMediaFile(
    file: File,
    displayName: String,
    mimeHint: String?,
    vaultId: String,
    model: AppModel,
    givenId: String? = null,
): Pair<JsonObject, String>? {
    val mime = mimeHint?.takeIf { it.contains('/') } ?: WhatsAppImport.mimeOf(displayName).ifEmpty { "application/octet-stream" }
    val kind = WhatsAppImport.classifyMedia(displayName, mime)
    val maxBytes = when (kind) {
        WhatsAppImport.MediaKind.video -> Attachments.MAX_IN_MEMORY_VIDEO_BYTES
        WhatsAppImport.MediaKind.photo, WhatsAppImport.MediaKind.sticker -> Attachments.MAX_IN_MEMORY_IMAGE_BYTES
        else -> Attachments.MAX_IN_MEMORY_IMAGE_BYTES
    }
    val raw = withContext(Dispatchers.IO) {
        runCatching { file.inputStream().use { it.readBounded(maxBytes) } }.getOrNull()
    } ?: return null
    if (raw.isEmpty()) return null
    return when (kind) {
        WhatsAppImport.MediaKind.photo, WhatsAppImport.MediaKind.sticker -> {
            val node = runCatching { Attachments.addPhoto(raw, vaultId, model, given = givenId, fileName = displayName).obj }.getOrNull() ?: return null
            node to "photo"
        }
        WhatsAppImport.MediaKind.video -> {
            val node = runCatching { Attachments.addVideo(raw, displayName, mime, vaultId, model, given = givenId).obj }.getOrNull() ?: return null
            node to "video"
        }
        WhatsAppImport.MediaKind.audio -> {
            val ext = displayName.substringAfterLast('.', "m4a").lowercase()
            val dur = runCatching { Attachments.probeDuration(raw, ext) }.getOrNull()
            val node = runCatching { Attachments.addFile(raw, displayName, mime, vaultId, model, duration = dur, given = givenId).obj }.getOrNull() ?: return null
            node to "audio"
        }
        WhatsAppImport.MediaKind.file -> {
            val node = runCatching { Attachments.addFile(raw, displayName, mime, vaultId, model, given = givenId).obj }.getOrNull() ?: return null
            node to "file"
        }
    }
}

@Composable
fun NotesImportDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current

    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { !it.isWithheld && it.id !in model.lockedVaults && it.canPost }
    }

    var reading by remember { mutableStateOf(false) }
    var scanned by remember { mutableStateOf<ScannedNotesImport?>(null) }
    var tempDir by remember { mutableStateOf<File?>(null) }
    var destVaultId by remember { mutableStateOf(writableVaults.firstOrNull()?.id) }
    var includeArchived by remember { mutableStateOf(true) }
    var importing by remember { mutableStateOf(false) }
    var cancelled by remember { mutableStateOf(false) }
    var doneCount by remember { mutableIntStateOf(0) }
    var totalCount by remember { mutableIntStateOf(0) }
    var error by remember { mutableStateOf<String?>(null) }
    var summary by remember { mutableStateOf<Pair<String, String>?>(null) }

    fun cleanup() {
        tempDir?.let { runCatching { it.deleteRecursively() } }
        tempDir = null
    }
    DisposableEffect(Unit) { onDispose { cleanup() } }

    fun closeSafe() {
        if (importing) {
            cancelled = true
            return
        }
        cleanup()
        onClose()
    }

    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        reading = true
        error = null
        summary = null
        model.scope.launch {
            try {
                cleanup()
                val dir = File(context.cacheDir, "notes-import-${System.currentTimeMillis()}").apply { mkdirs() }
                tempDir = dir
                scanned = withContext(Dispatchers.IO) { scanNotesUris(context, uris, dir) }
            } catch (e: Exception) {
                cleanup()
                error = e.message ?: "Couldn’t inspect those files."
            } finally {
                reading = false
            }
        }
    }

    fun startImport() {
        val cur = scanned ?: return
        if (model.viewOnly) {
            error = "This device is in view-only mode."
            return
        }
        val vaultId = destVaultId ?: writableVaults.firstOrNull()?.id ?: run {
            error = "Unlock a space first."
            return
        }
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        importing = true
        cancelled = false
        error = null
        doneCount = 0
        model.scope.launch {
            try {
                fun canStillWrite(): Boolean =
                    model.accountId == expectedAccount &&
                        model.repo === expectedRepo &&
                        !model.viewOnly &&
                        vaultId !in model.lockedVaults &&
                        model.vault(vaultId)?.isWithheld != true

                val tagCache = mutableMapOf<String, String>()
                val meAuthor = model.account?.let { dev.notesapp.core.CardAuthor(it.id, it.name, it.picture) }
                var added = 0
                var skipped = 0
                var mediaCount = 0

                when (cur.kind) {
                    NotesImportKind.Keep -> {
                        val list = cur.keepNotes.filter { includeArchived || !it.archived }
                        totalCount = list.size
                        val group = if (list.size <= 500) expectedRepo.action() else null
                        for (note in list) {
                            if (cancelled || !canStillWrite()) break
                            val cid = ExternalImporters.keepCardId(vaultId, note.dedupSeed)
                            if (expectedRepo.card(cid) != null) {
                                skipped++
                                doneCount++
                                continue
                            }
                            val mediaNodes = mutableListOf<JsonObject>()
                            var firstKind: String? = null
                            for (att in note.attachments) {
                                if (cancelled || !canStillWrite()) break
                                val f = cur.mediaByPath[att.filePath.lowercase()] ?: cur.mediaByBase[att.filePath.substringAfterLast('/').lowercase()] ?: continue
                                attachLocalMediaFile(f, att.filePath.substringAfterLast('/'), att.mimetype, vaultId, model)?.let { (n, k) ->
                                    mediaNodes.add(n)
                                    if (firstKind == null) firstKind = k
                                    mediaCount++
                                }
                            }
                            if (cancelled || !canStillWrite()) break
                            val baseBlocks = (note.content.obj?.get("content") as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
                            val doc = jobj("type" to j("doc"), "content" to jarr((mediaNodes + baseBlocks).ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
                            val tagIds = resolveImportTagIds(model, expectedRepo, vaultId, note.tags, tagCache, group, ::canStillWrite)
                            if (cancelled || !canStillWrite()) break
                            val extra = mutableMapOf<String, JsonElement>()
                            meAuthor?.let { extra["author"] = it.json }
                            note.color?.let { extra["color"] = j(it) }
                            note.pinnedAt?.let { extra["pinnedAt"] = j(it) }
                            note.editedAt?.let { extra["editedAt"] = j(it) }
                            if (note.archived) extra["archived"] = j(true)
                            firstKind?.let { extra["media"] = j(it) }
                            expectedRepo.createNote(id = cid, title = note.title, content = doc, tags = tagIds, vaultId = vaultId, createdAt = note.createdAt, extra = JsonObject(extra), group = group, auto = group == null)
                            added++
                            doneCount++
                        }
                    }
                    NotesImportKind.DayOne -> {
                        totalCount = cur.dayOneEntries.size
                        val group = if (cur.dayOneEntries.size <= 500) expectedRepo.action() else null
                        for (entry in cur.dayOneEntries) {
                            if (cancelled || !canStillWrite()) break
                            val cid = ExternalImporters.dayOneCardId(vaultId, entry.uuid)
                            if (expectedRepo.card(cid) != null) {
                                skipped++
                                doneCount++
                                continue
                            }
                            val mediaNodes = mutableListOf<JsonObject>()
                            var firstKind: String? = null
                            for (m in entry.media) {
                                if (cancelled || !canStillWrite()) break
                                val candidate1 = "${m.md5}.${m.ext}".lowercase()
                                val f = cur.mediaByBase[candidate1] ?: cur.mediaByBase.entries.firstOrNull { it.key.startsWith(m.md5.lowercase()) }?.value ?: continue
                                attachLocalMediaFile(f, f.name.substringAfter('_'), null, vaultId, model)?.let { (n, k) ->
                                    mediaNodes.add(n)
                                    if (firstKind == null) firstKind = k
                                    mediaCount++
                                }
                            }
                            if (cancelled || !canStillWrite()) break
                            val baseBlocks = (entry.content.obj?.get("content") as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
                            val doc = jobj("type" to j("doc"), "content" to jarr((mediaNodes + baseBlocks).ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
                            val tagIds = resolveImportTagIds(model, expectedRepo, vaultId, entry.tags, tagCache, group, ::canStillWrite)
                            if (cancelled || !canStillWrite()) break
                            val extra = mutableMapOf<String, JsonElement>()
                            meAuthor?.let { extra["author"] = it.json }
                            entry.pinnedAt?.let { extra["pinnedAt"] = j(it) }
                            entry.editedAt?.let { extra["editedAt"] = j(it) }
                            entry.location?.let { extra["location"] = it.json }
                            firstKind?.let { extra["media"] = j(it) }
                            expectedRepo.createNote(id = cid, title = entry.title, content = doc, tags = tagIds, vaultId = vaultId, createdAt = entry.createdAt, extra = JsonObject(extra), group = group, auto = group == null)
                            added++
                            doneCount++
                        }
                    }
                    NotesImportKind.NotionZip, NotesImportKind.Markdown -> {
                        totalCount = cur.markdownFiles.size
                        val group = if (cur.markdownFiles.size <= 500) expectedRepo.action() else null
                        // Pre-clean Markdown texts and parse all files together so cross-note `[[wikilinks]]` resolve.
                        val cleanedItems = withContext(Dispatchers.IO) {
                            cur.markdownFiles.mapNotNull { mf ->
                                val rawText = runCatching {
                                    mf.file.inputStream().use { it.readBounded(NOTES_MAX_MD_BYTES) }?.decodeToString()
                                }.getOrNull() ?: return@mapNotNull null
                                val (cleanedMd, refs) = ExternalImporters.extractLocalMediaRefs(rawText, mf.path) { ref ->
                                    cur.mediaByPath.containsKey(ref.resolved.lowercase()) || cur.mediaByBase.containsKey(ref.basename.lowercase())
                                }
                                Triple(mf.path, cleanedMd, refs)
                            }
                        }
                        if (!canStillWrite()) {
                            error = "Import stopped because the space was locked."
                            return@launch
                        }
                        val parsedEntries = withContext(Dispatchers.Default) {
                            MarkdownImport.entries(cleanedItems.map { it.first to it.second })
                        }
                        val entryByIndex = parsedEntries.withIndex().associate { it.index to it.value }
                        // Map each cleaned item to its parsed Entry (preserving order even when blank files are skipped).
                        var parsedCursor = 0
                        for ((path, cleanedMd, refs) in cleanedItems) {
                            if (cancelled || !canStillWrite()) break
                            val mediaNodes = mutableListOf<JsonObject>()
                            var firstKind: String? = null
                            for (ref in refs) {
                                if (cancelled || !canStillWrite()) break
                                val f = cur.mediaByPath[ref.resolved.lowercase()] ?: cur.mediaByBase[ref.basename.lowercase()] ?: continue
                                attachLocalMediaFile(f, ref.basename, null, vaultId, model)?.let { (n, k) ->
                                    mediaNodes.add(n)
                                    if (firstKind == null) firstKind = k
                                    mediaCount++
                                }
                            }
                            if (cancelled || !canStillWrite()) break
                            val singleParsed = MarkdownImport.entries(listOf(path to cleanedMd)).firstOrNull()
                            val parsed = if (singleParsed != null) {
                                entryByIndex[parsedCursor++] ?: singleParsed
                            } else {
                                null
                            }
                            // Skip type: tag or intentionally blank Markdown files unless local media was attached.
                            if (parsed == null && mediaNodes.isEmpty()) {
                                skipped++
                                doneCount++
                                continue
                            }
                            val rawTitle = parsed?.title?.takeIf { it.isNotBlank() } ?: path.substringAfterLast('/').substringBeforeLast('.')
                            val title = if (cur.kind == NotesImportKind.NotionZip) ExternalImporters.stripNotionUuid(rawTitle) else rawTitle
                            val bodyDoc = parsed?.content ?: MarkdownImport.doc(cleanedMd)
                            val baseBlocks = (bodyDoc.obj?.get("content") as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
                            val doc = jobj("type" to j("doc"), "content" to jarr((mediaNodes + baseBlocks).ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
                            val tagIds = resolveImportTagIds(model, expectedRepo, vaultId, parsed?.tags.orEmpty(), tagCache, group, ::canStillWrite)
                            if (cancelled || !canStillWrite()) break
                            val extra = mutableMapOf<String, JsonElement>()
                            meAuthor?.let { extra["author"] = it.json }
                            firstKind?.let { extra["media"] = j(it) }
                            if (parsed?.template == true) extra["template"] = j(true)
                            expectedRepo.createEntry(
                                todo = parsed?.kind == dev.notesapp.core.Entry.Kind.todo,
                                id = parsed?.id,
                                title = title,
                                content = doc,
                                pages = parsed?.pages.orEmpty(),
                                tags = tagIds,
                                vaultId = vaultId,
                                due = parsed?.due,
                                dueTime = parsed?.dueTime,
                                start = parsed?.start,
                                repeat = parsed?.repeat,
                                done = parsed?.done == true,
                                createdAt = parsed?.createdAt,
                                extra = JsonObject(extra),
                                group = group,
                                undoable = group != null,
                            )
                            added++
                            doneCount++
                        }
                    }
                }

                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                model.refresh()
                model.scope.launch { Attachments.upload(model) }
                model.sync?.schedule(model.scope, 0)
                val msg = buildString {
                    append("Imported $added ${if (added == 1) "note" else "notes"}")
                    if (mediaCount > 0) append(" ($mediaCount media files)")
                    if (skipped > 0) append(" · $skipped already here")
                    if (cancelled) append(" · stopped early")
                }
                summary = vaultId to msg
                model.say(msg, undoable = added > 0 && added <= 500)
            } catch (e: Exception) {
                error = e.message ?: "Import failed."
            } finally {
                importing = false
            }
        }
    }

    Dialog(onDismissRequest = ::closeSafe, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .widthIn(max = 520.dp)
                .fillMaxWidth(0.94f)
                .heightIn(max = 680.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.raised)
                .border(1.dp, Theme.line, RoundedCornerShape(16.dp))
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Import notes & journals", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(onClick = ::closeSafe) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "Pick a Google Keep Takeout .zip, Day One .zip/.json, Notion Markdown .zip, or Obsidian/Markdown files. Format and embedded attachments are detected automatically.",
                    fontSize = 13.5.sp,
                    color = Theme.muted,
                )
                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }

                when {
                    reading -> {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            CircularProgressIndicator(Modifier.padding(4.dp))
                            Text("Inspecting files…", fontSize = 14.sp, color = Theme.text)
                        }
                    }
                    importing -> {
                        Text("Importing $doneCount of $totalCount…", fontSize = 14.sp, color = Theme.text)
                        LinearProgressIndicator(
                            progress = { if (totalCount > 0) doneCount.toFloat() / totalCount else 0f },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    summary != null -> {
                        val (vid, msg) = summary!!
                        Text(msg, fontSize = 14.sp, color = Theme.text, fontWeight = FontWeight.Medium)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                cleanup()
                                onClose()
                                model.page = Page.Journal(StreamFilter(vaultId = vid))
                            }) { Text("Open space") }
                            OutlinedButton(onClick = { scanned = null; summary = null }) { Text("Import more") }
                        }
                    }
                    scanned == null -> {
                        Button(onClick = { pickFiles.launch(arrayOf("application/zip", "application/json", "text/*", "*/*")) }) {
                            Text("Choose .zip, .json, or .md files")
                        }
                    }
                    else -> {
                        val s = scanned!!
                        val count = when (s.kind) {
                            NotesImportKind.Keep -> s.keepNotes.count { includeArchived || !it.archived }
                            NotesImportKind.DayOne -> s.dayOneEntries.size
                            NotesImportKind.NotionZip, NotesImportKind.Markdown -> s.markdownFiles.size
                        }
                        Text("Detected: ${s.kind.label} ($count ${if (count == 1) "item" else "items"})", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Theme.text)
                        if (s.kind == NotesImportKind.Keep) {
                            val archivedCount = s.keepNotes.count { it.archived }
                            if (archivedCount > 0) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(checked = includeArchived, onCheckedChange = { includeArchived = it })
                                    Text("Include $archivedCount archived Keep notes", fontSize = 13.5.sp, color = Theme.text)
                                }
                            }
                        }
                        var destMenu by remember { mutableStateOf(false) }
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("Destination space", fontSize = 13.sp, color = Theme.muted)
                            Box {
                                OutlinedButton(onClick = { destMenu = true }) {
                                    Text(writableVaults.firstOrNull { it.id == destVaultId }?.name ?: "Choose space")
                                }
                                DropdownMenu(expanded = destMenu, onDismissRequest = { destMenu = false }) {
                                    for (v in writableVaults) {
                                        MenuCheck(v.name, destVaultId == v.id) {
                                            destVaultId = v.id
                                            destMenu = false
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (importing) {
                    OutlinedButton(onClick = { cancelled = true }) { Text("Stop") }
                } else if (scanned != null && summary == null) {
                    TextButton(onClick = { scanned = null; error = null }) { Text("Pick another") }
                    Spacer(Modifier.widthIn(8.dp))
                    Button(onClick = ::startImport, enabled = destVaultId != null) { Text("Import") }
                } else {
                    TextButton(onClick = ::closeSafe) { Text("Close") }
                }
            }
        }
    }
}
