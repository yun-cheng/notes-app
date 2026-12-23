package dev.notesapp.app

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.Button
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.Doc
import dev.notesapp.core.ImportPlan
import dev.notesapp.core.ImportSourceEntry
import dev.notesapp.core.PhotoImport
import dev.notesapp.core.PhotoMeta
import dev.notesapp.core.PhotoPlace
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import dev.notesapp.core.str
import dev.notesapp.core.with
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.time.Instant
import java.util.zip.ZipInputStream

private const val NEW_SPACE_ID = "__new__"
private const val UNDO_LOG_LIMIT = 500
private const val MAX_ZIP_ENTRY_BYTES = 1024L * 1024L * 1024L
private const val MAX_ZIP_TOTAL_BYTES = 4L * 1024L * 1024L * 1024L
private const val MAX_JSON_BYTES = 1024 * 1024

private sealed class ImportPayload {
    data class ContentUri(val uri: Uri) : ImportPayload()
    data class TempFile(val file: File) : ImportPayload()
}

private enum class ImportStage { Pick, Review, Importing, Done }

private data class ImportOutcome(
    val imported: Int,
    val failed: Int,
    val had: Int,
    val cancelled: Boolean,
    val vault: Vault,
)

/**
 * Guided bulk photo & video library importer matching the web's `PhotoLibraryImport.tsx`: accepts a Google Takeout
 * ZIP or folder (keeping `.json` sidecar dates taken, places, captions, and favorites), an iCloud Photos export
 * (pairing Live Photo stills with companion `.MOV` clips), or any local folder, resumable across runs and undoable
 * up to 500 items.
 */
