package dev.notesapp.app

import android.content.Context
import android.os.Build
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import dev.notesapp.core.Card
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.CardType
import dev.notesapp.core.ComingChatQueue
import dev.notesapp.core.Doc
import dev.notesapp.core.LiveMediaRef
import dev.notesapp.core.Repository
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.TelegramChat
import dev.notesapp.core.TelegramChatKind
import dev.notesapp.core.TelegramFileOrder
import dev.notesapp.core.TelegramImport
import dev.notesapp.core.TelegramLiveChat
import dev.notesapp.core.TelegramLiveMapper
import dev.notesapp.core.TelegramLiveUser
import dev.notesapp.core.TelegramLocalLink
import dev.notesapp.core.TelegramMtProtoClient
import dev.notesapp.core.TelegramRpcException
import dev.notesapp.core.TelegramSessionState
import dev.notesapp.core.TelegramSource
import dev.notesapp.core.TelegramToText
import dev.notesapp.core.TlObject
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.jstrings
import dev.notesapp.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonObject
import java.text.DateFormat
import java.util.Base64
import java.util.Calendar
import java.util.Date

private const val TG_SESSION_KEY = "telegram:session"
private const val TG_COMING_KEY = "telegram:coming"
private const val TG_KNOWN_KEY = "telegram:known"
private const val TG_UNSENT_KEY = "telegram:unsent"
private const val TG_DELETING_KEY = "telegram:deleting"
private const val TG_DELETE_GRACE_MS = 5_000L
private const val TG_SETTLE_NEW_MS = 1_500L
private const val TG_SETTLE_EDIT_MS = 3_000L

@Serializable
private data class StoredComingEntry(
    val peerType: String,
    val peerId: Long,
    val accessHash: Long,
    val name: String,
    val vaultId: String,
    val ids: List<Long>,
)

@Serializable
private data class KnownSentState(val t: String, val r: String)

data class TelegramScrollStatus(val complete: Boolean, val loading: Boolean)

data class TelegramLinkProgress(val stage: String, val done: Int, val total: Int)

/**
 * On-device live Telegram manager: maintains one MTProto 2.0 connection per app account directly to Telegram's
 * servers (never through our server), syncs linked chats (`Everything` or `As I scroll`), fills coming media in
 * the background (4 concurrent downloads, on-screen first, 100 MB cap), and writes back new messages, edits,
 * reactions, and `Delete for everyone` revocations.
 */
object TelegramLiveService {
    private val comingSer = MapSerializer(String.serializer(), StoredComingEntry.serializer())
    private val knownSer = MapSerializer(String.serializer(), KnownSentState.serializer())
    private val stringMapSer = MapSerializer(String.serializer(), String.serializer())
    private val longMapSer = MapSerializer(String.serializer(), Long.serializer())

    var activeAccountId: String? = null
        private set
    var currentUser by mutableStateOf<TelegramLiveUser?>(null)
        private set
    var problem by mutableStateOf<String?>(null)
        private set
    val scrollState = mutableStateMapOf<String, TelegramScrollStatus>()
    val comingCounts = mutableStateMapOf<String, Int>()

    private var client: TelegramMtProtoClient? = null
    private var followJob: Job? = null
    private var writeBackJob: Job? = null
    private var fillFilesJob: Job? = null
    private val comingLock = Mutex()
    private val loadingEarlier = mutableSetOf<String>()
    private var want: TelegramFileOrder.Want? = null
    private var wakeFilesDeferred = CompletableDeferred<Unit>()
    private var wakeWriteDeferred = CompletableDeferred<Unit>()
    private val justSent = mutableMapOf<String, String>() // vaultId:chatId:msgId -> cardId
    private val retryAt = mutableMapOf<String, Long>()
    private var appContext: Context? = null
    private var boundModel: AppModel? = null

    val hasKeys: Boolean
        get() = BuildConfig.TELEGRAM_API_ID > 0 && BuildConfig.TELEGRAM_API_HASH.isNotBlank()

    init {
        TelegramLiveBridge.connectDialogRenderer = { onClose -> TelegramConnectDialog(onClose) }
        TelegramLiveBridge.onChangeMode = { model, chatId, mode ->
            runCatching {
                setLinkMode(model, chatId, mode)
                Unit
            }
        }
        TelegramLiveBridge.onLinkAgain = { model, chatId, mode ->
            runCatching {
                val c = client ?: throw IllegalStateException("Telegram isn’t connected here.")
                val u = currentUser ?: throw IllegalStateException("Telegram isn’t connected here.")
                val found = c.getDialogs(model.scope, u.id).firstOrNull { it.chat.id == chatId }
                    ?: throw IllegalStateException("This chat isn’t in your Telegram any more.")
                linkChat(model, found, mode).second
            }
        }
    }

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    private fun updateBridge() {
        TelegramLiveBridge.isConnected = currentUser != null
        TelegramLiveBridge.problem = problem
    }

    /** Starts live Telegram sync for `model` if this account has a persisted Telegram session on this device. */
    fun bindAccount(model: AppModel) {
        if (activeAccountId == model.accountId && followJob?.isActive == true) {
            boundModel = model
            return
        }
        stop()
        activeAccountId = model.accountId
        boundModel = model
        if (!hasKeys) return
        model.scope.launch {
            val saved = loadSession(model.repo) ?: return@launch
            if (saved.authKeyBase64.isNullOrEmpty() || saved.userId == null) return@launch
            try {
                val c = ensureClient(model)
                c.loadSession(saved)
                val who = c.getSelf(model.scope)
                if (who != null) {
                    currentUser = who
                    problem = null
                    updateBridge()
                    saveSession(model.repo, c.snapshotSession(who))
                    startFollowing(model, c, who)
                } else {
                    currentUser = null
                    problem = "Telegram session expired. Connect Telegram again."
                    updateBridge()
                }
            } catch (e: TelegramRpcException) {
                if (e.rpcMessage in setOf("AUTH_KEY_UNREGISTERED", "SESSION_REVOKED", "USER_DEACTIVATED", "USER_DEACTIVATED_BAN")) {
                    currentUser = null
                    problem = "Telegram sign-in ended elsewhere. Connect Telegram again."
                    updateBridge()
                } else {
                    problem = describeRpcError(e)
                    updateBridge()
                }
            } catch (_: Exception) {
                // Offline at launch; keep saved user name for status display and retry when opened.
                problem = "Offline — Telegram will reconnect when you’re back online."
                updateBridge()
            }
        }
    }

    fun stop() {
        followJob?.cancel()
        writeBackJob?.cancel()
        fillFilesJob?.cancel()
        followJob = null
        writeBackJob = null
        fillFilesJob = null
        client?.close()
        client = null
        currentUser = null
        problem = null
        activeAccountId = null
        boundModel = null
        scrollState.clear()
        comingCounts.clear()
        justSent.clear()
        retryAt.clear()
        updateBridge()
    }

    fun notifyCardsChanged() {
        if (currentUser != null) wakeWriteBack()
    }

    private fun wakeFiles() {
        wakeFilesDeferred.complete(Unit)
        wakeFilesDeferred = CompletableDeferred()
    }

    private fun wakeWriteBack() {
        wakeWriteDeferred.complete(Unit)
        wakeWriteDeferred = CompletableDeferred()
    }

    fun wantFiles(chatId: String, msgIds: List<Long>) {
        if (msgIds.isEmpty()) return
        want = TelegramFileOrder.Want(chatId, msgIds.take(200), System.currentTimeMillis())
        wakeFiles()
    }

    suspend fun loadSession(repo: Repository): TelegramSessionState? {
        val raw = repo.metaString(TG_SESSION_KEY) ?: return null
        return runCatching { json.decodeFromString(TelegramSessionState.serializer(), raw) }.getOrNull()
    }

    suspend fun saveSession(repo: Repository, state: TelegramSessionState?) {
        repo.setMetaString(TG_SESSION_KEY, state?.let { json.encodeToString(TelegramSessionState.serializer(), it) })
    }

