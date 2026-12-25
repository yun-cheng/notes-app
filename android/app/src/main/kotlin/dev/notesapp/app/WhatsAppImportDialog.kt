package dev.notesapp.app

import dev.notesapp.core.isWritableTarget
import android.content.Context
import android.net.Uri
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.WhatsAppImport
import dev.notesapp.core.WhatsAppSpaceLink
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.obj
import dev.notesapp.core.with
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.util.zip.ZipInputStream

private const val WA_MAX_ZIP_ENTRIES = 20_000
private const val WA_MAX_ENTRY_BYTES = 100L * 1024L * 1024L
private const val WA_MAX_TOTAL_BYTES = 1024L * 1024L * 1024L

private data class OpenedWhatsApp(
    val parsed: WhatsAppImport.ParsedChat,
    val mediaFiles: Map<String, File>,
)

private fun extractWhatsAppZip(context: Context, uri: Uri, filename: String, dir: File): OpenedWhatsApp {
    val filesByName = LinkedHashMap<String, File>()
    var chatText: String? = null
    var chatTxtName: String? = null
    var totalBytes = 0L
    var count = 0
    val stream = context.contentResolver.openInputStream(uri) ?: throw IllegalArgumentException("Couldn’t open that file.")
    stream.use { input ->
        ZipInputStream(input).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (entry.isDirectory) continue
                if (++count > WA_MAX_ZIP_ENTRIES) break
                val norm = entry.name.replace('\\', '/').trimStart('/')
                if (norm.contains("__MACOSX/") || norm.substringAfterLast('/').startsWith("._")) continue
                val base = norm.substringAfterLast('/')
                if (base.isEmpty()) continue
                val outFile = File(dir, "${count}_${base.replace(Regex("[^a-zA-Z0-9._-]"), "_")}")
                var entryBytes = 0L
                outFile.outputStream().use { fos ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val n = zis.read(buf)
                        if (n <= 0) break
                        entryBytes += n
                        totalBytes += n
                        if (entryBytes > WA_MAX_ENTRY_BYTES || totalBytes > WA_MAX_TOTAL_BYTES) {
                            throw IllegalArgumentException("That archive is too large to import on this device.")
                        }
                        fos.write(buf, 0, n)
                    }
                }
                if (base.endsWith(".txt", ignoreCase = true) && (chatText == null || base.equals("_chat.txt", ignoreCase = true) || base.startsWith("WhatsApp Chat", ignoreCase = true))) {
                    chatText = outFile.inputStream().use { it.readBounded(25 * 1024 * 1024) }?.decodeToString()
                        ?: throw IllegalArgumentException("That WhatsApp chat log is too large to import on this device.")
                    chatTxtName = base
                } else {
                    filesByName[base.lowercase()] = outFile
                    filesByName[norm.lowercase()] = outFile
                }
            }
        }
    }
    val text = chatText ?: throw IllegalArgumentException("No WhatsApp chat .txt file found inside that zip.")
    val fallback = if (!chatTxtName.isNullOrBlank() && !chatTxtName.equals("_chat.txt", ignoreCase = true)) chatTxtName else filename
    val parsed = WhatsAppImport.parse(text, fallback)
    if (parsed.messages.isEmpty()) throw IllegalArgumentException("No WhatsApp messages could be read from that export.")
    return OpenedWhatsApp(parsed, filesByName)
}