@Composable
fun PhotoLibraryImportDialog(defaultVaultId: String? = null, onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current

    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { v ->
            v.id !in model.lockedVaults &&
                !v.isWithheld &&
                v.canPost &&
                (v.isAdmin || (v.chat?.slowModeSeconds ?: 0) == 0)
        }
    }
    val initialTarget = remember(defaultVaultId, writableVaults) {
        when {
            defaultVaultId != null && writableVaults.any { it.id == defaultVaultId } -> defaultVaultId
            else -> writableVaults.firstOrNull { it.chat?.defaultLayout == "photos" }?.id
                ?: writableVaults.firstOrNull()?.id
                ?: NEW_SPACE_ID
        }
    }

    var stage by remember { mutableStateOf(ImportStage.Pick) }
    var reading by remember { mutableStateOf(false) }
    var plan by remember { mutableStateOf<ImportPlan<ImportPayload>?>(null) }
    var tempDir by remember { mutableStateOf<File?>(null) }
    var targetId by remember(initialTarget) { mutableStateOf(initialTarget) }
    var targetMenuOpen by remember { mutableStateOf(false) }
    var doneCount by remember { mutableIntStateOf(0) }
    var totalCount by remember { mutableIntStateOf(0) }
    var currentFile by remember { mutableStateOf("") }
    var cancelled by remember { mutableStateOf(false) }
    var outcome by remember { mutableStateOf<ImportOutcome?>(null) }

    fun cleanupTemp() {
        tempDir?.let { dir -> runCatching { dir.deleteRecursively() } }
        tempDir = null
    }

    DisposableEffect(Unit) { onDispose { cleanupTemp() } }

    fun closeSafe() {
        if (stage == ImportStage.Importing) {
            cancelled = true
            return
        }
        cleanupTemp()
        onClose()
    }

    fun scanPicked(uris: List<Uri>, isTree: Boolean) {
        if (uris.isEmpty()) return
        reading = true
        model.scope.launch {
            try {
                cleanupTemp()
                val extractDir = File(context.cacheDir, "photo-import-${System.currentTimeMillis()}").apply { mkdirs() }
                tempDir = extractDir
                val built = withContext(Dispatchers.IO) {
                    if (isTree) collectFromTree(context, uris.first(), extractDir)
                    else collectFromUris(context, uris, extractDir)
                }
                if (built.items.isEmpty()) {
                    model.say("No photos or videos were found in what you picked.")
                    cleanupTemp()
                } else {
                    plan = built
                    stage = ImportStage.Review
                }
            } catch (e: Exception) {
                model.say(e.message ?: "Couldn't read those files.")
                cleanupTemp()
            } finally {
                reading = false
            }
        }
    }

    val pickFolder = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) scanPicked(listOf(uri), isTree = true)
    }
    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) scanPicked(uris, isTree = false)
    }

    fun startImport() {
        val currentPlan = plan ?: return
        if (currentPlan.items.isEmpty()) return
        if (model.viewOnly) {
            model.say("This device is in view-only mode.")
            return
        }
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        cancelled = false
        stage = ImportStage.Importing
        doneCount = 0
        totalCount = currentPlan.items.size
        currentFile = ""

        model.scope.launch {
            if (model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly) return@launch
            var vault = writableVaults.firstOrNull { it.id == targetId }
            if (vault == null) {
                try {
                    val created = expectedRepo.createVaultLocal(expectedAccount, VaultChanges(name = "Imported photos"))
                    expectedRepo.updateVaultLocal(created.id, VaultChanges(chat = VaultChatSettings(defaultLayout = "photos")))
                    if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                    model.refresh()
                    model.sync?.schedule(model.scope)
                    vault = created.copy(chat = VaultChatSettings(defaultLayout = "photos"))
                } catch (_: Exception) {
                    model.say("Couldn't create the new space.")
                    stage = ImportStage.Review
                    return@launch
                }
            }

            // Build resume/dedupe sets for this space.
            val here = HashSet<String>()
            val liveIds = HashSet<String>()
            for (c in model.index.live) {
                if (!c.isEntry || c.vaultId != vault.id) continue
                liveIds.add(c.id)
                for (f in Doc.files(c.content)) {
                    f.size?.let { here.add("${f.name}|$it") }
                }
                for (m in Doc.media(c.content)) {
                    val orig = PhotoMeta.mediaFactsIn(c, m.id)?.original
                    if (orig != null) here.add("${orig.name}|${orig.size}")
                }
            }

            val unnamedKey = "photo-import:${vault.id}"
            val mapSer = MapSerializer(String.serializer(), String.serializer())
            val unnamed = expectedRepo.metaString(unnamedKey)?.let {
                runCatching { json.decodeFromString(mapSer, it) }.getOrNull()
            }?.toMutableMap() ?: mutableMapOf()

            val author = model.account?.let { CardAuthor(it.id, it.name, it.picture) }
            val actionGroup = expectedRepo.action()
            var imported = 0
            var had = 0
            var failed = 0
            fun stillWritable(): Boolean =
                model.accountId == expectedAccount &&
                    model.repo === expectedRepo &&
                    !model.viewOnly &&
                    vault.id !in model.lockedVaults

            try {
                for ((idx, item) in currentPlan.items.withIndex()) {
                    if (cancelled || !stillWritable()) break
                    doneCount = idx
                    currentFile = item.entry.name
                    val nameKey = "${item.entry.name}|${item.entry.size}"
                    val hash = if (item.kind == "photo") PhotoImport.unnamedImportHash(vault.id, item.entry.name, item.entry.size) else ""
                    if (nameKey in here || (hash.isNotEmpty() && unnamed[hash] in liveIds)) {
                        had++
                        doneCount = idx + 1
                        continue
                    }

                    try {
                        val maxBytes = if (item.kind == "video") Attachments.MAX_IN_MEMORY_VIDEO_BYTES else Attachments.MAX_IN_MEMORY_IMAGE_BYTES
                        val bytes = withContext(Dispatchers.IO) { readPayload(context, item.payload, maxBytes) }
                            ?: error("Missing or oversized file")
                        if (cancelled || !stillWritable()) break
                        val mp = item.motionPayload
                        val me = item.motionEntry
                        val motionPair = if (mp != null && me != null) {
                            withContext(Dispatchers.IO) { readPayload(context, mp, Attachments.MAX_IN_MEMORY_VIDEO_BYTES) }?.let { it to me.mime }
                        } else null
                        if (cancelled || !stillWritable()) break

                        var node: JsonElement = if (item.kind == "photo") {
                            Attachments.addPhoto(
                                raw = bytes,
                                vaultId = vault.id,
                                model = model,
                                fileName = item.entry.name,
                                motionVideo = motionPair,
                            )
                        } else {
                            Attachments.addVideo(
                                data = bytes,
                                name = item.entry.name,
                                mime = item.entry.mime,
                                vaultId = vault.id,
                                model = model,
                            )
                        }
                        if (cancelled || !stillWritable()) break

                        // Merge Takeout sidecar taken date, favorite flag, and location.
                        val nodeObj = node.obj ?: jobj()
                        var attrs = nodeObj["attrs"].obj ?: jobj()
                        val taken = PhotoImport.takenFrom(attrs["taken"].str, item.meta?.taken)
                        if (taken != null) attrs = attrs.with("taken", j(taken))
                        if (item.meta?.favorite == true) attrs = attrs.with("favorite", j(true))
                        node = nodeObj.with("attrs", attrs)

                        val mediaId = attrs["id"].str
                        val lat = item.meta?.lat
                        val lng = item.meta?.lng
                        if (mediaId != null && lat != null && lng != null) {
                            val existing = model.photoPlaces[mediaId]
                            if (existing == null) {
                                model.putPhotoPlace(mediaId, vault.id, PhotoPlace(lat, lng))
                            }
                        }

                        val blocks = mutableListOf(node)
                        item.meta?.description?.let { desc ->
                            blocks.add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(desc))))))
                        }
                        val doc = Doc.of(blocks)
                        val whenMs = taken?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
                            ?: taken?.let { runCatching { java.time.OffsetDateTime.parse(it).toInstant().toEpochMilli() }.getOrNull() }
                        val extra = buildMap<String, JsonElement> {
                            put("media", j(item.kind))
                            author?.let { put("author", it.json) }
                        }
                        if (cancelled || !stillWritable()) break
                        val card = expectedRepo.createNote(
                            title = "",
                            content = doc,
                            tags = emptyList(),
                            vaultId = vault.id,
                            createdAt = whenMs,
                            extra = JsonObject(extra),
                            group = actionGroup,
                        )
                        here.add(nameKey)
                        liveIds.add(card.id)
                        if (item.kind == "photo" && attrs["original"] == null) {
                            unnamed[hash] = card.id
                            expectedRepo.setMetaString(unnamedKey, json.encodeToString(mapSer, unnamed))
                        }
                        imported++
                    } catch (e: Exception) {
                        failed++
                        if (e.message?.contains("ENOSPC", ignoreCase = true) == true || e.message?.contains("No space", ignoreCase = true) == true) {
                            model.say("This device is out of space. Import again once there’s room: it continues from here.")
                            cancelled = true
                        }
                    }
                    doneCount = idx + 1
                    if (imported > 0 && imported % 10 == 0 && !cancelled && stillWritable()) {
                        model.refresh()
                        Attachments.upload(model)
                    }
                }

                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                model.refresh()
                if (imported > 0) {
                    Attachments.upload(model)
                    model.sync?.schedule(model.scope)
                    val msg = "Imported $imported ${if (imported == 1) "item" else "items"} into ${vault.name}"
                    model.say(msg, undoable = imported <= UNDO_LOG_LIMIT)
                }
                outcome = ImportOutcome(imported, failed, had, cancelled, vault)
                stage = ImportStage.Done
            } finally {
                cleanupTemp()
            }
        }
    }

    Dialog(
        onDismissRequest = ::closeSafe,
        properties = DialogProperties(dismissOnClickOutside = stage != ImportStage.Importing, dismissOnBackPress = stage != ImportStage.Importing),
    ) {
        Column(
            Modifier
                .widthIn(max = 460.dp)
                .fillMaxWidth()
                .clip(RoundedCornerShape(18.dp))
                .background(Theme.bg)
                .border(1.dp, Theme.line, RoundedCornerShape(18.dp))
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Import photo library", Modifier.weight(1f), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text)
                IconButton(onClick = ::closeSafe, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.Close, "Close", tint = Theme.muted)
                }
            }

            when (stage) {
                ImportStage.Pick -> {
                    Text(
                        "Bring in a Google Takeout ZIP or folder (keeping dates taken, places, captions and favorites from its .json files), an iCloud Photos export (pairing Live Photos automatically), or any local folder.",
                        color = Theme.muted,
                        fontSize = 14.sp,
                        lineHeight = 20.sp,
                    )
                    if (reading) {
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent)
                            Text("Reading files and pairing metadata…", color = Theme.text, fontSize = 14.sp)
                        }
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = { pickFolder.launch(null) }, modifier = Modifier.fillMaxWidth()) {
                                Icon(Icons.Outlined.Folder, null, Modifier.size(18.dp))
                                Spacer(Modifier.size(8.dp))
                                Text("Choose folder")
                            }
                            OutlinedButton(
                                onClick = { pickFiles.launch(arrayOf("application/zip", "application/x-zip-compressed", "image/*", "video/*", "application/json", "*/*")) },
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Outlined.AttachFile, null, Modifier.size(18.dp))
                                Spacer(Modifier.size(8.dp))
                                Text("Choose ZIP or files")
                            }
                        }
                    }
                }

                ImportStage.Review -> {
                    val reviewPlan = plan
                    if (reviewPlan != null) {
                        val parts = buildList {
                            if (reviewPlan.photos > 0) add("${reviewPlan.photos} ${if (reviewPlan.photos == 1) "photo" else "photos"}")
                            if (reviewPlan.videos > 0) add("${reviewPlan.videos} ${if (reviewPlan.videos == 1) "video" else "videos"}")
                            if (reviewPlan.livePhotos > 0) add("${reviewPlan.livePhotos} Live ${if (reviewPlan.livePhotos == 1) "Photo" else "Photos"} paired")
                            if (reviewPlan.withSidecar > 0) add("${reviewPlan.withSidecar} with Takeout metadata")
                        }
                        Text(parts.joinToString(" · "), color = Theme.text, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        if (reviewPlan.skipped > 0) {
                            Text("${reviewPlan.skipped} non-media ${if (reviewPlan.skipped == 1) "file" else "files"} skipped.", color = Theme.muted, fontSize = 13.sp)
                        }

                        val selectedLabel = writableVaults.firstOrNull { it.id == targetId }?.name ?: "New space (Imported photos)"
                        Box {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Theme.surface)
                                    .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                    .clickable { targetMenuOpen = true }
                                    .padding(horizontal = 12.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text("Import into", color = Theme.muted, fontSize = 14.sp)
                                Spacer(Modifier.weight(1f))
                                Text(selectedLabel, color = Theme.accent, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                            }
                            DropdownMenu(targetMenuOpen, { targetMenuOpen = false }, containerColor = Theme.raised) {
                                for (v in writableVaults) {
                                    MenuCheck(v.name, targetId == v.id) { targetId = v.id; targetMenuOpen = false }
                                }
                                MenuCheck("New space (Imported photos)", targetId == NEW_SPACE_ID) { targetId = NEW_SPACE_ID; targetMenuOpen = false }
                            }
                        }

                        Text(
                            "Each item is saved on the day it was taken. If you stop partway, running it again continues from where it stopped.",
                            color = Theme.muted,
                            fontSize = 13.sp,
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                            TextButton(onClick = { plan = null; cleanupTemp(); stage = ImportStage.Pick }) { Text("Back") }
                            Button(onClick = ::startImport) { Text("Import ${reviewPlan.items.size}") }
                        }
                    }
                }

                ImportStage.Importing -> {
                    val fraction = if (totalCount > 0) doneCount.toFloat() / totalCount.toFloat() else 0f
                    LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth(), color = Theme.accent)
                    Text("$doneCount of $totalCount", color = Theme.text, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    if (currentFile.isNotEmpty()) {
                        Text(currentFile, color = Theme.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { cancelled = true }) { Text("Stop", color = Theme.alert) }
                    }
                }

                ImportStage.Done -> {
                    val res = outcome
                    if (res != null) {
                        val summary = buildString {
                            append("Imported ${res.imported} ${if (res.imported == 1) "item" else "items"} into ${res.vault.name}.")
                            if (res.had > 0) append(" ${res.had} already there, skipped.")
                            if (res.failed > 0) append(" ${res.failed} couldn't be read.")
                            if (res.cancelled) append(" Stopped early — run again to import the rest.")
                        }
                        Text(summary, color = Theme.text, fontSize = 14.sp, lineHeight = 20.sp)
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                            TextButton(onClick = ::closeSafe) { Text("Done") }
                            Button(onClick = {
                                closeSafe()
                                model.page = Page.Photos(dev.notesapp.core.StreamFilter(vaultId = res.vault.id))
                            }) { Text("Open ${res.vault.name}") }
                        }
                    }
                }
            }
        }
    }
}