    fun ensureClient(model: AppModel): TelegramMtProtoClient {
        client?.let { return it }
        val c = TelegramMtProtoClient(
            apiId = BuildConfig.TELEGRAM_API_ID,
            apiHash = BuildConfig.TELEGRAM_API_HASH,
            deviceModel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
            systemVersion = "Android ${Build.VERSION.RELEASE}",
            appVersion = BuildConfig.VERSION_NAME,
            onSessionChanged = { st -> saveSession(model.repo, st.copy(userId = currentUser?.id, displayName = currentUser?.displayName, phone = currentUser?.phone)) },
        )
        client = c
        return c
    }

    suspend fun onSignedIn(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        currentUser = user
        problem = null
        updateBridge()
        saveSession(model.repo, c.snapshotSession(user))
        startFollowing(model, c, user)
    }

    suspend fun signOut(model: AppModel) {
        val c = client
        followJob?.cancel()
        writeBackJob?.cancel()
        fillFilesJob?.cancel()
        if (c != null) runCatching { c.logOut(model.scope) }
        client = null
        currentUser = null
        problem = null
        saveSession(model.repo, null)
        TelegramLocalLinks.clearAll(model.repo)
        model.repo.setMetaString(TG_COMING_KEY, null)
        scrollState.clear()
        comingCounts.clear()
        updateBridge()
    }

    /** Schedules "Delete for everyone" in Telegram after Undo's 5s grace window. */
    suspend fun askToDeleteForEveryone(model: AppModel, cardId: String, chatId: String): Boolean {
        val link = TelegramLocalLinks.get(model.repo, chatId) ?: return false
        if (link.vaultId.isEmpty()) return false
        val raw = model.repo.metaString(TG_DELETING_KEY)
        val map = (raw?.let { runCatching { json.decodeFromString(longMapSer, it) }.getOrNull() } ?: emptyMap()).toMutableMap()
        map[cardId] = System.currentTimeMillis()
        model.repo.setMetaString(TG_DELETING_KEY, json.encodeToString(longMapSer, map))
        wakeWriteBack()
        return true
    }

    private suspend fun readComing(repo: Repository): MutableMap<String, StoredComingEntry> {
        val raw = repo.metaString(TG_COMING_KEY) ?: return mutableMapOf()
        return runCatching { json.decodeFromString(comingSer, raw).toMutableMap() }.getOrElse { mutableMapOf() }
    }

    private suspend fun updateComing(repo: Repository, mutate: (MutableMap<String, StoredComingEntry>) -> Unit) = comingLock.withLock {
        val map = readComing(repo)
        mutate(map)
        map.entries.removeAll { it.value.ids.isEmpty() }
        repo.setMetaString(TG_COMING_KEY, if (map.isEmpty()) null else json.encodeToString(comingSer, map))
        comingCounts.clear()
        for ((k, v) in map) comingCounts[k] = v.ids.size
    }

    private suspend fun publishScrollStates(repo: Repository) {
        val links = TelegramLocalLinks.all(repo)
        val next = mutableMapOf<String, TelegramScrollStatus>()
        for (l in links.values) {
            if (l.mode == "scroll") {
                next[l.vaultId] = TelegramScrollStatus(l.complete, l.vaultId in loadingEarlier)
            }
        }
        scrollState.clear()
        scrollState.putAll(next)
    }

    /** Links a chat (`Everything` or `As I scroll`), bringing in history words-first and queuing media. */
    suspend fun linkChat(
        model: AppModel,
        live: TelegramLiveChat,
        mode: String = "all",
        onProgress: ((TelegramLinkProgress) -> Unit)? = null,
    ): Pair<Vault, Int> {
        val c = client ?: throw IllegalStateException("Telegram isn’t connected.")
        val u = currentUser ?: throw IllegalStateException("Not signed in to Telegram.")
        if (!TelegramImport.canBringIn(live.chat.type)) throw IllegalStateException("CHAT_KIND_LATER")

        val had = model.vaults.firstOrNull { it.chat?.telegram?.chat == live.chat.id && !it.isWithheld }
        val vault = TelegramStorage.chatSpace(model, had, live.chat.id, live.chat.name, live.chat.type, "user${u.id}")
        val prev = TelegramLocalLinks.get(model.repo, live.chat.id)
        val after = prev?.newestId ?: 0L
        val firstPage = mode == "scroll" && prev == null
        val fetchAll = mode == "all" && prev?.mode == "scroll" && !prev.complete
        val link = TelegramLocalLink(
            chatId = live.chat.id,
            vaultId = vault.id,
            mode = mode,
            complete = prev?.complete ?: false,
            me = "user${u.id}",
            accessHash = live.accessHash,
            peerType = live.peerType,
            oldestId = prev?.oldestId,
            newestId = after,
        )
        TelegramLocalLinks.put(model.repo, link)
        publishScrollStates(model.repo)

        val allMsgs = mutableListOf<TlObject>()
        val usersAcc = mutableMapOf<Long, String>()
        val chatsAcc = mutableMapOf<Long, String>()
        if (firstPage) {
            val page = c.getHistory(model.scope, live.peerType, live.peerId, live.accessHash, limit = TelegramImport.SCROLL_PAGE)
            allMsgs.addAll(page.messages)
            usersAcc.putAll(page.peers.users)
            chatsAcc.putAll(page.peers.chats)
        } else {
            var offsetId = 0
            while (true) {
                val page = c.getHistory(
                    model.scope, live.peerType, live.peerId, live.accessHash,
                    limit = 100, offsetId = offsetId, minId = if (fetchAll) 0 else after.toInt(),
                )
                if (page.messages.isEmpty()) break
                allMsgs.addAll(page.messages)
                usersAcc.putAll(page.peers.users)
                chatsAcc.putAll(page.peers.chats)
                onProgress?.invoke(TelegramLinkProgress("fetching", allMsgs.size, 0))
                val minInPage = page.messages.mapNotNull { it.int("id") }.minOrNull() ?: break
                if (page.messages.size < 100 || (!fetchAll && minInPage <= after)) break
                offsetId = minInPage
            }
        }

        val oldest = allMsgs.mapNotNull { it.int("id")?.toLong() }.minOrNull()
        val newest = allMsgs.mapNotNull { it.int("id")?.toLong() }.maxOrNull() ?: after
        val complete = if (firstPage) allMsgs.size < TelegramImport.SCROLL_PAGE else (mode == "all")
        TelegramLocalLinks.put(
            model.repo,
            link.copy(
                oldestId = oldest?.let { o -> prev?.oldestId?.let { minOf(it, o) } ?: o } ?: prev?.oldestId,
                newestId = maxOf(after, newest),
                complete = complete,
            ),
        )
        publishScrollStates(model.repo)

        val saved = saveLiveBatch(
            model = model,
            c = c,
            user = u,
            chat = live.chat,
            peerType = live.peerType,
            peerId = live.peerId,
            accessHash = live.accessHash,
            vault = vault,
            tlMsgs = allMsgs,
            peers = TelegramLiveMapper.PeerNames(usersAcc, chatsAcc),
            later = true,
            auto = false,
            onProgress = onProgress,
        )
        return vault to saved
    }

    suspend fun setLinkMode(model: AppModel, chatId: String, mode: String): Int {
        val prev = TelegramLocalLinks.get(model.repo, chatId) ?: return 0
        if (prev.mode == mode) return 0
        if (mode == "scroll") {
            TelegramLocalLinks.put(model.repo, prev.copy(mode = "scroll"))
            publishScrollStates(model.repo)
            return 0
        }
        val peerType = prev.peerType ?: "user"
        val peerId = chatId.toLongOrNull() ?: return 0
        val vault = model.vault(prev.vaultId)
        val live = TelegramLiveChat(
            chat = TelegramChat(chatId, vault?.name ?: "Telegram chat", "personal_chat", emptyList()),
            peerType = peerType,
            peerId = peerId,
            accessHash = prev.accessHash ?: 0L,
            lastAt = null,
            preview = "",
            unread = 0,
        )
        return linkChat(model, live, "all").second
    }

