package dev.notesapp.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.airbnb.lottie.LottieCompositionFactory
import com.airbnb.lottie.LottieDrawable
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.CardReply
import dev.notesapp.core.ChatFolder
import dev.notesapp.core.Repository
import dev.notesapp.core.StickerFile
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TelegramChat
import dev.notesapp.core.TelegramChatKind
import dev.notesapp.core.TelegramExport
import dev.notesapp.core.TelegramImport
import dev.notesapp.core.TelegramLocalLink
import dev.notesapp.core.TelegramMedia
import dev.notesapp.core.TelegramMessage
import dev.notesapp.core.TelegramSource
import dev.notesapp.core.TelegramSpaceLink
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChanges
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.Voice
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.jstrings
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
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.DateFormat
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Date
import java.util.zip.ZipInputStream

private const val TELEGRAM_ME_KEY = "telegram:me"
private const val TELEGRAM_NOT_ME = ""
private const val TELEGRAM_UNDO_LIMIT = 500
private const val MAX_ZIP_ENTRIES = 100_000
private const val MAX_ZIP_ENTRY_BYTES = 256L * 1024L * 1024L
private const val MAX_ZIP_BYTES = 2L * 1024L * 1024L * 1024L

/** Per-device Telegram link state stored in account meta, matching web's `spaceLink.ts`. */
object TelegramLocalLinks {
    private val mapSer = MapSerializer(String.serializer(), TelegramLocalLink.serializer())

    /** Monotonic revision counter bumped whenever links change so space settings recompose immediately. */
    var revision by mutableIntStateOf(0)
        private set

    fun notifyChanged() {
        revision++
    }

    suspend fun all(repo: Repository): Map<String, TelegramLocalLink> {
        val raw = repo.metaString(TelegramImport.LINKED_META_KEY) ?: return emptyMap()
        return runCatching { json.decodeFromString(mapSer, raw) }.getOrDefault(emptyMap())
    }

    suspend fun get(repo: Repository, chatId: String): TelegramLocalLink? = all(repo)[chatId]

    suspend fun put(repo: Repository, link: TelegramLocalLink) {
        val next = all(repo).toMutableMap()
        next[link.chatId] = link
        repo.setMetaString(TelegramImport.LINKED_META_KEY, json.encodeToString(mapSer, next))
        notifyChanged()
    }

    suspend fun unlinkHere(repo: Repository, chatId: String) {
        val cur = all(repo)
        if (chatId !in cur) return
        val next = cur - chatId
        repo.setMetaString(TelegramImport.LINKED_META_KEY, json.encodeToString(mapSer, next))
        notifyChanged()
    }

    /** Unlinks locally and mirrors the unlink to the account's synced Telegram link registry. */
    suspend fun unlink(model: AppModel, chatId: String) {
        unlinkHere(model.repo, chatId)
        runCatching { model.api.deleteTelegramSyncedLink(chatId) }
    }

    suspend fun replaceAll(repo: Repository, links: Map<String, TelegramLocalLink>) {
        repo.setMetaString(TelegramImport.LINKED_META_KEY, if (links.isEmpty()) null else json.encodeToString(mapSer, links))
        notifyChanged()
    }

    suspend fun clearAll(repo: Repository) {
        repo.setMetaString(TelegramImport.LINKED_META_KEY, null)
        notifyChanged()
    }
}

/**
 * Runtime bridge between space settings (`TelegramSpaceSection`) and the live Telegram connection (`TelegramLiveService`).
 * Default implementation reports disconnected until the live service registers itself.
 */
object TelegramLiveBridge {
    var isConnected by mutableStateOf(false)
    var problem by mutableStateOf<String?>(null)
    var onChangeMode: (suspend (AppModel, String, String) -> Result<Unit>)? = null
    var onLinkAgain: (suspend (AppModel, String, String) -> Result<Int>)? = null
    var connectDialogRenderer: (@Composable (onClose: () -> Unit) -> Unit)? = null

    suspend fun changeMode(model: AppModel, chatId: String, mode: String): Result<Unit> =
        onChangeMode?.invoke(model, chatId, mode)
            ?: Result.failure(IllegalStateException("Telegram isn’t connected on this device."))

    suspend fun linkAgain(model: AppModel, chatId: String, mode: String): Result<Int> =
        onLinkAgain?.invoke(model, chatId, mode)
            ?: Result.failure(IllegalStateException("Telegram isn’t connected on this device."))

    @Composable
    fun ConnectDialog(onClose: () -> Unit) {
        val renderer = connectDialogRenderer
        if (renderer != null) {
            renderer(onClose)
        } else {
            androidx.compose.material3.AlertDialog(
                onDismissRequest = onClose,
                containerColor = Theme.raised,
                title = { Text("Connect Telegram", color = Theme.text) },
                text = { Text("Telegram live connection isn’t available in this build yet.", color = Theme.muted) },
                confirmButton = { TextButton(onClick = onClose) { Text("OK") } },
            )
        }
    }
}

/**
 * Shared persistence for Telegram messages, used by both Desktop JSON export import (`TelegramImportDialog`) and live
 * Telegram sync (`TelegramLiveService`). Produces identical deterministic card IDs and TipTap payloads to the web app.
 */
object TelegramStorage {
    enum class SaveOutcome { Had, Saved, SavedFile, SavedLater }

    data class Saving(
        val model: AppModel,
        val vaultId: String,
        val chatId: String,
        val files: Map<String, suspend () -> ByteArray?>,
        val known: Map<Long, TelegramMessage>,
        var actionGroup: String = "",
        val auto: Boolean = false,
        val missingNote: String = "not in the export",
        val later: Boolean = false,
        val sentCard: ((Long) -> String?)? = null,
        val claimLocal: (suspend (TelegramMessage) -> String?)? = null,
    )