private fun queryMeta(context: Context, uri: Uri): Pair<String, Long> {
    val (name, size) = context.contentResolver.queryOpenableMeta(uri)
    val fallback = uri.lastPathSegment?.substringAfterLast('/') ?: "file"
    return (name?.takeIf { it.isNotBlank() } ?: fallback) to (size ?: 0L)
}

private class ZipUnpackBudget(var entries: Int = 0, var bytes: Long = 0L)

private fun unpackZip(
    context: Context,
    zipUri: Uri,
    extractDir: File,
    media: MutableList<Pair<ImportSourceEntry, ImportPayload>>,
    jsonFiles: MutableMap<String, String>,
    budget: ZipUnpackBudget,
): Int {
    var skipped = 0
    context.contentResolver.openInputStream(zipUri)?.use { raw ->
        ZipInputStream(raw.buffered()).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (entry.isDirectory) {
                    zis.closeEntry()
                    continue
                }
                val count = ++budget.entries
                check(count <= PhotoImport.MAX_ZIP_ENTRIES) { "ZIP archive has too many files (max ${PhotoImport.MAX_ZIP_ENTRIES})." }
                val norm = PhotoImport.normPath(entry.name)
                if (PhotoImport.isJunkPath(norm) || norm.split('/').any { it == ".." || it == "." }) {
                    zis.closeEntry()
                    continue
                }
                val base = PhotoImport.baseName(norm)
                val ext = PhotoImport.extOf(base)
                if (ext == "json") {
                    zis.readBounded(MAX_JSON_BYTES)?.let { jsonFiles[norm] = it.toString(Charsets.UTF_8) }
                } else {
                    val mime = PhotoImport.mimeForName(base)
                    if (PhotoImport.isPictureName(base, mime) || PhotoImport.isVideoName(base, mime)) {
                        val safeBase = base.replace(Regex("[^A-Za-z0-9._-]"), "_").take(80).ifEmpty { "media" }
                        val outFile = File(extractDir, "z_${count}_$safeBase")
                        var total = 0L
                        outFile.outputStream().buffered().use { out ->
                            val chunk = ByteArray(16384)
                            var n: Int
                            while (zis.read(chunk).also { n = it } > 0) {
                                total += n
                                budget.bytes += n
                                check(total <= MAX_ZIP_ENTRY_BYTES) { "A file in this ZIP is too large to unpack." }
                                check(budget.bytes <= MAX_ZIP_TOTAL_BYTES) { "This ZIP is too large to unpack on this device." }
                                out.write(chunk, 0, n)
                            }
                        }
                        if (total > 0L) {
                            media.add(ImportSourceEntry(norm, base, total, mime) to ImportPayload.TempFile(outFile))
                        } else {
                            outFile.delete()
                        }
                    } else {
                        skipped++
                    }
                }
                zis.closeEntry()
            }
        }
    }
    return skipped
}