    /** Loads the next page of 50 earlier messages for an `As I scroll` space. */
    fun askForEarlier(model: AppModel, vaultId: String) {
        val c = client ?: return
        val u = currentUser ?: return
        if (vaultId in loadingEarlier) return
        model.scope.launch {
            val link = TelegramLocalLinks.all(model.repo).values.firstOrNull { it.vaultId == vaultId && it.mode == "scroll" && !it.complete }
                ?: return@launch
            val vault = model.vault(vaultId)?.takeIf { !it.isWithheld } ?: return@launch
            val peerId = link.chatId.toLongOrNull() ?: return@launch
            val peerType = link.peerType ?: "user"
            loadingEarlier.add(vaultId)
            publishScrollStates(model.repo)
            try {
                val page = c.getHistory(
                    model.scope, peerType, peerId, link.accessHash ?: 0L,
                    limit = TelegramImport.SCROLL_PAGE, offsetId = (link.oldestId ?: 0L).toInt(),
                )
                saveLiveBatch(
                    model, c, u,
                    TelegramChat(link.chatId, vault.name, "personal_chat", emptyList()),
                    peerType, peerId, link.accessHash ?: 0L, vault,
                    page.messages, page.peers, later = true, auto = true,
                )
                val minId = page.messages.mapNotNull { it.int("id")?.toLong() }.minOrNull()
                val nextOldest = minId?.let { m -> link.oldestId?.let { minOf(it, m) } ?: m } ?: link.oldestId
                TelegramLocalLinks.put(model.repo, link.copy(oldestId = nextOldest, complete = page.messages.size < TelegramImport.SCROLL_PAGE))
            } catch (_: Exception) {
                // Retry on next scroll
            } finally {
                loadingEarlier.remove(vaultId)
                publishScrollStates(model.repo)
            }
        }
    }

    private fun peerObj(peerType: String, peerId: Long): TlObject = when (peerType) {
        "chat" -> TlObject("peerChat", mapOf("chat_id" to peerId))
        "channel" -> TlObject("peerChannel", mapOf("channel_id" to peerId))
        else -> TlObject("peerUser", mapOf("user_id" to peerId))
    }

    private suspend fun saveLiveBatch(
        model: AppModel,
        c: TelegramMtProtoClient,
        user: TelegramLiveUser,
        chat: TelegramChat,
        peerType: String,
        peerId: Long,
        accessHash: Long,
        vault: Vault,
        tlMsgs: List<TlObject>,
        peers: TelegramLiveMapper.PeerNames,
        later: Boolean,
        auto: Boolean,
        onProgress: ((TelegramLinkProgress) -> Unit)? = null,
    ): Int {
        val ctx = appContext ?: return 0
        val chatPeer = peerObj(peerType, peerId)
        val raws = mutableListOf<JsonObject>()
        val files = LinkedHashMap<String, suspend () -> ByteArray?>()
        val albums = mutableMapOf<Long, String>()
        for (m in tlMsgs) {
            val (raw, ref) = TelegramLiveMapper.exportMessage(m, chatPeer, user.id, peers) ?: continue
            raws.add(raw)
            if (ref != null) files[ref.path] = { c.downloadFile(model.scope, ref) }
            val mid = m.int("id")?.toLong()
            val gid = m.long("grouped_id")
            if (mid != null && gid != null) albums[mid] = "telegram-${chat.id}-$gid"
        }
        val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(model.accountId, "You")
        val msgs = TelegramImport.messages(chat.copy(messages = raws), "user${user.id}", account)
        val saving = TelegramStorage.Saving(
            model = model,
            vaultId = vault.id,
            chatId = chat.id,
            files = files,
            known = msgs.associateBy { it.id },
            auto = auto,
            missingNote = "over 100 MB, in Telegram",
            later = later,
            sentCard = { msgId -> sentCardFor(model, vault.id, chat.id, msgId) },
        )
        var saved = 0
        var done = 0
        val coming = mutableListOf<Long>()
        for (m in msgs) {
            if (++done % 10 == 0) onProgress?.invoke(TelegramLinkProgress("saving", done, msgs.size))
            val outcome = runCatching {
                TelegramStorage.saveMessage(ctx, saving, m) { one ->
                    albums[one.id] ?: one.album?.let { "telegram-${chat.id}-$it" }
                }
            }.getOrNull() ?: continue
            if (outcome != TelegramStorage.SaveOutcome.Had) saved++
            if (outcome == TelegramStorage.SaveOutcome.SavedLater) coming.add(m.id)
            if (m.pins != null && outcome != TelegramStorage.SaveOutcome.Had) {
                runCatching { TelegramStorage.savePin(saving, m.pins!!, m.at) }
            }
            if (outcome == TelegramStorage.SaveOutcome.SavedFile && saved % 10 == 0) {
                Attachments.upload(model)
            }
        }
        if (later && coming.isNotEmpty()) {
            updateComing(model.repo) { map ->
                val existing = map[chat.id]?.ids.orEmpty()
                val merged = (existing + coming).distinct().sortedDescending()
                map[chat.id] = StoredComingEntry(peerType, peerId, accessHash, chat.name, vault.id, merged)
            }
            wakeFiles()
        }
        if (saved > 0) {
            model.refresh()
            model.scope.launch { Attachments.upload(model) }
            model.sync?.schedule(model.scope, 0)
        }
        return saved
    }

    private fun sentCardFor(model: AppModel, vaultId: String, chatId: String, msgId: Long): String? {
        val key = "$vaultId:$chatId:$msgId"
        justSent[key]?.let { return it }
        return model.index.byId.values.firstOrNull {
            it.vaultId == vaultId && it.telegram?.chat == chatId && it.telegram?.id == msgId
        }?.id
    }