    private fun norm(path: String): String = path.replace('\\', '/').trimStart('/')

    private suspend fun openFile(files: Map<String, suspend () -> ByteArray?>, path: String): ByteArray? {
        if (path.isEmpty()) return null
        val n = norm(path)
        return (files[n] ?: files[path])?.invoke()
    }

    /** Renders frame 0 of a Lottie JSON string onto a 256×256 PNG byte array for animated `.tgs` stickers without a thumbnail. */
    internal suspend fun renderLottieStill(lottieJson: String): ByteArray? = withContext(Dispatchers.Default) {
        runCatching {
            val result = LottieCompositionFactory.fromJsonStringSync(lottieJson, null)
            val comp = result.value ?: return@runCatching null
            val size = 256
            val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            val drawable = LottieDrawable().apply {
                composition = comp
                progress = 0f
                setBounds(0, 0, size, size)
            }
            val bounds = comp.bounds
            val sx = if (bounds.width() > 0) size.toFloat() / bounds.width() else 1f
            val sy = if (bounds.height() > 0) size.toFloat() / bounds.height() else 1f
            val scale = minOf(sx, sy)
            canvas.save()
            canvas.translate((size - bounds.width() * scale) / 2f, (size - bounds.height() * scale) / 2f)
            canvas.scale(scale, scale)
            drawable.draw(canvas)
            canvas.restore()
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 95, out)
            bmp.recycle()
            out.toByteArray()
        }.getOrNull()
    }

    private suspend fun saveAnimatedSticker(s: Saving, media: TelegramMedia, attId: String): Pair<JsonObject, String>? {
        val animPath = media.animation ?: return null
        val raw = openFile(s.files, animPath)
        val lottieJson = raw?.let { StickerFile.readSticker(it) }
        val stillFromThumb = if (media.path.isNotEmpty()) openFile(s.files, media.path) else null
        val stillBytes = stillFromThumb ?: lottieJson?.let { renderLottieStill(it) } ?: return null
        val motion = if (lottieJson != null) raw to StickerFile.MIME else null
        val node = Attachments.addPhoto(
            raw = stillBytes,
            vaultId = s.vaultId,
            model = s.model,
            given = attId,
            fileName = "Sticker.webp",
            keepOriginal = false,
            motionVideo = motion,
        )
        val nodeObj = node.obj ?: return null
        val attrs = (nodeObj["attrs"].obj ?: jobj()).with("look", j("sticker"))
        return nodeObj.with("attrs", attrs) to "photo"
    }

    private suspend fun saveMedia(context: Context, s: Saving, m: TelegramMessage): Pair<JsonObject, String>? {
        val media = m.media ?: return null
        val attId = TelegramImport.attachmentId(s.vaultId, s.chatId, m.id)
        if (media.animation != null) return saveAnimatedSticker(s, media, attId)
        val raw = openFile(s.files, media.path) ?: return null
        val ext = media.name.substringAfterLast('.', "").lowercase().ifEmpty { if (media.kind == "voice") "ogg" else "bin" }
        val name = if (media.kind == "voice") {
            Voice.name(LocalDateTime.ofInstant(Instant.ofEpochMilli(m.at), ZoneId.systemDefault()), ext)
        } else {
            media.name.ifEmpty { "file.$ext" }
        }
        val mime = media.mime ?: TelegramImport.mimeOf(name)
        return when (media.kind) {
            "photo" -> {
                val node = Attachments.addPhoto(
                    raw = raw,
                    vaultId = s.vaultId,
                    model = s.model,
                    given = attId,
                    fileName = name,
                    keepOriginal = media.look != "sticker",
                ).obj ?: return null
                val withLook = if (media.look != null) {
                    val attrs = (node["attrs"].obj ?: jobj()).with("look", j(media.look))
                    node.with("attrs", attrs)
                } else node
                withLook to "photo"
            }
            "video" -> {
                val node = Attachments.addVideo(
                    data = raw,
                    name = name,
                    mime = mime,
                    vaultId = s.vaultId,
                    model = s.model,
                    given = attId,
                ).obj ?: return null
                val withLook = if (media.look != null) {
                    val attrs = (node["attrs"].obj ?: jobj()).with("look", j(media.look))
                    node.with("attrs", attrs)
                } else node
                withLook to "video"
            }
            "voice", "audio" -> {
                val dur = media.duration ?: Attachments.probeDuration(raw, ext)
                val node = Attachments.addFile(
                    data = raw,
                    name = name,
                    mime = mime,
                    vaultId = s.vaultId,
                    model = s.model,
                    duration = dur,
                    given = attId,
                ).obj ?: return null
                node to "audio"
            }
            else -> {
                val node = Attachments.addFile(
                    data = raw,
                    name = name,
                    mime = mime,
                    vaultId = s.vaultId,
                    model = s.model,
                    given = attId,
                ).obj ?: return null
                node to "file"
            }
        }
    }

    /** Ensures a space exists for this Telegram chat and adds it to the `"Telegram"` folder. */
    suspend fun chatSpace(
        model: AppModel,
        had: Vault?,
        chatId: String,
        chatName: String,
        chatType: String?,
        me: String?,
    ): Vault {
        val saved = chatType == "saved_messages"
        val personal = if (saved || chatType == null) null else (chatType == "personal_chat" || chatType == "bot_chat")
        val tg = TelegramSpaceLink(
            chat = chatId,
            me = me?.takeIf { it.isNotEmpty() },
            saved = if (saved) true else null,
            personal = personal,
        )
        var vault = had
        if (vault == null) {
            val created = model.repo.createVaultLocal(model.accountId, VaultChanges(name = chatName))
            vault = model.repo.updateVaultLocal(created.id, VaultChanges(chat = VaultChatSettings(telegram = tg)))
        } else {
            val prev = vault.chat?.telegram
            if (prev?.me != tg.me || (prev?.saved == true) != (tg.saved == true) || (tg.personal != null && prev?.personal != tg.personal)) {
                val mergedChat = (vault.chat ?: VaultChatSettings()).copy(telegram = tg)
                vault = model.repo.updateVaultLocal(vault.id, VaultChanges(chat = mergedChat))
            }
        }
        val folders = ChatFolder.withTelegramFolder(model.repo.chatFolders(), vault.id)
        if (folders != null) model.repo.setChatFoldersLocal(folders)
        model.refresh()
        model.sync?.schedule(model.scope, 0)
        return vault
    }

    /** Saves one Telegram message as a note entry unless already kept (by deterministic ID or sentCard). */
    suspend fun saveMessage(
        context: Context,
        s: Saving,
        m: TelegramMessage,
        batchOf: (TelegramMessage) -> String?,
    ): SaveOutcome {
        val expectedAccount = s.model.accountId
        val expectedRepo = s.model.repo
        fun stillWritable(): Boolean =
            s.model.accountId == expectedAccount &&
                s.model.repo === expectedRepo &&
                s.vaultId !in s.model.lockedVaults &&
                (s.auto || !s.model.viewOnly)
        if (!stillWritable()) return SaveOutcome.Had
        if (s.sentCard?.invoke(m.id) != null) return SaveOutcome.Had
        if (s.claimLocal?.invoke(m) != null) return SaveOutcome.Had
        val id = TelegramImport.cardId(s.vaultId, s.chatId, m.id)
        if (expectedRepo.card(id) != null) return SaveOutcome.Had

        val mMedia = m.media
        val later = s.later && mMedia != null
        val saved = if (later) null else runCatching { saveMedia(context, s, m) }.getOrNull()
        if (!stillWritable()) return SaveOutcome.Had
        val fallback = if (saved == null && !mMedia?.emoji.isNullOrEmpty()) mMedia?.emoji else null
        val missing = if (later) null else (m.missing ?: if (mMedia != null && saved == null && fallback == null) mMedia.name else null)
        val coming = if (later && fallback == null) TelegramImport.standIn(m) else null
        val shape = if (coming != null) TelegramImport.comingOf(mMedia) else null

        val content = buildList<JsonObject> {
            saved?.let { add(it.first) }
            fallback?.let { add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(it)))))) }
            addAll(m.content)
            missing?.let { add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("📎 $it (${s.missingNote})")))))) }
            coming?.let { add(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(it)))))) }
        }
        val doc = jobj("type" to j("doc"), "content" to jarr(content.ifEmpty { listOf(jobj("type" to j("paragraph"))) }))

        val replyTo: CardReply? = m.replyTo?.let { rid ->
            val targetId = s.sentCard?.invoke(rid) ?: TelegramImport.cardId(s.vaultId, s.chatId, rid)
            val target = s.known[rid]
            CardReply(
                id = targetId,
                authorName = target?.author?.name,
                preview = target?.let { TelegramImport.previewOf(it) },
            )
        }

        val batch = if (saved != null && (saved.second == "photo" || saved.second == "video")) batchOf(m) else null
        val extraFields = mutableMapOf<String, JsonElement>(
            "author" to m.author.json,
            "telegram" to TelegramSource(s.chatId, m.id, shape).json,
        )
        saved?.let { extraFields["media"] = j(it.second) }
        batch?.let { extraFields["batch"] = j(it) }
        replyTo?.let { extraFields["replyTo"] = it.json }
        m.forwardedFrom?.let { extraFields["forwardedFrom"] = j(it) }
        m.editedAt?.let { extraFields["editedAt"] = j(it) }
        m.location?.let { extraFields["location"] = it.json }
        m.reactions?.takeIf { it.isNotEmpty() }?.let { r ->
            extraFields["reactions"] = JsonObject(r.mapValues { jstrings(it.value) })
        }
        if (m.service) extraFields["service"] = j(true)
        m.call?.let { extraFields["call"] = it.json }

        if (!stillWritable()) return SaveOutcome.Had
        val group = if (s.auto) expectedRepo.action() else s.actionGroup.ifEmpty { expectedRepo.action().also { s.actionGroup = it } }
        expectedRepo.createNote(
            id = id,
            title = "",
            content = doc,
            tags = emptyList(),
            vaultId = s.vaultId,
            createdAt = m.at,
            extra = JsonObject(extraFields),
            group = group,
            auto = s.auto,
        )
        return when {
            later -> SaveOutcome.SavedLater
            saved != null -> SaveOutcome.SavedFile
            else -> SaveOutcome.Saved
        }
    }

    /** Fills in the media for a message previously saved with `later = true`. */
    suspend fun fillFile(
        context: Context,
        s: Saving,
        m: TelegramMessage,
        batchOf: (TelegramMessage) -> String?,
    ): Boolean {
        val id = TelegramImport.cardId(s.vaultId, s.chatId, m.id)
        if (m.media == null || !s.model.repo.isKept(id)) return false
        val saved = try {
            saveMedia(context, s, m)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Attachments.AddError) {
            null
        }
        val source = TelegramSource(s.chatId, m.id)
        if (saved == null) {
            s.model.repo.rewrite(id) { card ->
                if (card.telegram?.coming != null) card.withTelegram(source) else card
            }
            return false
        }
        val stand = TelegramImport.standIn(m)
        val batch = if (saved.second == "photo" || saved.second == "video") batchOf(m) else null
        var changed = false
        s.model.repo.rewrite(id) { card ->
            if (card.media != null) return@rewrite card
            val blocks = card.content["content"].arr?.mapNotNull { it as? JsonObject } ?: emptyList()
            val rest = blocks.filterNot { n ->
                n["type"].str == "paragraph" &&
                    (n["content"].arr?.mapNotNull { it["text"].str }?.joinToString("") == stand)
            }
            val nextDoc = jobj("type" to j("doc"), "content" to jarr(listOf(saved.first) + rest))
            var next = card.withContent(nextDoc).with("media", j(saved.second)).withTelegram(source)
            if (batch != null) next = next.with("batch", j(batch))
            changed = true
            next
        }
        return changed
    }

    /** Applies a Telegram pin action to its target message if that message is present. */
    suspend fun savePin(s: Saving, target: Long, at: Long) {
        val id = s.sentCard?.invoke(target) ?: TelegramImport.cardId(s.vaultId, s.chatId, target)
        if (!s.model.repo.isKept(id)) return
        val group = if (s.auto) s.model.repo.action() else s.actionGroup.ifEmpty { s.model.repo.action().also { s.actionGroup = it } }
        s.model.repo.update(id, group = group, auto = s.auto) { it.withPinnedAt(at) }
    }
}