private fun collectFromUris(context: Context, uris: List<Uri>, extractDir: File): ImportPlan<ImportPayload> {
    val media = mutableListOf<Pair<ImportSourceEntry, ImportPayload>>()
    val jsonFiles = mutableMapOf<String, String>()
    var skipped = 0
    val budget = ZipUnpackBudget()
    for (uri in uris) {
        val (name, size) = queryMeta(context, uri)
        val mime = context.contentResolver.getType(uri) ?: PhotoImport.mimeForName(name)
        if (PhotoImport.isJunkPath(name)) continue
        when {
            PhotoImport.isZipName(name, mime) -> skipped += unpackZip(context, uri, extractDir, media, jsonFiles, budget)
            PhotoImport.extOf(name) == "json" -> {
                if (size <= MAX_JSON_BYTES) {
                    context.contentResolver.openInputStream(uri)?.use { stream ->
                        stream.readBounded(MAX_JSON_BYTES)?.let { jsonFiles[PhotoImport.normPath(name)] = it.toString(Charsets.UTF_8) }
                    }
                }
            }
            PhotoImport.isPictureName(name, mime) || PhotoImport.isVideoName(name, mime) -> {
                media.add(ImportSourceEntry(PhotoImport.normPath(name), name, size, PhotoImport.mimeForName(name, mime)) to ImportPayload.ContentUri(uri))
            }
            else -> skipped++
        }
    }
    return PhotoImport.buildPlan(media, jsonFiles, skipped)
}