    private fun startFollowing(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        followJob?.cancel()
        fillFilesJob?.cancel()
        writeBackJob?.cancel()

        c.onUpdate = { tl ->
            model.scope.launch { handleUpdate(model, c, user, tl) }
        }

        // 1. Catch-up sync on open for all linked chats
        followJob = model.scope.launch {
            publishScrollStates(model.repo)
            updateComing(model.repo) {} // populate comingCounts
            val links = TelegramLocalLinks.all(model.repo)
            for (link in links.values) {
                if (!isActive) break
                val vault = model.vault(link.vaultId)?.takeIf { !it.isWithheld } ?: continue
                val peerId = link.chatId.toLongOrNull() ?: continue
                val peerType = link.peerType ?: "user"
                runCatching {
                    val page = c.getHistory(model.scope, peerType, peerId, link.accessHash ?: 0L, limit = 100, minId = (link.newestId ?: 0L).toInt())
                    if (page.messages.isNotEmpty()) {
                        saveLiveBatch(
                            model, c, user,
                            TelegramChat(link.chatId, vault.name, "personal_chat", emptyList()),
                            peerType, peerId, link.accessHash ?: 0L, vault,
                            page.messages, page.peers, later = true, auto = true,
                        )
                        val maxId = page.messages.mapNotNull { it.int("id")?.toLong() }.maxOrNull() ?: 0L
                        if (maxId > (link.newestId ?: 0L)) {
                            TelegramLocalLinks.put(model.repo, link.copy(newestId = maxId))
                        }
                    }
                }
            }
        }

        // 2. Background coming-media downloader (4 concurrent workers, on-screen first)
        fillFilesJob = model.scope.launch {
            val busy = mutableSetOf<String>()
            val busyLock = Mutex()
            coroutineScope {
                repeat(TelegramFileOrder.DOWNLOADS_AT_ONCE) {
                    launch {
                        while (isActive) {
                            val stored = comingLock.withLock { readComing(model.repo) }
                            val queues = stored.mapValues { (cid, e) ->
                                ComingChatQueue(cid, e.peerType, e.peerId, e.accessHash, e.name, e.vaultId, e.ids)
                            }
                            val pick = busyLock.withLock {
                                val next = TelegramFileOrder.nextFiles(queues, want, System.currentTimeMillis(), busy)
                                if (next != null) busy.add(TelegramFileOrder.fileKey(next.chatId, next.ids.first()))
                                next
                            }
                            if (pick == null) {
                                val w = wakeFilesDeferred
                                try {
                                    kotlinx.coroutines.withTimeoutOrNull(60_000) { w.await() }
                                } catch (_: CancellationException) {
                                    break
                                }
                                continue
                            }
                            val msgId = pick.ids.first()
                            val key = TelegramFileOrder.fileKey(pick.chatId, msgId)
                            try {
                                val entry = stored[pick.chatId]
                                val vault = entry?.let { model.vault(it.vaultId) }?.takeIf { !it.isWithheld }
                                val ctx = appContext
                                if (entry != null && vault != null && ctx != null) {
                                    val page = c.getMessages(model.scope, entry.peerType, entry.peerId, entry.accessHash, listOf(msgId.toInt()))
                                    val tlMsg = page.messages.firstOrNull { it.int("id")?.toLong() == msgId }
                                    if (tlMsg != null) {
                                        val chatPeer = peerObj(entry.peerType, entry.peerId)
                                        val mapped = TelegramLiveMapper.exportMessage(tlMsg, chatPeer, user.id, page.peers)
                                        if (mapped != null) {
                                            val (raw, ref) = mapped
                                            val files = if (ref != null) mapOf<String, suspend () -> ByteArray?>(ref.path to { c.downloadFile(model.scope, ref) }) else emptyMap()
                                            val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(model.accountId, "You")
                                            val tgMsgs = TelegramImport.messages(TelegramChat(pick.chatId, entry.name, "personal_chat", listOf(raw)), "user${user.id}", account)
                                            val saving = TelegramStorage.Saving(model, vault.id, pick.chatId, files, emptyMap(), auto = true)
                                            val gid = tlMsg.long("grouped_id")
                                            for (m in tgMsgs) {
                                                if (TelegramStorage.fillFile(ctx, saving, m) { gid?.let { "telegram-${pick.chatId}-$it" } }) {
                                                    model.refresh()
                                                    model.scope.launch { Attachments.upload(model) }
                                                    model.sync?.schedule(model.scope, 0)
                                                }
                                            }
                                        }
                                    }
                                }
                                updateComing(model.repo) { map ->
                                    map[pick.chatId]?.let { cur -> map[pick.chatId] = cur.copy(ids = cur.ids.filterNot { it == msgId }) }
                                }
                            } catch (_: CancellationException) {
                                break
                            } catch (_: Exception) {
                                delay(15_000)
                            } finally {
                                busyLock.withLock { busy.remove(key) }
                            }
                        }
                    }
                }
            }
        }

        // 3. Write-back loop (new messages, edits, reactions, Delete for everyone)
        writeBackJob = model.scope.launch {
            while (isActive) {
                val nextDelay = runCatching { writeBackPass(model, c, user) }.getOrDefault(30_000L)
                val w = wakeWriteDeferred
                try {
                    kotlinx.coroutines.withTimeoutOrNull(nextDelay.coerceIn(300L, 30_000L)) { w.await() }
                } catch (_: CancellationException) {
                    break
                }
            }
        }
    }

    private suspend fun handleUpdate(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser, tl: TlObject) {
        val list = when (tl.name) {
            "updates", "updatesCombined" -> tl.objList("updates")
            "updateShort" -> listOfNotNull(tl.obj("update"))
            else -> emptyList()
        }
        val users = tl.objList("users").associate { u ->
            val id = u.long("id") ?: 0L
            val name = listOfNotNull(u.str("first_name"), u.str("last_name")).filter { it.isNotBlank() }.joinToString(" ").ifEmpty { "Deleted Account" }
            id to name
        }
        val chats = tl.objList("chats").associate { ch -> (ch.long("id") ?: 0L) to (ch.str("title") ?: "Group") }
        val peers = TelegramLiveMapper.PeerNames(users, chats)
        val links = TelegramLocalLinks.all(model.repo)

        for (u in list) {
            when (u.name) {
                "updateNewMessage", "updateNewChannelMessage" -> {
                    val m = u.obj("message") ?: continue
                    val peer = m.obj("peer_id") ?: continue
                    val cid = peerChatId(peer) ?: continue
                    val link = links[cid] ?: continue
                    val vault = model.vault(link.vaultId)?.takeIf { !it.isWithheld } ?: continue
                    val pid = cid.toLongOrNull() ?: continue
                    saveLiveBatch(
                        model, c, user,
                        TelegramChat(cid, vault.name, "personal_chat", emptyList()),
                        link.peerType ?: "user", pid, link.accessHash ?: 0L, vault,
                        listOf(m), peers, later = false, auto = true,
                    )
                    val mid = m.int("id")?.toLong() ?: 0L
                    if (mid > (link.newestId ?: 0L)) TelegramLocalLinks.put(model.repo, link.copy(newestId = mid))
                }
                "updateEditMessage", "updateEditChannelMessage" -> {
                    val m = u.obj("message") ?: continue
                    applyLiveEdit(model, user, m, peers, links)
                }
                "updateMessageReactions" -> {
                    val peer = u.obj("peer") ?: continue
                    val msgId = u.int("msg_id") ?: continue
                    val cid = peerChatId(peer) ?: continue
                    val link = links[cid] ?: continue
                    val pid = cid.toLongOrNull() ?: continue
                    runCatching {
                        val page = c.getMessages(model.scope, link.peerType ?: "user", pid, link.accessHash ?: 0L, listOf(msgId))
                        page.messages.firstOrNull()?.let { applyLiveEdit(model, user, it, page.peers, links) }
                    }
                }
                "updateDeleteMessages", "updateDeleteChannelMessages" -> {
                    val chanId = u.long("channel_id")
                    val ids = u.intList("messages")
                    val targets = if (chanId != null) links.values.filter { it.chatId == chanId.toString() }
                    else links.values.filter { it.peerType != "channel" }
                    for (link in targets) {
                        for (mid in ids) {
                            val cardId = sentCardFor(model, link.vaultId, link.chatId, mid.toLong())
                                ?: TelegramImport.cardId(link.vaultId, link.chatId, mid.toLong())
                            if (model.repo.isKept(cardId)) {
                                model.repo.update(cardId, auto = true) { it.copy(deleted = true) }
                            }
                        }
                    }
                    model.refresh()
                }
            }
        }
    }

    private fun peerChatId(peer: TlObject): String? = when (peer.name) {
        "peerUser" -> peer.long("user_id")?.toString()
        "peerChat" -> peer.long("chat_id")?.toString()
        "peerChannel" -> peer.long("channel_id")?.toString()
        else -> null
    }

    private suspend fun applyLiveEdit(model: AppModel, user: TelegramLiveUser, m: TlObject, peers: TelegramLiveMapper.PeerNames, links: Map<String, TelegramLocalLink>) {
        val peer = m.obj("peer_id") ?: return
        val cid = peerChatId(peer) ?: return
        val link = links[cid] ?: return
        val vault = model.vault(link.vaultId)?.takeIf { !it.isWithheld } ?: return
        val mid = m.int("id")?.toLong() ?: return
        val mapped = TelegramLiveMapper.exportMessage(m, peer, user.id, peers) ?: return
        val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(model.accountId, "You")
        val edited = TelegramImport.messages(TelegramChat(cid, vault.name, "personal_chat", listOf(mapped.first)), "user${user.id}", account).firstOrNull() ?: return
        val cardId = sentCardFor(model, vault.id, cid, mid) ?: TelegramImport.cardId(vault.id, cid, mid)
        model.repo.rewrite(cardId) { card ->
            if (card.type != CardType.note) return@rewrite card
            val existing = card.content["content"].arr?.mapNotNull { it as? JsonObject } ?: emptyList()
            val mediaNodes = existing.filter { it["type"].str == "photo" || it["type"].str == "file" }
            val standIns = if (mediaNodes.isEmpty()) existing.filter { n ->
                n["type"].str == "paragraph" && TelegramToText.STAND_IN.matches(n["content"].arr?.mapNotNull { it["text"].str }?.joinToString("") ?: "")
            } else emptyList()
            val nextContent = when {
                mediaNodes.isNotEmpty() -> mediaNodes + edited.content
                standIns.isNotEmpty() -> edited.content + standIns
                edited.content.isNotEmpty() -> edited.content
                existing.isNotEmpty() -> existing
                else -> listOf(jobj("type" to j("paragraph")))
            }
            var next = card.withContent(jobj("type" to j("doc"), "content" to jarr(nextContent)))
            next = next.with("editedAt", edited.editedAt?.let(::j))
            next = next.withReactions(edited.reactions ?: emptyMap())
            next
        }
        model.refresh()
    }