private enum class TgImportStage { Pick, Review, Importing, Done }

private data class TgOpenedExport(
    val exported: TelegramExport,
    val files: Map<String, suspend () -> ByteArray?>,
)

private data class TgChatResult(
    val chat: TelegramChat,
    val vault: Vault? = null,
    val imported: Int = 0,
    val had: Int = 0,
    val failed: Int = 0,
    val problem: String? = null,
)

private fun tgTypeLabel(type: String): String = when (type) {
    "personal_chat" -> "Chat"
    "bot_chat" -> "Bot"
    "saved_messages" -> "Saved Messages"
    "private_group", "private_supergroup" -> "Group"
    "public_supergroup" -> "Public group"
    "private_channel" -> "Channel"
    "public_channel" -> "Public channel"
    else -> "Chat"
}

private fun tgPlural(n: Int, one: String, many: String = "${one}s"): String =
    "$n ${if (n == 1) one else many}"

private fun tgLaterText(chats: List<TelegramChat>): String {
    val channels = chats.count { it.type == "public_channel" || it.type == "private_channel" }
    val bots = chats.count { it.type == "bot_chat" }
    val parts = buildList {
        if (channels > 0) add(tgPlural(channels, "channel"))
        if (bots > 0) add(tgPlural(bots, "bot"))
        val rest = chats.size - channels - bots
        if (rest > 0) add(tgPlural(rest, "other chat"))
    }
    return when {
        parts.isEmpty() -> ""
        parts.size == 1 -> parts[0]
        else -> "${parts.dropLast(1).joinToString(", ")} and ${parts.last()}"
    }
}