@Composable
fun WhatsAppImportDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current

    var reading by remember { mutableStateOf(false) }
    var opened by remember { mutableStateOf<OpenedWhatsApp?>(null) }
    var tempDir by remember { mutableStateOf<File?>(null) }
    var spaceName by remember { mutableStateOf("") }
    var existingVaultId by remember { mutableStateOf<String?>(null) }
    var meSender by remember { mutableStateOf<String?>(null) }
    var importing by remember { mutableStateOf(false) }
    var cancelled by remember { mutableStateOf(false) }
    var doneCount by remember { mutableIntStateOf(0) }
    var totalCount by remember { mutableIntStateOf(0) }
    var error by remember { mutableStateOf<String?>(null) }
    var resultSummary by remember { mutableStateOf<Pair<String, String>?>(null) } // vaultId to summary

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

    val writableVaults = remember(model.vaults, model.lockedVaults) {
        model.vaults.filter { it.isWritableTarget(model.lockedVaults) }
    }

    val pickFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        uri ?: return@rememberLauncherForActivityResult
        reading = true
        error = null
        resultSummary = null
        model.scope.launch {
            try {
                cleanup()
                val name = withContext(Dispatchers.IO) { context.contentResolver.queryOpenableMeta(uri).first } ?: "WhatsApp Chat.txt"
                val dir = File(context.cacheDir, "wa-import-${System.currentTimeMillis()}").apply { mkdirs() }
                tempDir = dir
                val got = withContext(Dispatchers.IO) {
                    if (name.endsWith(".zip", ignoreCase = true)) {
                        extractWhatsAppZip(context, uri, name, dir)
                    } else {
                        val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBounded(50 * 1024 * 1024) }
                            ?: throw IllegalArgumentException("Couldn’t open that file.")
                        val parsed = WhatsAppImport.parse(bytes.decodeToString(), name)
                        if (parsed.messages.isEmpty()) throw IllegalArgumentException("No WhatsApp messages could be read from that file.")
                        OpenedWhatsApp(parsed, emptyMap())
                    }
                }
                opened = got
                spaceName = got.parsed.name
                val match = writableVaults.firstOrNull { it.chat?.whatsapp?.chat == got.parsed.chatKey }
                existingVaultId = match?.id
                val accountName = model.account?.name.orEmpty()
                meSender = got.parsed.senders.firstOrNull { it.name.equals(accountName, ignoreCase = true) }?.name
                    ?: got.parsed.senders.firstOrNull()?.name
            } catch (e: Exception) {
                cleanup()
                error = e.message ?: "Couldn’t read that WhatsApp export."
            } finally {
                reading = false
            }
        }
    }

    fun startImport() {
        val current = opened ?: return
        if (model.viewOnly) {
            error = "This device is in view-only mode."
            return
        }
        val parsed = current.parsed
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        importing = true
        cancelled = false
        error = null
        doneCount = 0
        totalCount = parsed.messages.size
        model.scope.launch {
            try {
                if (model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly) return@launch
                val targetVault = existingVaultId?.let { id -> writableVaults.firstOrNull { it.id == id } }
                    ?: run {
                        val created = expectedRepo.createVaultLocal(expectedAccount, VaultChanges(name = spaceName.trim().ifEmpty { parsed.name }))
                        expectedRepo.updateVaultLocal(
                            created.id,
                            VaultChanges(
                                chat = VaultChatSettings(
                                    whatsapp = WhatsAppSpaceLink(chat = parsed.chatKey, me = meSender, personal = parsed.personal),
                                ),
                            ),
                        )
                    }
                val meAuthor = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(expectedAccount, "You")
                val group = if (parsed.messages.size <= 500) expectedRepo.action() else null
                val occurrences = HashMap<String, Int>()
                var added = 0
                var skipped = 0
                var mediaAttached = 0

                for (msg in parsed.messages) {
                    if (cancelled || model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly || targetVault.id in model.lockedVaults) break
                    val occKey = "${msg.at}\u0000${msg.sender.orEmpty()}\u0000${msg.text}\u0000${msg.attachment?.filename.orEmpty()}"
                    val occ = occurrences[occKey] ?: 0
                    occurrences[occKey] = occ + 1
                    val cardId = WhatsAppImport.cardId(targetVault.id, parsed.chatKey, msg, occ)
                    if (expectedRepo.card(cardId) != null) {
                        skipped++
                        doneCount++
                        continue
                    }

                    var mediaNode: JsonObject? = null
                    var mediaType: String? = null
                    val att = msg.attachment
                    if (att != null) {
                        val file = current.mediaFiles[att.filename.lowercase()]
                        if (file != null && file.exists()) {
                            val maxBytes = if (att.kind == WhatsAppImport.MediaKind.video) {
                                Attachments.MAX_IN_MEMORY_VIDEO_BYTES
                            } else {
                                Attachments.MAX_IN_MEMORY_IMAGE_BYTES
                            }
                            val raw = withContext(Dispatchers.IO) {
                                runCatching { file.inputStream().use { it.readBounded(maxBytes) } }.getOrNull()
                            }
                            if (model.accountId != expectedAccount || model.repo !== expectedRepo || targetVault.id in model.lockedVaults) break
                            if (raw != null && raw.isNotEmpty()) {
                                val mime = WhatsAppImport.mimeOf(att.filename).ifEmpty { "application/octet-stream" }
                                when (att.kind) {
                                    WhatsAppImport.MediaKind.photo, WhatsAppImport.MediaKind.sticker -> {
                                        val node = runCatching {
                                            Attachments.addPhoto(
                                                raw = raw,
                                                vaultId = targetVault.id,
                                                model = model,
                                                fileName = att.filename,
                                                keepOriginal = att.kind != WhatsAppImport.MediaKind.sticker,
                                            ).obj
                                        }.getOrNull()
                                        if (node != null) {
                                            mediaNode = if (att.kind == WhatsAppImport.MediaKind.sticker) {
                                                val attrs = (node["attrs"].obj ?: jobj()).with("look", j("sticker"))
                                                node.with("attrs", attrs)
                                            } else node
                                            mediaType = "photo"
                                            mediaAttached++
                                        }
                                    }
                                    WhatsAppImport.MediaKind.video -> {
                                        val node = runCatching {
                                            Attachments.addVideo(raw, att.filename, mime, targetVault.id, model).obj
                                        }.getOrNull()
                                        if (node != null) {
                                            mediaNode = node
                                            mediaType = "video"
                                            mediaAttached++
                                        }
                                    }
                                    WhatsAppImport.MediaKind.audio -> {
                                        val ext = att.filename.substringAfterLast('.', "ogg").lowercase()
                                        val dur = runCatching { Attachments.probeDuration(raw, ext) }.getOrNull()
                                        val node = runCatching {
                                            Attachments.addFile(raw, att.filename, mime, targetVault.id, model, duration = dur).obj
                                        }.getOrNull()
                                        if (node != null) {
                                            mediaNode = node
                                            mediaType = "audio"
                                            mediaAttached++
                                        }
                                    }
                                    WhatsAppImport.MediaKind.file -> {
                                        val node = runCatching {
                                            Attachments.addFile(raw, att.filename, mime, targetVault.id, model).obj
                                        }.getOrNull()
                                        if (node != null) {
                                            mediaNode = node
                                            mediaType = "file"
                                            mediaAttached++
                                        }
                                    }
                                }
                            }
                        }
                    }

                    val textBlocks = WhatsAppImport.doc(msg.text).obj?.get("content")?.let { el ->
                        (el as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it as? JsonObject }
                    }.orEmpty()
                    val blocks = buildList<JsonObject> {
                        mediaNode?.let { add(it) }
                        if (msg.text.isNotBlank()) addAll(textBlocks)
                        if (att != null && mediaNode == null) {
                            add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("📎 ${att.filename} (not in export)"))))))
                        }
                    }
                    val doc = jobj("type" to j("doc"), "content" to jarr(blocks.ifEmpty { listOf(jobj("type" to j("paragraph"))) }))
                    val extra = mutableMapOf<String, JsonElement>()
                    val senderName = msg.sender
                    if (msg.service) {
                        extra["service"] = j(true)
                    } else if (!senderName.isNullOrBlank()) {
                        extra["author"] = WhatsAppImport.author(senderName, meSender, meAuthor).json
                    }
                    if (msg.edited) extra["editedAt"] = j(msg.at)
                    msg.location?.let { extra["location"] = it.json }
                    mediaType?.let { extra["media"] = j(it) }

                    if (model.accountId != expectedAccount || model.repo !== expectedRepo || targetVault.id in model.lockedVaults) break
                    expectedRepo.createNote(
                        id = cardId,
                        title = "",
                        content = doc,
                        tags = emptyList(),
                        vaultId = targetVault.id,
                        createdAt = msg.at,
                        extra = JsonObject(extra),
                        group = group,
                        auto = group == null,
                    )
                    added++
                    doneCount++
                    if (mediaAttached > 0 && mediaAttached % 10 == 0) Attachments.upload(model)
                }

                if (model.accountId != expectedAccount || model.repo !== expectedRepo) return@launch
                model.refresh()
                model.scope.launch { Attachments.upload(model) }
                model.sync?.schedule(model.scope, 0)
                val summary = buildString {
                    append("Imported $added ${if (added == 1) "message" else "messages"}")
                    if (mediaAttached > 0) append(" ($mediaAttached with media)")
                    if (skipped > 0) append(" · $skipped already here")
                    if (cancelled) append(" · stopped early")
                }
                resultSummary = targetVault.id to summary
                model.say(summary, undoable = group != null && added > 0)
            } catch (e: Exception) {
                error = e.message ?: "Couldn’t finish importing that WhatsApp chat."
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
                Text("Import WhatsApp chat", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Theme.text, modifier = Modifier.weight(1f))
                IconButton(onClick = ::closeSafe) { Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Theme.muted) }
            }

            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "In WhatsApp, open any chat → Export chat (with or without media) and pick the .zip or .txt file here. Re-importing skips messages already brought in.",
                    fontSize = 13.5.sp,
                    color = Theme.muted,
                )

                error?.let { Text(it, fontSize = 13.sp, color = Theme.alert) }

                when {
                    reading -> {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            CircularProgressIndicator(Modifier.padding(4.dp))
                            Text("Reading WhatsApp export…", fontSize = 14.sp, color = Theme.text)
                        }
                    }
                    importing -> {
                        Text("Importing $doneCount of $totalCount messages…", fontSize = 14.sp, color = Theme.text)
                        LinearProgressIndicator(
                            progress = { if (totalCount > 0) doneCount.toFloat() / totalCount else 0f },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    resultSummary != null -> {
                        val (vid, msg) = resultSummary!!
                        Text(msg, fontSize = 14.sp, color = Theme.text, fontWeight = FontWeight.Medium)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = {
                                cleanup()
                                onClose()
                                model.page = Page.Journal(StreamFilter(vaultId = vid))
                            }) { Text("Open chat space") }
                            OutlinedButton(onClick = { opened = null; resultSummary = null }) { Text("Import another") }
                        }
                    }
                    opened == null -> {
                        Button(onClick = { pickFile.launch(arrayOf("application/zip", "text/plain", "*/*")) }) {
                            Text("Choose WhatsApp .zip or .txt")
                        }
                    }
                    else -> {
                        val p = opened!!.parsed
                        Text(
                            "${p.messages.size} messages · ${p.mediaCount} attachments · ${if (p.personal) "1-on-1 chat" else "${p.senders.size} people"}",
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = Theme.text,
                        )

                        if (p.senders.isNotEmpty()) {
                            var senderMenu by remember { mutableStateOf(false) }
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text("Which sender is you?", fontSize = 13.sp, color = Theme.muted)
                                Box {
                                    OutlinedButton(onClick = { senderMenu = true }) {
                                        Text(meSender ?: "None of these")
                                    }
                                    DropdownMenu(expanded = senderMenu, onDismissRequest = { senderMenu = false }) {
                                        for (s in p.senders) {
                                            MenuCheck("${s.name} (${s.count})", meSender == s.name) {
                                                meSender = s.name
                                                senderMenu = false
                                            }
                                        }
                                        MenuCheck("None of these", meSender == null) {
                                            meSender = null
                                            senderMenu = false
                                        }
                                    }
                                }
                            }
                        }

                        var destMenu by remember { mutableStateOf(false) }
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("Destination space", fontSize = 13.sp, color = Theme.muted)
                            Box {
                                OutlinedButton(onClick = { destMenu = true }) {
                                    val label = existingVaultId?.let { id -> writableVaults.firstOrNull { it.id == id }?.name } ?: "New chat space"
                                    Text(label)
                                }
                                DropdownMenu(expanded = destMenu, onDismissRequest = { destMenu = false }) {
                                    MenuCheck("New chat space", existingVaultId == null) {
                                        existingVaultId = null
                                        destMenu = false
                                    }
                                    for (v in writableVaults) {
                                        MenuCheck(v.name, existingVaultId == v.id) {
                                            existingVaultId = v.id
                                            destMenu = false
                                        }
                                    }
                                }
                            }
                        }

                        if (existingVaultId == null) {
                            OutlinedTextField(
                                value = spaceName,
                                onValueChange = { spaceName = it },
                                label = { Text("New space name") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                if (importing) {
                    OutlinedButton(onClick = { cancelled = true }) { Text("Stop") }
                } else if (opened != null && resultSummary == null) {
                    TextButton(onClick = { opened = null; error = null }) { Text("Pick another") }
                    Spacer(Modifier.widthIn(8.dp))
                    Button(onClick = ::startImport) { Text("Import") }
                } else {
                    TextButton(onClick = ::closeSafe) { Text("Close") }
                }
            }
        }
    }
}