    private fun cardHasMedia(card: Card): Boolean =
        card.media != null || (listOf(card.content) + card.turnPages).any { Doc.photoIds(it).isNotEmpty() || Doc.fileIds(it).isNotEmpty() }

    private suspend fun writeBackPass(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser): Long {
        val links = TelegramLocalLinks.all(model.repo)
        if (links.isEmpty()) return 30_000L
        val byVault = links.values.associateBy { it.vaultId }
        val known = (model.repo.metaString(TG_KNOWN_KEY)?.let { runCatching { json.decodeFromString(knownSer, it) }.getOrNull() } ?: emptyMap()).toMutableMap()
        val unsent = (model.repo.metaString(TG_UNSENT_KEY)?.let { runCatching { json.decodeFromString(stringMapSer, it) }.getOrNull() } ?: emptyMap()).toMutableMap()
        val deleting = (model.repo.metaString(TG_DELETING_KEY)?.let { runCatching { json.decodeFromString(longMapSer, it) }.getOrNull() } ?: emptyMap()).toMutableMap()

        var knownDirty = false
        var unsentDirty = false
        var deletingDirty = false
        var soonest = 30_000L
        val now = System.currentTimeMillis()
        val allCards = model.index.byId

        for (card in allCards.values) {
            val link = byVault[card.vaultId] ?: continue
            if (!card.isEntry || card.isService || card.template) continue
            val peerId = link.chatId.toLongOrNull() ?: continue
            val peerType = link.peerType ?: "user"
            val accessHash = link.accessHash ?: 0L
            val mine = card.author?.id == model.accountId || card.author == null
            val wait = retryAt[card.id]
            if (wait != null && wait > now) {
                soonest = minOf(soonest, wait - now)
                continue
            }

            // 1. Delete for everyone
            val delAt = deleting[card.id]
            if (delAt != null) {
                val tg = card.telegram
                if (!card.deleted || tg == null) {
                    deleting.remove(card.id)
                    deletingDirty = true
                    continue
                }
                val left = delAt + TG_DELETE_GRACE_MS - now
                if (left > 0) {
                    soonest = minOf(soonest, left)
                    continue
                }
                try {
                    c.deleteMessages(model.scope, peerType, peerId, accessHash, listOf(tg.id.toInt()), revoke = true)
                    deleting.remove(card.id)
                    deletingDirty = true
                } catch (e: Exception) {
                    if (isRetryableRpc(e)) {
                        retryAt[card.id] = now + 30_000L
                    } else {
                        deleting.remove(card.id)
                        deletingDirty = true
                        model.say(describeRpcError(e))
                    }
                }
                continue
            }
            if (card.deleted) continue

            // 2. New entry written here since linking
            val tg = card.telegram
            if (tg == null) {
                if (!mine || card.id in unsent) continue
                val words = TelegramToText.fromCard(card)
                val hasMedia = cardHasMedia(card)
                if (words.text.isEmpty() && !hasMedia) continue
                if (hasMedia) {
                    unsent[card.id] = "media"
                    unsentDirty = true
                    model.say("Photos and files aren’t sent to Telegram yet: that one stays here for now. Words alone are sent.")
                    continue
                }
                val left = card.updatedAt + TG_SETTLE_NEW_MS - now
                if (left > 0) {
                    soonest = minOf(soonest, left)
                    continue
                }
                val replyTarget = card.replyTo?.id?.let { allCards[it] }
                val replyMsgId = replyTarget?.telegram?.takeIf { it.chat == link.chatId }?.id?.toInt()
                try {
                    val sentId = c.sendMessage(model.scope, peerType, peerId, accessHash, words, replyMsgId, TelegramToText.randomIdLong(card.id))
                    if (sentId != null) {
                        justSent["${card.vaultId}:${link.chatId}:$sentId"] = card.id
                        model.repo.rewrite(card.id) { cur -> if (cur.telegram == null) cur.withTelegram(TelegramSource(link.chatId, sentId)) else cur }
                        known[card.id] = KnownSentState(TelegramToText.textKey(words), "")
                        knownDirty = true
                        model.refresh()
                    }
                } catch (e: Exception) {
                    if (isRetryableRpc(e)) {
                        retryAt[card.id] = now + 30_000L
                    } else {
                        unsent[card.id] = (e as? TelegramRpcException)?.rpcMessage ?: "refused"
                        unsentDirty = true
                        model.say("Not sent to Telegram. ${describeRpcError(e)}")
                    }
                }
                continue
            }

            // 3. Existing Telegram message: edits & reactions
            if (tg.chat != link.chatId) continue
            val words = TelegramToText.fromCard(card)
            val reacted = TelegramToText.myReactions(card.reactions, model.accountId)
            val currentState = KnownSentState(TelegramToText.textKey(words), reacted.joinToString(" "))
            val prevState = known[card.id]
            if (prevState == null) {
                known[card.id] = currentState
                knownDirty = true
                continue
            }
            if (prevState == currentState) continue
            val left = card.updatedAt + TG_SETTLE_EDIT_MS - now
            if (left > 0) {
                soonest = minOf(soonest, left)
                continue
            }
            if (prevState.t != currentState.t) {
                if (mine && words.text.isNotEmpty()) {
                    try {
                        c.editMessage(model.scope, peerType, peerId, accessHash, tg.id.toInt(), words)
                    } catch (e: Exception) {
                        if (isRetryableRpc(e)) {
                            retryAt[card.id] = now + 30_000L
                            continue
                        }
                        if ((e as? TelegramRpcException)?.rpcMessage != "MESSAGE_NOT_MODIFIED") {
                            model.say("Not changed in Telegram. ${describeRpcError(e)}")
                        }
                    }
                }
                known[card.id] = prevState.copy(t = currentState.t)
                knownDirty = true
            }
            if (prevState.r != currentState.r) {
                try {
                    c.sendReaction(model.scope, peerType, peerId, accessHash, tg.id.toInt(), reacted)
                    known[card.id] = (known[card.id] ?: currentState).copy(r = currentState.r)
                    knownDirty = true
                } catch (e: Exception) {
                    if (isRetryableRpc(e)) {
                        retryAt[card.id] = now + 30_000L
                        continue
                    }
                    model.say(describeRpcError(e))
                    known[card.id] = (known[card.id] ?: currentState).copy(r = currentState.r)
                    knownDirty = true
                }
            }
        }

        if (knownDirty) model.repo.setMetaString(TG_KNOWN_KEY, json.encodeToString(knownSer, known))
        if (unsentDirty) model.repo.setMetaString(TG_UNSENT_KEY, json.encodeToString(stringMapSer, unsent))
        if (deletingDirty) model.repo.setMetaString(TG_DELETING_KEY, json.encodeToString(longMapSer, deleting))
        return soonest
    }

    private fun isRetryableRpc(e: Exception): Boolean {
        val code = (e as? TelegramRpcException)?.rpcMessage ?: return true
        return code.startsWith("FLOOD_WAIT") || code == "RANDOM_ID_DUPLICATE"
    }