private fun tgDay(at: Long?): String =
    at?.let { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(it)) } ?: ""

/**
 * Guided Telegram Desktop JSON export importer, matching `src/ui/TelegramImport.tsx`: accepts an export folder
 * (`OpenDocumentTree`) or ZIP archive (`OpenMultipleDocuments`), shows a tabbed/searchable chat picker with
 * "Which one is you?" disambiguation, imports each chat into its own space inside the `"Telegram"` folder with
 * media, albums, animated stickers, formatting, replies, forwards, edits, reactions, pins, locations, and service
 * lines, deduplicating across re-imports and undoable in one step up to 500 items.
 */
@Composable
fun TelegramImportDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current

    var stage by remember { mutableStateOf(TgImportStage.Pick) }
    var reading by remember { mutableStateOf(false) }
    var opened by remember { mutableStateOf<TgOpenedExport?>(null) }
    var tempDir by remember { mutableStateOf<File?>(null) }
    var picked by remember { mutableStateOf<Set<String>>(emptySet()) }
    var me by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var query by remember { mutableStateOf("") }
    var byName by remember { mutableStateOf(false) }
    var kind by remember { mutableStateOf(TelegramChatKind.All) }
    var doneCount by remember { mutableIntStateOf(0) }
    var totalCount by remember { mutableIntStateOf(0) }
    var currentChat by remember { mutableStateOf("") }
    var cancelled by remember { mutableStateOf(false) }
    var stopped by remember { mutableStateOf(false) }
    var results by remember { mutableStateOf<List<TgChatResult>>(emptyList()) }

    fun cleanupTemp() {
        tempDir?.let { runCatching { it.deleteRecursively() } }
        tempDir = null
    }

    DisposableEffect(Unit) { onDispose { cleanupTemp() } }

    fun closeSafe() {
        if (stage == TgImportStage.Importing) {
            cancelled = true
            return
        }
        cleanupTemp()
        onClose()
    }

    fun spaceFor(chatId: String): Vault? =
        model.vaults.firstOrNull { it.chat?.telegram?.chat == chatId && !it.isWithheld }

    fun writable(v: Vault): Boolean =
        v.isWritableTarget(model.lockedVaults) && (v.isAdmin || (v.chat?.slowModeSeconds ?: 0) == 0)

    fun scanPicked(uris: List<Uri>, isTree: Boolean) {
        if (uris.isEmpty()) return
        reading = true
        model.scope.launch {
            try {
                cleanupTemp()
                val extractDir = File(context.cacheDir, "tg-import-${System.currentTimeMillis()}").apply { mkdirs() }
                tempDir = extractDir
                val files = withContext(Dispatchers.IO) {
                    if (isTree) collectTgTree(context, uris.first())
                    else collectTgUris(context, uris, extractDir)
                }
                val exports = withContext(Dispatchers.Default) {
                    val out = mutableListOf<TelegramExport>()
                    for ((path, open) in files) {
                        if (!Regex("""(^|/)result\.json$""", RegexOption.IGNORE_CASE).containsMatchIn(path)) continue
                        val raw = open() ?: continue
                        val folder = if ('/' in path) path.substringBeforeLast('/') else ""
                        runCatching { TelegramImport.readExport(raw.decodeToString(), folder) }.getOrNull()?.let(out::add)
                    }
                    out
                }
                val joined = TelegramImport.joinExports(exports)
                if (joined.chats.isNotEmpty() && joined.chats.none { TelegramImport.canBringIn(it.type) }) {
                    model.say("That export has ${tgLaterText(joined.chats)}, which can’t be imported yet: only chats with people, groups and Saved Messages.")
                    cleanupTemp()
                    return@launch
                }
                if (joined.chats.isEmpty()) {
                    val hasHtml = files.keys.any { Regex("""(^|/)messages\d*\.html$""", RegexOption.IGNORE_CASE).containsMatchIn(it) }
                    model.say(
                        if (hasHtml) "That export is in HTML. Export the chat again in Telegram Desktop and choose “Machine-readable JSON” as the format."
                        else "No Telegram export was found. In Telegram Desktop, open the chat’s ⋮ menu, Export chat history, and choose JSON.",
                    )
                    cleanupTemp()
                    return@launch
                }
                val knownMe = joined.me ?: model.repo.metaString(TELEGRAM_ME_KEY)
                val guessed = LinkedHashMap<String, String>()
                for (chat in joined.chats) {
                    val id = spaceFor(chat.id)?.chat?.telegram?.me ?: joined.me ?: TelegramImport.guessMe(chat, knownMe)
                    if (id != null) guessed[chat.id] = id
                }
                me = guessed
                picked = joined.chats.filter { TelegramImport.canBringIn(it.type) }.map { it.id }.toSet()
                opened = TgOpenedExport(joined, files)
                query = ""
                byName = false
                kind = TelegramChatKind.All
                stage = TgImportStage.Review
            } catch (e: Exception) {
                model.say(e.message ?: "Couldn’t read that export.")
                cleanupTemp()
            } finally {
                reading = false
            }
        }
    }

    val pickFolder = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) scanPicked(listOf(uri), isTree = true)
    }
    val pickZip = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) scanPicked(uris, isTree = false)
    }

    val every = opened?.exported?.chats.orEmpty()
    val summaries = remember(opened) { every.associate { it.id to TelegramImport.chatSummary(it) } }
    val bringable = remember(every) { every.filter { TelegramImport.canBringIn(it.type) } }
    val later = remember(every) { every.filterNot { TelegramImport.canBringIn(it.type) } }
    val tabs = remember(every) { TelegramImport.chatKindTabs(every.map { it.type }) }
    val inTab = if (tabs.any { it.kind == kind }) kind else TelegramChatKind.All
    val chosen = bringable.filter { it.id in picked }
    val shown = remember(every, inTab, query, byName, summaries) {
        TelegramImport.sortChats(
            every.filter { (inTab == TelegramChatKind.All || TelegramImport.chatKind(it.type) == inTab) && TelegramImport.chatMatches(it.name, query) },
            byName = byName,
            name = { it.name },
            latest = { summaries[it.id]?.to ?: 0L },
        )
    }
    val pickable = shown.filter { TelegramImport.canBringIn(it.type) }
    val allShown = pickable.isNotEmpty() && pickable.all { it.id in picked }
    val narrowed = query.isNotBlank() || inTab != TelegramChatKind.All
    val unsure = chosen.filter { c -> c.id !in me && TelegramImport.sendersOf(c).size > 1 }

    fun startImport() {
        val current = opened ?: return
        if (chosen.isEmpty()) return
        if (model.viewOnly) {
            model.say("This device is in view-only mode.")
            return
        }
        val expectedAccount = model.accountId
        val expectedRepo = model.repo
        cancelled = false
        stopped = false
        stage = TgImportStage.Importing
        model.scope.launch {
            if (model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly) return@launch
            val mine = me.values.firstOrNull { it.isNotEmpty() && it != TELEGRAM_NOT_ME }
            if (mine != null) expectedRepo.setMetaString(TELEGRAM_ME_KEY, mine)

            val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(expectedAccount, "You")
            val planned = withContext(Dispatchers.Default) {
                chosen.map { chat -> chat to TelegramImport.messages(chat, me[chat.id]?.takeIf { it.isNotEmpty() }, account) }
            }
            if (model.accountId != expectedAccount || model.repo !== expectedRepo) {
                cleanupTemp()
                return@launch
            }
            val total = planned.sumOf { (_, msgs) -> msgs.count { !it.service } }
            totalCount = total
            doneCount = 0
            currentChat = ""

            val out = mutableListOf<TgChatResult>()
            var importedAll = 0
            var sinceUpload = 0
            var sharedGroup = ""

            for ((chat, msgs) in planned) {
                if (cancelled || model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly) break
                currentChat = chat.name
                val nonService = msgs.count { !it.service }
                var vault = spaceFor(chat.id)
                if (vault != null && !writable(vault)) {
                    out.add(TgChatResult(chat, vault, problem = "Unlock “${vault.name}” first, then import again."))
                    doneCount += nonService
                    continue
                }
                vault = try {
                    TelegramStorage.chatSpace(model, vault, chat.id, chat.name, chat.type, me[chat.id]?.takeIf { it.isNotEmpty() })
                } catch (_: Exception) {
                    out.add(TgChatResult(chat, problem = "Couldn’t make a space for it."))
                    doneCount += nonService
                    continue
                }

                val saving = TelegramStorage.Saving(
                    model = model,
                    vaultId = vault.id,
                    chatId = chat.id,
                    files = current.files,
                    known = msgs.associateBy { it.id },
                    actionGroup = sharedGroup,
                )
                var imported = 0
                var had = 0
                var failed = 0
                var problem: String? = null
                val pins = mutableListOf<Pair<Long, Long>>()

                for (m in msgs) {
                    if (cancelled || model.accountId != expectedAccount || model.repo !== expectedRepo || model.viewOnly || vault.id in model.lockedVaults) {
                        if (vault.id in model.lockedVaults) problem = "Import paused because “${vault.name}” was locked."
                        break
                    }
                    if (!m.service) {
                        doneCount++
                    }
                    try {
                        val outcome = TelegramStorage.saveMessage(context, saving, m) { one ->
                            one.album?.let { "telegram-${chat.id}-$it" }
                        }
                        sharedGroup = saving.actionGroup
                        if (outcome == TelegramStorage.SaveOutcome.Had) {
                            if (!m.service) had++
                            continue
                        }
                        m.pins?.let { pins.add(it to m.at) }
                        if (!m.service) imported++
                        importedAll++
                        if (outcome == TelegramStorage.SaveOutcome.SavedFile && ++sinceUpload % 10 == 0 && !cancelled) {
                            Attachments.upload(model)
                        }
                    } catch (e: Exception) {
                        if (!m.service) failed++
                        val message = e.message.orEmpty()
                        if (message.contains("ENOSPC", ignoreCase = true) || message.contains("space", ignoreCase = true)) {
                            problem = "This device is out of space. Import again once there’s room: it goes on from here."
                            cancelled = true
                        }
                    }
                }
                for ((target, at) in pins) {
                    if (model.accountId != expectedAccount || model.repo !== expectedRepo || vault.id in model.lockedVaults) break
                    runCatching { TelegramStorage.savePin(saving, target, at) }
                }
                out.add(TgChatResult(chat, vault, imported, had, failed, problem))
            }

            if (model.accountId != expectedAccount || model.repo !== expectedRepo) {
                cleanupTemp()
                return@launch
            }
            if (importedAll > 0) {
                model.refresh()
                model.scope.launch { Attachments.upload(model) }
                model.sync?.schedule(model.scope, 0)
                val msgCount = out.sumOf { it.imported }
                model.say("Imported ${tgPlural(msgCount, "message")} from Telegram", undoable = importedAll <= TELEGRAM_UNDO_LIMIT)
            }
            stopped = cancelled
            results = out
            currentChat = ""
            stage = TgImportStage.Done
            cleanupTemp()
        }
    }

    Dialog(
        onDismissRequest = ::closeSafe,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Column(
            Modifier
                .widthIn(max = 520.dp)
                .fillMaxWidth(0.94f)
                .clip(RoundedCornerShape(16.dp))
                .background(Theme.raised)
                .padding(bottom = 16.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(start = 18.dp, end = 8.dp, top = 12.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Import from Telegram", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
                IconButton(onClick = ::closeSafe) { Icon(Icons.Outlined.Close, "Close", tint = Theme.muted) }
            }

            when (stage) {
                TgImportStage.Pick -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Each chat comes in as a space of its own, with every message at the time it was sent, by who sent it: photos, videos, voice messages and files, replies, forwards, reactions and pins. Import a later export of the same chat to add what’s new.",
                        fontSize = 14.sp,
                        color = Theme.muted,
                    )
                    Text("1. In Telegram Desktop on a computer, open the chat, then ⋮ → Export chat history (or Settings → Advanced → Export Telegram data for all chats).", fontSize = 13.sp, color = Theme.text)
                    Text("2. Tick photos, videos, voice messages and files, and choose Machine-readable JSON as the format.", fontSize = 13.sp, color = Theme.text)
                    Text("3. Choose the folder it made here, or a ZIP of it.", fontSize = 13.sp, color = Theme.text)
                    if (reading) {
                        Row(Modifier.padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                            Text("Reading the export…", color = Theme.text, fontSize = 14.sp)
                        }
                    } else {
                        Row(Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Button(onClick = { pickFolder.launch(null) }) {
                                Icon(Icons.Outlined.Folder, null, Modifier.size(16.dp))
                                Spacer(Modifier.size(6.dp))
                                Text("Choose folder")
                            }
                            OutlinedButton(onClick = { pickZip.launch(arrayOf("application/zip", "application/x-zip-compressed", "application/json", "*/*")) }) {
                                Icon(Icons.Outlined.AttachFile, null, Modifier.size(16.dp))
                                Spacer(Modifier.size(6.dp))
                                Text("Choose ZIP")
                            }
                        }
                    }
                }

                TgImportStage.Review -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (tabs.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            for (tab in tabs) {
                                val selected = tab.kind == inTab
                                Text(
                                    "${tab.label} ${tab.count}",
                                    Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (selected) Theme.accent else Theme.sunken)
                                        .clickable { kind = tab.kind }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                    color = if (selected) Theme.onAccent else Theme.text,
                                    fontSize = 12.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                )
                            }
                        }
                    }
                    if (every.size >= TelegramImport.SEARCH_FROM) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            OutlinedTextField(
                                value = query,
                                onValueChange = { query = it },
                                modifier = Modifier.weight(1f),
                                singleLine = true,
                                placeholder = { Text("Search chats…", fontSize = 13.sp) },
                                leadingIcon = { Icon(Icons.Outlined.Search, null, Modifier.size(18.dp)) },
                                trailingIcon = if (query.isNotEmpty()) {
                                    { IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, "Clear", Modifier.size(16.dp)) } }
                                } else null,
                            )
                            TextButton(onClick = { byName = !byName }) {
                                Text(if (byName) "Name" else "Latest", fontSize = 12.sp)
                            }
                        }
                    }
                    if (pickable.size > 1) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                if (chosen.size == bringable.size) "All ${bringable.size} chats" else "${chosen.size} of ${bringable.size} chats",
                                Modifier.weight(1f),
                                fontSize = 13.sp,
                                color = Theme.muted,
                            )
                            TextButton(onClick = {
                                picked = picked.toMutableSet().apply {
                                    for (c in pickable) {
                                        if (allShown) remove(c.id) else add(c.id)
                                    }
                                }
                            }) {
                                Text(
                                    when {
                                        allShown && narrowed -> "Select none of these"
                                        allShown -> "Select none"
                                        narrowed -> "Select these ${pickable.size}"
                                        else -> "Select all"
                                    },
                                    fontSize = 13.sp,
                                )
                            }
                        }
                    }
                    if (query.isNotBlank() && shown.isEmpty()) {
                        Text("No chats called “${query.trim()}”.", fontSize = 13.sp, color = Theme.muted)
                    } else {
                        LazyColumn(
                            Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = 280.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            items(shown, key = { it.id }) { chat ->
                                val summary = summaries[chat.id] ?: TelegramImport.chatSummary(chat)
                                val senders = remember(chat) { TelegramImport.sendersOf(chat) }
                                val before = spaceFor(chat.id)
                                val canImport = TelegramImport.canBringIn(chat.type)
                                val isPicked = canImport && chat.id in picked
                                var senderMenu by remember(chat.id) { mutableStateOf(false) }

                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(10.dp))
                                        .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                        .alpha(if (canImport) 1f else 0.55f)
                                        .clickable(enabled = canImport) {
                                            picked = if (chat.id in picked) picked - chat.id else picked + chat.id
                                        }
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Checkbox(
                                            checked = isPicked,
                                            enabled = canImport,
                                            onCheckedChange = { checked ->
                                                picked = if (checked) picked + chat.id else picked - chat.id
                                            },
                                        )
                                        Column(Modifier.weight(1f)) {
                                            Text(chat.name, fontWeight = FontWeight.Medium, fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            val facts = buildList {
                                                add(tgTypeLabel(chat.type))
                                                add(tgPlural(summary.messages, "message"))
                                                if (summary.media > 0) add(tgPlural(summary.media, "photo or file", "photos and files"))
                                                val fromDay = tgDay(summary.from)
                                                val toDay = tgDay(summary.to)
                                                if (fromDay.isNotEmpty()) add(if (toDay.isNotEmpty() && toDay != fromDay) "$fromDay – $toDay" else fromDay)
                                                if (before != null) add("adds what’s new to “${before.name}”")
                                                if (!canImport) add("${if (TelegramImport.chatKind(chat.type) == TelegramChatKind.Bots) "bots" else "channels"} come later")
                                            }.joinToString(" · ")
                                            Text(facts, fontSize = 12.sp, color = Theme.muted)
                                        }
                                    }
                                    if (isPicked && senders.size > 1) {
                                        val selectedId = me[chat.id]
                                        val selectedLabel = when (selectedId) {
                                            null -> "Choose…"
                                            TELEGRAM_NOT_ME -> "None, I didn’t write in it"
                                            else -> senders.firstOrNull { it.id == selectedId }?.let { "${it.name} (${tgPlural(it.messages, "message")})" } ?: "Choose…"
                                        }
                                        Row(
                                            Modifier.fillMaxWidth().padding(start = 12.dp, top = 4.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Text("Which one is you?", fontSize = 12.sp, color = Theme.muted)
                                            Box {
                                                TextButton(onClick = { senderMenu = true }) {
                                                    Text(selectedLabel, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                }
                                                DropdownMenu(expanded = senderMenu, onDismissRequest = { senderMenu = false }) {
                                                    for (s in senders) {
                                                        MenuCheck("${s.name} (${tgPlural(s.messages, "message")})", selectedId == s.id) {
                                                            me = me + (chat.id to s.id)
                                                            senderMenu = false
                                                        }
                                                    }
                                                    MenuCheck("None, I didn’t write in it", selectedId == TELEGRAM_NOT_ME) {
                                                        me = me + (chat.id to TELEGRAM_NOT_ME)
                                                        senderMenu = false
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (later.isNotEmpty() && inTab == TelegramChatKind.All && query.isBlank()) {
                        Text("Not imported yet: ${tgLaterText(later)}. Channels and bots come later.", fontSize = 12.sp, color = Theme.muted)
                    }
                    val totalMsgs = chosen.sumOf { it.messages.size }
                    Text(
                        "Your messages show on the right, as yours; everyone else’s on the left with their name. Files are uploaded to your Google Drive in the background." +
                            (if (totalMsgs <= TELEGRAM_UNDO_LIMIT) " You can undo the whole import in one step." else "") +
                            " Stopped partway, import again to go on from there.",
                        fontSize = 12.sp,
                        color = Theme.muted,
                    )
                    if (unsure.isNotEmpty()) {
                        Text("Say which one is you in ${unsure.first().name}.", fontSize = 12.sp, color = Theme.alert)
                    }
                    Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        TextButton(onClick = { opened = null; cleanupTemp(); stage = TgImportStage.Pick }) { Text("Back") }
                        Button(
                            enabled = chosen.isNotEmpty() && unsure.isEmpty(),
                            onClick = ::startImport,
                        ) {
                            Text("Import ${if (chosen.size == 1) chosen.first().name else tgPlural(chosen.size, "chat")}")
                        }
                    }
                }

                TgImportStage.Importing -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    val pct = if (totalCount > 0) (doneCount.toFloat() / totalCount.toFloat()).coerceIn(0f, 1f) else 0f
                    Text("Importing $doneCount of ${tgPlural(totalCount, "message")}…", fontSize = 14.sp, color = Theme.text)
                    LinearProgressIndicator(progress = { pct }, modifier = Modifier.fillMaxWidth())
                    if (currentChat.isNotEmpty()) {
                        Text(currentChat, fontSize = 13.sp, color = Theme.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { cancelled = true }) { Text("Stop") }
                    }
                }

                TgImportStage.Done -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (stopped) {
                        Text("Import stopped. Import again to go on from there.", fontSize = 14.sp, color = Theme.text)
                    }
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        items(results, key = { it.chat.id }) { r ->
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(r.vault?.name ?: r.chat.name, fontWeight = FontWeight.Medium, fontSize = 14.sp, color = Theme.text)
                                    val detail = r.problem ?: buildList {
                                        add(if (r.imported > 0 || r.had == 0) "${tgPlural(r.imported, "message")} imported" else "nothing new")
                                        if (r.had > 0) add("${r.had} already here")
                                        if (r.failed > 0) add("${r.failed} couldn’t be imported")
                                    }.joinToString(" · ")
                                    Text(detail, fontSize = 12.sp, color = if (r.problem != null) Theme.alert else Theme.muted)
                                }
                                val v = r.vault
                                if (v != null && (r.imported > 0 || r.had > 0)) {
                                    TextButton(onClick = {
                                        onClose()
                                        model.page = Page.Journal(StreamFilter(vaultId = v.id))
                                    }) { Text("Open") }
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        Button(onClick = ::closeSafe) { Text("Done") }
                    }
                }
            }
        }
    }
}

private fun collectTgTree(context: Context, treeUri: Uri): Map<String, suspend () -> ByteArray?> {
    val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
    val files = LinkedHashMap<String, suspend () -> ByteArray?>()
    fun walk(parentDocId: String, prefix: String) {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        context.contentResolver.query(childrenUri, projection, null, null, null)?.use { c ->
            val idCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
            while (c.moveToNext()) {
                val docId = c.getString(idCol) ?: continue
                val name = c.getString(nameCol) ?: continue
                val mime = c.getString(mimeCol) ?: ""
                val rel = if (prefix.isEmpty()) name else "$prefix/$name"
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    if (name != "__MACOSX") walk(docId, rel)
                } else {
                    val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                    val maxBytes = if (name.endsWith(".json", ignoreCase = true)) 25 * 1024 * 1024 else Attachments.MAX_IN_MEMORY_VIDEO_BYTES
                    files[rel.replace('\\', '/').trimStart('/')] = {
                        withContext(Dispatchers.IO) {
                            runCatching { context.contentResolver.openInputStream(docUri)?.use { it.readBounded(maxBytes) } }.getOrNull()
                        }
                    }
                }
            }
        }
    }
    walk(rootDocId, "")
    return files
}