private fun collectFromTree(context: Context, treeUri: Uri, extractDir: File): ImportPlan<ImportPayload> {
    val media = mutableListOf<Pair<ImportSourceEntry, ImportPayload>>()
    val jsonFiles = mutableMapOf<String, String>()
    var skipped = 0
    val budget = ZipUnpackBudget()

    fun walk(docId: String, prefix: String) {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        context.contentResolver.query(childrenUri, projection, null, null, null)?.use { c ->
            val idCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_SIZE)
            while (c.moveToNext()) {
                val childId = c.getString(idCol) ?: continue
                val name = c.getString(nameCol) ?: continue
                val mime = c.getString(mimeCol) ?: ""
                val size = if (!c.isNull(sizeCol)) c.getLong(sizeCol) else 0L
                val relPath = if (prefix.isEmpty()) name else "$prefix/$name"
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    if (name != "__MACOSX" && name != ".Trash") walk(childId, relPath)
                    continue
                }
                if (PhotoImport.isJunkPath(relPath)) continue
                val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
                when {
                    PhotoImport.isZipName(name, mime) -> skipped += unpackZip(context, docUri, extractDir, media, jsonFiles, budget)
                    PhotoImport.extOf(name) == "json" -> {
                        if (size <= MAX_JSON_BYTES) {
                            context.contentResolver.openInputStream(docUri)?.use { stream ->
                                stream.readBounded(MAX_JSON_BYTES)?.let { jsonFiles[relPath] = it.toString(Charsets.UTF_8) }
                            }
                        }
                    }
                    PhotoImport.isPictureName(name, mime) || PhotoImport.isVideoName(name, mime) -> {
                        media.add(ImportSourceEntry(relPath, name, size, PhotoImport.mimeForName(name, mime)) to ImportPayload.ContentUri(docUri))
                    }
                    else -> skipped++
                }
            }
        }
    }

    val rootId = DocumentsContract.getTreeDocumentId(treeUri)
    walk(rootId, "")
    return PhotoImport.buildPlan(media, jsonFiles, skipped)
}

private fun readPayload(context: Context, payload: ImportPayload, maxBytes: Int): ByteArray? = when (payload) {
    is ImportPayload.ContentUri -> context.contentResolver.openInputStream(payload.uri)?.use { it.readBounded(maxBytes) }
    is ImportPayload.TempFile -> if (payload.file.exists()) payload.file.inputStream().use { it.readBounded(maxBytes) } else null
}