    fun describeRpcError(e: Throwable): String {
        val code = (e as? TelegramRpcException)?.rpcMessage ?: return e.message ?: "Telegram didn’t answer as expected. Try again."
        Regex("""^FLOOD_WAIT_(\d+)$""").find(code)?.let { m ->
            val mins = ((m.groupValues[1].toIntOrNull() ?: 60) + 59) / 60
            return "Telegram asks to wait ${if (mins <= 1) "a minute" else "$mins minutes"} before trying again."
        }
        return when (code) {
            "PHONE_NUMBER_INVALID" -> "That isn’t a phone number Telegram knows. Put it with its country code, like +44 7700 900123."
            "PHONE_NUMBER_BANNED" -> "Telegram has banned this phone number."
            "PHONE_CODE_INVALID" -> "That code isn’t right. Check the one Telegram sent and try again."
            "PHONE_CODE_EXPIRED" -> "That code has expired. Go back and send a new one."
            "PASSWORD_HASH_INVALID" -> "That isn’t your Telegram password."
            "AUTH_TOKEN_EXPIRED" -> "The code timed out. A new one is showing."
            "CHAT_WRITE_FORBIDDEN", "CHAT_SEND_PLAIN_FORBIDDEN", "CHAT_RESTRICTED" -> "Telegram doesn’t let you write in this chat."
            "USER_IS_BLOCKED", "YOU_BLOCKED_USER" -> "Telegram can’t send it: one of you has blocked the other."
            "MESSAGE_TOO_LONG" -> "It’s longer than Telegram takes (4,096 characters)."
            "MESSAGE_EDIT_TIME_EXPIRED" -> "Telegram no longer lets this message be edited."
            "MESSAGE_AUTHOR_REQUIRED" -> "Only who wrote it can change it in Telegram."
            "MESSAGE_DELETE_FORBIDDEN" -> "Telegram doesn’t let this message be deleted for everyone."
            "REACTION_INVALID", "REACTIONS_TOO_MANY" -> "Telegram doesn’t take that reaction here."
            else -> "Telegram said: $code"
        }
    }
}

// ---------------------------------------------------------------------------
// Connect Telegram Dialog (port of src/ui/TelegramConnect.tsx)
// ---------------------------------------------------------------------------

private enum class TgConnectStage { Checking, Qr, Phone, Code, Password, Chats, Linking }

@Composable
private fun QrCodeCanvas(text: String, modifier: Modifier = Modifier) {
    val matrix = remember(text) {
        runCatching {
            val hints = mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 2)
            QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints)
        }.getOrNull()
    }
    if (matrix == null) {
        Box(modifier.background(Color.White, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp)
        }
        return
    }
    Canvas(modifier.background(Color.White, RoundedCornerShape(10.dp))) {
        val w = matrix.width
        val h = matrix.height
        val cellW = size.width / w
        val cellH = size.height / h
        for (y in 0 until h) {
            for (x in 0 until w) {
                if (matrix.get(x, y)) {
                    drawRect(Color.Black, Offset(x * cellW, y * cellH), Size(cellW + 0.5f, cellH + 0.5f))
                }
            }
        }
    }
}

private fun tgWhen(at: Long?): String {
    if (at == null) return ""
    val cal = Calendar.getInstance().apply { timeInMillis = at }
    val now = Calendar.getInstance()
    return if (cal.get(Calendar.YEAR) == now.get(Calendar.YEAR) && cal.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)) {
        DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(at))
    } else {
        DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(at))
    }
}