private fun collectTgUris(context: Context, uris: List<Uri>, extractDir: File): Map<String, suspend () -> ByteArray?> {
    val files = LinkedHashMap<String, suspend () -> ByteArray?>()
    var entryCount = 0
    var totalBytes = 0L
    for (uri in uris) {
        val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        } ?: uri.lastPathSegment ?: "export"
        val isZip = name.endsWith(".zip", ignoreCase = true) ||
            context.contentResolver.getType(uri) in listOf("application/zip", "application/x-zip-compressed")
        if (isZip) {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                ZipInputStream(stream).use { zis ->
                    var entry = zis.nextEntry
                    while (entry != null) {
                        val rel = entry.name.replace('\\', '/').trimStart('/')
                        val segments = rel.split('/')
                        val safe = segments.isNotEmpty() && segments.none { it == ".." || it == "." || it == "__MACOSX" }
                        if (!entry.isDirectory && safe) {
                            if (++entryCount > MAX_ZIP_ENTRIES) error("This ZIP has too many files to read.")
                            val base = rel.substringAfterLast('/').replace(Regex("[^A-Za-z0-9._-]"), "_").take(80).ifEmpty { "file" }
                            val outFile = File(extractDir, "e-$entryCount-$base")
                            var entryBytes = 0L
                            outFile.outputStream().use { out ->
                                val buf = ByteArray(16 * 1024)
                                var read = zis.read(buf)
                                while (read >= 0) {
                                    entryBytes += read
                                    totalBytes += read
                                    if (entryBytes > MAX_ZIP_ENTRY_BYTES) error("A file in this ZIP is too large to unpack.")
                                    if (totalBytes > MAX_ZIP_BYTES) error("This ZIP is too large to unpack on this device.")
                                    out.write(buf, 0, read)
                                    read = zis.read(buf)
                                }
                            }
                            val maxBytes = if (rel.endsWith(".json", ignoreCase = true)) 25 * 1024 * 1024 else Attachments.MAX_IN_MEMORY_VIDEO_BYTES
                            files[rel] = {
                                withContext(Dispatchers.IO) {
                                    runCatching { outFile.inputStream().use { it.readBounded(maxBytes) } }.getOrNull()
                                }
                            }
                        }
                        zis.closeEntry()
                        entry = zis.nextEntry
                    }
                }
            }
        } else {
            val rel = name.replace('\\', '/').trimStart('/')
            val maxBytes = if (rel.endsWith(".json", ignoreCase = true)) 25 * 1024 * 1024 else Attachments.MAX_IN_MEMORY_VIDEO_BYTES
            files[rel] = {
                withContext(Dispatchers.IO) {
                    runCatching { context.contentResolver.openInputStream(uri)?.use { it.readBounded(maxBytes) } }.getOrNull()
                }
            }
        }
    }
    return files
}