@Composable
fun TelegramConnectDialog(onClose: () -> Unit) {
    val model = LocalModel.current
    val hasKeys = TelegramLiveService.hasKeys

    var stage by remember { mutableStateOf(TgConnectStage.Checking) }
    var problem by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var qrUrl by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var codeHash by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var hint by remember { mutableStateOf("") }
    var me by remember { mutableStateOf(TelegramLiveService.currentUser) }
    var chats by remember { mutableStateOf<List<TelegramLiveChat>?>(null) }
    var linked by remember { mutableStateOf<Map<String, TelegramLocalLink>>(emptyMap()) }
    var picked by remember { mutableStateOf<Set<String>>(emptySet()) }
    var mode by remember { mutableStateOf("all") }
    var query by remember { mutableStateOf("") }
    var byName by remember { mutableStateOf(false) }
    var kind by remember { mutableStateOf(TelegramChatKind.All) }
    var linkChatName by remember { mutableStateOf("") }
    var linkIdx by remember { mutableIntStateOf(0) }
    var linkTotal by remember { mutableIntStateOf(0) }
    var linkProg by remember { mutableStateOf<TelegramLinkProgress?>(null) }
    var qrJob by remember { mutableStateOf<Job?>(null) }
    var linkJob by remember { mutableStateOf<Job?>(null) }

    fun cancelJobs() {
        qrJob?.cancel()
        qrJob = null
    }

    fun closeSafe() {
        if (stage == TgConnectStage.Linking) {
            linkJob?.cancel()
            stage = TgConnectStage.Chats
            return
        }
        cancelJobs()
        onClose()
    }

    DisposableEffect(Unit) { onDispose { cancelJobs() } }

    fun loadChats(who: TelegramLiveUser) {
        chats = null
        model.scope.launch {
            try {
                val c = TelegramLiveService.ensureClient(model)
                chats = c.getDialogs(model.scope, who.id)
                linked = TelegramLocalLinks.all(model.repo)
            } catch (e: Exception) {
                problem = TelegramLiveService.describeRpcError(e)
                chats = emptyList()
            }
        }
    }

    fun startQr() {
        cancelJobs()
        stage = TgConnectStage.Qr
        qrUrl = ""
        problem = ""
        val c = TelegramLiveService.ensureClient(model)
        qrJob = model.scope.launch {
            try {
                c.connect(model.scope)
                while (isActive) {
                    val res = c.exportLoginToken(model.scope)
                    when (res.name) {
                        "auth.loginToken" -> {
                            val token = res.bytes("token") ?: break
                            val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(token)
                            qrUrl = "tg://login?token=$b64"
                            val expires = res.int("expires")?.toLong() ?: (System.currentTimeMillis() / 1000L + 25L)
                            val waitMs = ((expires - System.currentTimeMillis() / 1000L).coerceIn(3L, 25L)) * 1000L
                            delay(minOf(waitMs, 3_000L))
                        }
                        "auth.loginTokenMigrateTo" -> {
                            val dc = res.int("dc_id") ?: 2
                            val tok = res.bytes("token") ?: break
                            val migrated = c.importLoginToken(model.scope, dc, tok)
                            if (migrated.name == "auth.loginTokenSuccess") {
                                val who = c.getSelf(model.scope)
                                if (who != null) {
                                    me = who
                                    TelegramLiveService.onSignedIn(model, c, who)
                                    stage = TgConnectStage.Chats
                                    loadChats(who)
                                }
                                break
                            }
                        }
                        "auth.loginTokenSuccess" -> {
                            val who = c.getSelf(model.scope)
                            if (who != null) {
                                me = who
                                TelegramLiveService.onSignedIn(model, c, who)
                                stage = TgConnectStage.Chats
                                loadChats(who)
                            }
                            break
                        }
                        else -> break
                    }
                }
            } catch (e: TelegramRpcException) {
                if (e.rpcMessage == "SESSION_PASSWORD_NEEDED") {
                    hint = runCatching { c.getPassword(model.scope).str("hint") }.getOrNull().orEmpty()
                    stage = TgConnectStage.Password
                } else if (isActive) {
                    problem = TelegramLiveService.describeRpcError(e)
                }
            } catch (e: Exception) {
                if (isActive && e !is CancellationException) {
                    problem = TelegramLiveService.describeRpcError(e)
                }
            }
        }
    }

    LaunchedEffect(hasKeys) {
        if (!hasKeys) return@LaunchedEffect
        val existing = TelegramLiveService.currentUser
        if (existing != null) {
            me = existing
            stage = TgConnectStage.Chats
            loadChats(existing)
            return@LaunchedEffect
        }
        try {
            val c = TelegramLiveService.ensureClient(model)
            TelegramLiveService.loadSession(model.repo)?.let { c.loadSession(it) }
            val who = runCatching { c.getSelf(model.scope) }.getOrNull()
            if (who != null) {
                me = who
                TelegramLiveService.onSignedIn(model, c, who)
                stage = TgConnectStage.Chats
                loadChats(who)
            } else {
                startQr()
            }
        } catch (e: Exception) {
            problem = TelegramLiveService.describeRpcError(e)
            stage = TgConnectStage.Qr
        }
    }

    val allChats = chats.orEmpty()
    val tabs = remember(allChats) { TelegramImport.chatKindTabs(allChats.map { it.chat.type }) }
    val inTab = if (tabs.any { it.kind == kind }) kind else TelegramChatKind.All
    val shown = remember(allChats, inTab, query, byName) {
        TelegramImport.sortChats(
            allChats.filter { (inTab == TelegramChatKind.All || TelegramImport.chatKind(it.chat.type) == inTab) && TelegramImport.chatMatches(it.chat.name, query) },
            byName = byName,
            name = { it.chat.name },
            latest = { it.lastAt ?: 0L },
        )
    }
    val shownUnlinked = shown.filter { TelegramImport.canBringIn(it.chat.type) && it.chat.id !in linked }
    val allPicked = shownUnlinked.isNotEmpty() && shownUnlinked.all { it.chat.id in picked }

    Dialog(onDismissRequest = ::closeSafe, properties = DialogProperties(usePlatformDefaultWidth = false)) {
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
                Text(if (me != null) "Telegram" else "Connect Telegram", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = Theme.text)
                IconButton(onClick = ::closeSafe) { Icon(Icons.Outlined.Close, "Close", tint = Theme.muted) }
            }

            if (!hasKeys) {
                Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        "This copy of the app was built without a Telegram app’s keys, so it can’t connect to Telegram. Import from Telegram Desktop’s export still works.",
                        fontSize = 14.sp,
                        color = Theme.muted,
                    )
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        Button(onClick = onClose) { Text("Close") }
                    }
                }
            } else when (stage) {
                TgConnectStage.Checking -> Row(
                    Modifier.padding(horizontal = 18.dp, vertical = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    Text(problem.ifEmpty { "Connecting to Telegram…" }, fontSize = 14.sp, color = Theme.text)
                }

                TgConnectStage.Qr -> Column(
                    Modifier.padding(horizontal = 18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (qrUrl.isNotEmpty()) {
                        QrCodeCanvas(qrUrl, Modifier.size(196.dp).aspectRatio(1f))
                    } else {
                        Box(Modifier.size(196.dp).background(Theme.sunken, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp)
                        }
                    }
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("1. Open Telegram on your phone.", fontSize = 13.sp, color = Theme.text)
                        Text("2. Go to Settings → Devices → Link Desktop Device.", fontSize = 13.sp, color = Theme.text)
                        Text("3. Point your phone at this code.", fontSize = 13.sp, color = Theme.text)
                    }
                    if (problem.isNotEmpty()) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(problem, Modifier.weight(1f), fontSize = 13.sp, color = Theme.alert)
                            TextButton(onClick = ::startQr) { Text("Try again") }
                        }
                    }
                    Text(
                        "This device signs in to Telegram itself, as Telegram’s own apps do: your chats come straight from Telegram, never through this app’s server.",
                        fontSize = 12.sp,
                        color = Theme.muted,
                    )
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { cancelJobs(); problem = ""; stage = TgConnectStage.Phone }) {
                            Text("Sign in with phone number")
                        }
                    }
                }

                TgConnectStage.Phone -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = phone,
                        onValueChange = { phone = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("Your phone number") },
                        placeholder = { Text("+44 7700 900123") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
                    )
                    Text("With its country code. Telegram sends a code to your Telegram app on another device, or by text message.", fontSize = 12.sp, color = Theme.muted)
                    if (problem.isNotEmpty()) Text(problem, fontSize = 13.sp, color = Theme.alert)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(onClick = ::startQr) { Text("Use QR code") }
                        Button(
                            enabled = !busy && phone.isNotBlank(),
                            onClick = {
                                busy = true; problem = ""
                                model.scope.launch {
                                    try {
                                        val c = TelegramLiveService.ensureClient(model)
                                        val sent = c.sendCode(model.scope, phone.trim())
                                        val hash = sent.str("phone_code_hash")
                                        if (hash != null) {
                                            codeHash = hash
                                            code = ""
                                            stage = TgConnectStage.Code
                                        } else {
                                            val who = c.getSelf(model.scope)
                                            if (who != null) {
                                                me = who
                                                TelegramLiveService.onSignedIn(model, c, who)
                                                stage = TgConnectStage.Chats
                                                loadChats(who)
                                            }
                                        }
                                    } catch (e: Exception) {
                                        problem = TelegramLiveService.describeRpcError(e)
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                        ) { Text(if (busy) "Sending…" else "Next") }
                    }
                }

                TgConnectStage.Code -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it.filter(Char::isDigit).take(8) },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("Code") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                    Text("Enter the code Telegram sent for $phone.", fontSize = 12.sp, color = Theme.muted)
                    if (problem.isNotEmpty()) Text(problem, fontSize = 13.sp, color = Theme.alert)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(onClick = { problem = ""; stage = TgConnectStage.Phone }) { Text("Back") }
                        Button(
                            enabled = !busy && code.isNotBlank(),
                            onClick = {
                                busy = true; problem = ""
                                model.scope.launch {
                                    val c = TelegramLiveService.ensureClient(model)
                                    try {
                                        c.signIn(model.scope, phone.trim(), codeHash, code.trim())
                                        val who = c.getSelf(model.scope)
                                        if (who != null) {
                                            me = who
                                            TelegramLiveService.onSignedIn(model, c, who)
                                            stage = TgConnectStage.Chats
                                            loadChats(who)
                                        }
                                    } catch (e: TelegramRpcException) {
                                        if (e.rpcMessage == "SESSION_PASSWORD_NEEDED") {
                                            hint = runCatching { c.getPassword(model.scope).str("hint") }.getOrNull().orEmpty()
                                            password = ""
                                            stage = TgConnectStage.Password
                                        } else {
                                            problem = TelegramLiveService.describeRpcError(e)
                                        }
                                    } catch (e: Exception) {
                                        problem = TelegramLiveService.describeRpcError(e)
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                        ) { Text(if (busy) "Checking…" else "Sign in") }
                    }
                }

                TgConnectStage.Password -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("Your Telegram password") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                    )
                    Text(
                        "Your account has two-step verification: the password you set in Telegram, not a code." + (if (hint.isNotBlank()) " Hint: $hint" else ""),
                        fontSize = 12.sp,
                        color = Theme.muted,
                    )
                    if (problem.isNotEmpty()) Text(problem, fontSize = 13.sp, color = Theme.alert)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(onClick = ::startQr) { Text("Start again") }
                        Button(
                            enabled = !busy && password.isNotEmpty(),
                            onClick = {
                                busy = true; problem = ""
                                val entered = password
                                model.scope.launch {
                                    try {
                                        val c = TelegramLiveService.ensureClient(model)
                                        c.checkPassword(model.scope, entered)
                                        val who = c.getSelf(model.scope)
                                        if (who != null) {
                                            me = who
                                            TelegramLiveService.onSignedIn(model, c, who)
                                            stage = TgConnectStage.Chats
                                            loadChats(who)
                                        }
                                    } catch (e: Exception) {
                                        problem = TelegramLiveService.describeRpcError(e)
                                    } finally {
                                        password = ""
                                        busy = false
                                    }
                                }
                            },
                        ) { Text(if (busy) "Checking…" else "Sign in") }
                    }
                }

                TgConnectStage.Chats -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    me?.let { u ->
                        Text(
                            "Signed in as ${u.displayName}" + (u.phone?.let { " (+$it)" } ?: ""),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = Theme.text,
                        )
                    }
                    if (problem.isNotEmpty()) Text(problem, fontSize = 13.sp, color = Theme.alert)
                    if (chats == null) {
                        Row(Modifier.padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                            Text("Getting your chats…", fontSize = 14.sp, color = Theme.text)
                        }
                    } else {
                        if (tabs.isNotEmpty()) {
                            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                for (t in tabs) {
                                    val sel = t.kind == inTab
                                    Text(
                                        "${t.label} ${t.count}",
                                        Modifier
                                            .clip(RoundedCornerShape(999.dp))
                                            .background(if (sel) Theme.accent else Theme.sunken)
                                            .clickable { kind = t.kind }
                                            .padding(horizontal = 10.dp, vertical = 5.dp),
                                        color = if (sel) Theme.onAccent else Theme.text,
                                        fontSize = 12.sp,
                                    )
                                }
                            }
                        }
                        if (allChats.size >= TelegramImport.SEARCH_FROM) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                OutlinedTextField(
                                    value = query,
                                    onValueChange = { query = it },
                                    modifier = Modifier.weight(1f),
                                    singleLine = true,
                                    placeholder = { Text("Search chats…", fontSize = 13.sp) },
                                    leadingIcon = { Icon(Icons.Outlined.Search, null, Modifier.size(18.dp)) },
                                )
                                TextButton(onClick = { byName = !byName }) { Text(if (byName) "Name" else "Latest", fontSize = 12.sp) }
                            }
                        }
                        if (shownUnlinked.size > 1) {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    if (picked.isNotEmpty()) "${picked.size} selected" else "${shownUnlinked.size} not linked",
                                    Modifier.weight(1f), fontSize = 12.sp, color = Theme.muted,
                                )
                                TextButton(onClick = {
                                    picked = picked.toMutableSet().apply {
                                        for (c in shownUnlinked) if (allPicked) remove(c.chat.id) else add(c.chat.id)
                                    }
                                }) { Text(if (allPicked) "Select none" else "Select all", fontSize = 12.sp) }
                            }
                        }
                        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            items(shown, key = { it.chat.id }) { c ->
                                val link = linked[c.chat.id]
                                val can = TelegramImport.canBringIn(c.chat.type)
                                val space = model.vaults.firstOrNull { (link != null && it.id == link.vaultId) || it.chat?.telegram?.chat == c.chat.id }
                                val comingN = TelegramLiveService.comingCounts[c.chat.id] ?: 0
                                var modeMenu by remember(c.chat.id) { mutableStateOf(false) }

                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(10.dp))
                                        .border(1.dp, Theme.line, RoundedCornerShape(10.dp))
                                        .alpha(if (can) 1f else 0.55f)
                                        .clickable(enabled = can && link == null) {
                                            picked = if (c.chat.id in picked) picked - c.chat.id else picked + c.chat.id
                                        }
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        if (link != null) {
                                            Icon(Icons.Outlined.Check, "Linked", Modifier.padding(end = 8.dp).size(18.dp), tint = Theme.accent)
                                        } else {
                                            Checkbox(
                                                checked = can && c.chat.id in picked,
                                                enabled = can,
                                                onCheckedChange = { on -> picked = if (on) picked + c.chat.id else picked - c.chat.id },
                                            )
                                        }
                                        Column(Modifier.weight(1f)) {
                                            Text(c.chat.name, fontWeight = FontWeight.Medium, fontSize = 14.sp, color = Theme.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            val facts = buildList {
                                                if (link != null) add(if (link.mode == "scroll") (if (link.complete) "Linked · as you scroll, all in" else "Linked · as you scroll") else "Linked · everything")
                                                else if (c.preview.isNotEmpty()) add(c.preview)
                                                tgWhen(c.lastAt).takeIf { it.isNotEmpty() }?.let(::add)
                                                if (c.unread > 0) add("${c.unread} unread")
                                                if (comingN > 0) add("$comingN ${if (comingN == 1) "photo or file" else "photos and files"} to come")
                                                if (!can) add("${if (TelegramImport.chatKind(c.chat.type) == TelegramChatKind.Bots) "bots" else "channels"} come later")
                                            }.joinToString(" · ")
                                            if (facts.isNotEmpty()) Text(facts, fontSize = 12.sp, color = Theme.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                    if (link != null) {
                                        Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.End) {
                                            Box {
                                                TextButton(onClick = { modeMenu = true }) {
                                                    Text(if (link.mode == "scroll") "As I scroll" else "Everything", fontSize = 12.sp)
                                                }
                                                DropdownMenu(expanded = modeMenu, onDismissRequest = { modeMenu = false }) {
                                                    MenuCheck("Everything", link.mode != "scroll") {
                                                        modeMenu = false
                                                        model.scope.launch {
                                                            TelegramLiveService.setLinkMode(model, c.chat.id, "all")
                                                            linked = TelegramLocalLinks.all(model.repo)
                                                        }
                                                    }
                                                    MenuCheck("As I scroll", link.mode == "scroll") {
                                                        modeMenu = false
                                                        model.scope.launch {
                                                            TelegramLiveService.setLinkMode(model, c.chat.id, "scroll")
                                                            linked = TelegramLocalLinks.all(model.repo)
                                                        }
                                                    }
                                                }
                                            }
                                            if (space != null) {
                                                TextButton(onClick = { onClose(); model.page = Page.Journal(StreamFilter(vaultId = space.id)) }) { Text("Open", fontSize = 12.sp) }
                                            }
                                            TextButton(onClick = {
                                                model.scope.launch {
                                                    TelegramLocalLinks.unlinkHere(model.repo, c.chat.id)
                                                    linked = TelegramLocalLinks.all(model.repo)
                                                }
                                            }) { Text("Unlink", fontSize = 12.sp) }
                                        }
                                    }
                                }
                            }
                        }
                        if (picked.isNotEmpty()) {
                            var pickModeMenu by remember { mutableStateOf(false) }
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text("Bring in", fontSize = 13.sp, color = Theme.text)
                                Box {
                                    OutlinedButton(onClick = { pickModeMenu = true }) {
                                        Text(if (mode == "scroll") "As I scroll" else "Everything", fontSize = 12.sp)
                                    }
                                    DropdownMenu(expanded = pickModeMenu, onDismissRequest = { pickModeMenu = false }) {
                                        MenuCheck("Everything", mode == "all") { mode = "all"; pickModeMenu = false }
                                        MenuCheck("As I scroll", mode == "scroll") { mode = "scroll"; pickModeMenu = false }
                                    }
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        TextButton(
                            enabled = !busy,
                            onClick = {
                                busy = true
                                model.scope.launch {
                                    TelegramLiveService.signOut(model)
                                    busy = false
                                    onClose()
                                }
                            },
                        ) { Text("Sign out of Telegram", color = Theme.alert) }
                        Button(
                            enabled = picked.isNotEmpty(),
                            onClick = {
                                val chosen = allChats.filter { it.chat.id in picked }
                                if (chosen.isEmpty()) return@Button
                                stage = TgConnectStage.Linking
                                problem = ""
                                linkTotal = chosen.size
                                linkJob = model.scope.launch {
                                    var totalSaved = 0
                                    for ((i, item) in chosen.withIndex()) {
                                        if (!isActive) break
                                        linkIdx = i + 1
                                        linkChatName = item.chat.name
                                        linkProg = null
                                        try {
                                            val (_, saved) = TelegramLiveService.linkChat(model, item, mode) { linkProg = it }
                                            totalSaved += saved
                                        } catch (e: Exception) {
                                            problem = "${item.chat.name}: ${TelegramLiveService.describeRpcError(e)}"
                                        }
                                    }
                                    if (totalSaved > 0) model.say("Brought in $totalSaved ${if (totalSaved == 1) "message" else "messages"} from Telegram", undoable = totalSaved <= 500)
                                    picked = emptySet()
                                    linked = TelegramLocalLinks.all(model.repo)
                                    stage = TgConnectStage.Chats
                                }
                            },
                        ) { Text(if (picked.size == 1) "Link 1 chat" else if (picked.size > 1) "Link ${picked.size} chats" else "Link") }
                    }
                }

                TgConnectStage.Linking -> Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    val p = linkProg
                    Text(
                        when (p?.stage) {
                            "saving" -> "Bringing in ${p.done} of ${p.total} messages…"
                            "fetching" -> "Getting messages from Telegram… ${p.done} so far"
                            else -> "Getting messages from Telegram…"
                        },
                        fontSize = 14.sp,
                        color = Theme.text,
                    )
                    if (p?.stage == "saving" && p.total > 0) {
                        LinearProgressIndicator(progress = { (p.done.toFloat() / p.total.toFloat()).coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    Text(linkChatName + if (linkTotal > 1) " ($linkIdx of $linkTotal)" else "", fontSize = 12.sp, color = Theme.muted)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { linkJob?.cancel(); stage = TgConnectStage.Chats }) { Text("Stop") }
                    }
                }
            }
        }
    }
}
