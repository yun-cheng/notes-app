package dev.notesapp.app

import dev.notesapp.core.isWritableTarget

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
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
import androidx.compose.runtime.rememberCoroutineScope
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
import dev.notesapp.core.ExternalImporters
import dev.notesapp.core.FavoriteSticker
import dev.notesapp.core.LiveMediaRef
import dev.notesapp.core.Repository
import dev.notesapp.core.StickerFile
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
import dev.notesapp.core.TelegramSendRule
import dev.notesapp.core.TelegramSessionState
import dev.notesapp.core.TelegramSource
import dev.notesapp.core.TelegramText
import dev.notesapp.core.TelegramTimeoutException
import dev.notesapp.core.TelegramToText
import dev.notesapp.core.TlObject
import dev.notesapp.core.Vault
import dev.notesapp.core.arr
import dev.notesapp.core.bool
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.jstrings
import dev.notesapp.core.long
import dev.notesapp.core.obj
import dev.notesapp.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.DateFormat
import java.util.Base64
import java.util.Calendar
import java.util.Date

private const val TG_SESSION_KEY = "telegram:session"
private const val TG_SESSION_KS_PREFIX = "ks1:"
private const val TG_SESSION_KS_ALIAS = "dev.notesapp.notes.telegram"
private const val TG_COMING_KEY = "telegram:coming"
private const val TG_KNOWN_KEY = "telegram:known"
private const val TG_UNSENT_KEY = "telegram:unsent"
private const val TG_DELETING_KEY = "telegram:deleting"
private const val TG_DELETE_GRACE_MS = 5_000L
private const val TG_SETTLE_NEW_MS = 1_500L
private const val TG_SETTLE_EDIT_MS = 3_000L
private const val TG_WRITE_IDLE_MS = 30_000L
private const val TG_WRITE_RETRY_MS = 30_000L
private const val TG_WRITE_MIN_DELAY_MS = 300L
private const val TG_RECONNECT_INITIAL_MS = 5_000L
private const val TG_RECONNECT_MAX_MS = 60_000L
private const val TG_MEDIA_RETRY_DELAY_MS = 15_000L
private const val TG_MEDIA_IDLE_POLL_MS = 60_000L
private const val TG_DEVICE_ID_KEY = "telegram:deviceId"
private const val TG_LEASE_HEARTBEAT_MS = 25_000L
private const val TG_LEADER_WAIT_MS = 15_000L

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
private data class KnownSentState(
    @SerialName("t") val textKey: String,
    @SerialName("r") val reactionsKey: String,
)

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

    private var activeAccountId: String? = null
    var currentUser by mutableStateOf<TelegramLiveUser?>(null)
        private set
    var connecting by mutableStateOf(false)
        private set
    var hasSavedSession by mutableStateOf(false)
        private set
    var problem by mutableStateOf<String?>(null)
        private set
    private var savedAuthKeyBase64: String? = null
    /** Account ID known to have no persisted Telegram session, avoiding repeated SQLite reads on every `onResume()`. */
    private var noSessionAccountId: String? = null
    val scrollState = mutableStateMapOf<String, TelegramScrollStatus>()
    val comingCounts = mutableStateMapOf<String, Int>()
    /** Live Telegram presence, read receipts (`readOutboxMaxId`), and typing state per vault ID. */
    val presenceByVault = mutableStateMapOf<String, dev.notesapp.core.TelegramChatPresence>()
    /** Cached Telegram sticker packs & faved stickers loaded lazily when the sticker tray opens. */
    var stickerPacks by mutableStateOf<List<TelegramMtProtoClient.StickerSetSummary>>(emptyList())
        private set
    var favedStickers by mutableStateOf<List<TelegramMtProtoClient.TelegramStickerDoc>>(emptyList())
        private set
    val stickerPackDocs = mutableStateMapOf<Long, List<TelegramMtProtoClient.TelegramStickerDoc>>()
    var stickerPackDocsVersion by mutableIntStateOf(0)
        private set
    var stickerPacksLoaded by mutableStateOf(false)
        private set
    var loadingStickerPacks by mutableStateOf(false)
        private set
    var stickerPacksError by mutableStateOf<String?>(null)
        private set
    val loadingStickerPackIds = mutableStateMapOf<Long, Boolean>()
    val stickerPackErrors = mutableStateMapOf<Long, String>()
    private val stickerBytesCache = object : android.util.LruCache<String, ByteArray>(16 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ByteArray): Int = value.size
    }
    private val stickerFetchLock = Mutex()
    private val stickerFetchInFlight = mutableMapOf<String, CompletableDeferred<ByteArray?>>()
    private val stickerThumbGate = Semaphore(4)
    internal var onClearStickerThumbCache: (() -> Unit)? = null
    private val lastMarkedRead = mutableMapOf<String, Int>()
    private val knownUserNames = mutableMapOf<Long, String>()

    private var client: TelegramMtProtoClient? = null
    private var connectJob: Job? = null
    private var reconnectJob: Job? = null
    private var followJob: Job? = null
    private var updateJob: Job? = null
    private var writeBackJob: Job? = null
    private var fillFilesJob: Job? = null
    private var leaseJob: Job? = null
    @Volatile private var isUploadLeader = false
    private var activeDeviceId: String? = null
    private val comingLock = Mutex()
    private val writeStateLock = Mutex()
    private val loadingEarlier = mutableSetOf<String>()
    @Volatile private var want: TelegramFileOrder.Want? = null
    private val wakeFilesCh = Channel<Unit>(Channel.CONFLATED)
    private val wakeWriteCh = Channel<Unit>(Channel.CONFLATED)
    private var updateCh = Channel<TlObject>(Channel.UNLIMITED)
    private val justSent = java.util.concurrent.ConcurrentHashMap<String, String>() // vaultId:chatId:msgId -> cardId
    @Volatile private var writeBackRunning: CompletableDeferred<Unit> = CompletableDeferred(Unit)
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
        if (activeAccountId == model.accountId && (followJob?.isActive == true || connectJob?.isActive == true)) {
            boundModel = model
            return
        }
        stop()
        activeAccountId = model.accountId
        boundModel = model
        noSessionAccountId = null
        model.scope.launch { hydrateStickerCatalog(model) }
        if (!hasKeys) return
        startConnectLoop(model)
    }

    /**
     * Called when the Activity resumes (e.g. after tapping the "Notes is up to date" notification following an
     * `ACTION_MY_PACKAGE_REPLACED` background broadcast where Android may have frozen sockets/coroutines).
     * Immediately restarts reconnect with fresh backoff if a saved session isn't connected yet.
     */
    fun ensureConnected(model: AppModel) {
        if (!hasKeys || model.accountId.isEmpty()) return
        if (activeAccountId != model.accountId) {
            bindAccount(model)
            return
        }
        boundModel = model
        val user = currentUser
        val c = client
        if (user != null && c != null) {
            // If a post-auth disconnect is in backoff or transport died silently, wake immediately on foreground.
            if (problem != null || !c.isTransportConnected) {
                startPostAuthReconnect(model, c, immediate = true)
            }
            return
        }
        if (noSessionAccountId == model.accountId) return
        if (connectJob?.isActive != true) {
            startConnectLoop(model)
        } else if (hasSavedSession && !connecting) {
            // Wake immediately out of exponential backoff when the user brings the app to the foreground.
            retryNow(model)
        }
    }

    /** Forces an immediate reconnect attempt (e.g. from the Settings "Retry" button), resetting exponential backoff. */
    fun retryNow(model: AppModel) {
        if (!hasKeys || model.accountId.isEmpty()) return
        noSessionAccountId = null
        activeAccountId = model.accountId
        boundModel = model
        val user = currentUser
        val c = client
        if (user != null && c != null) {
            c.resetTransport()
            startPostAuthReconnect(model, c, immediate = true)
            return
        }
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        client?.resetTransport()
        startConnectLoop(model)
    }

    private fun startConnectLoop(model: AppModel) {
        connectJob?.cancel()
        connectJob = model.scope.launch {
            val myJob = coroutineContext[Job]
            var backoffMs = TG_RECONNECT_INITIAL_MS
            var nullSelfStreak = 0
            try {
                while (isActive && activeAccountId == model.accountId) {
                    val loaded = loadSessionState(model.repo)
                    val saved = when (loaded) {
                        SessionLoad.None -> {
                            noSessionAccountId = model.accountId
                            hasSavedSession = false
                            savedAuthKeyBase64 = null
                            return@launch
                        }
                        SessionLoad.TransientError -> {
                            hasSavedSession = true
                            if (connectJob === myJob) connecting = false
                            problem = "Waiting for device storage — retrying Telegram…"
                            updateBridge()
                            delay(backoffMs)
                            backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                            continue
                        }
                        is SessionLoad.Loaded -> loaded.state
                    }
                    if (saved.authKeyBase64.isNullOrEmpty() || saved.userId == null) {
                        noSessionAccountId = model.accountId
                        hasSavedSession = false
                        savedAuthKeyBase64 = null
                        return@launch
                    }
                    noSessionAccountId = null
                    hasSavedSession = true
                    savedAuthKeyBase64 = saved.authKeyBase64
                    if (connectJob === myJob) connecting = true
                    try {
                        val c = ensureClient(model)
                        c.loadSession(saved)
                        val who = c.getSelf(model.scope)
                        if (!isActive || activeAccountId != model.accountId || client !== c) return@launch
                        if (who != null) {
                            nullSelfStreak = 0
                            currentUser = who
                            if (connectJob === myJob) {
                                connecting = false
                                connectJob = null
                            }
                            problem = null
                            updateBridge()
                            saveSession(model.repo, c.snapshotSession(who))
                            startFollowing(model, c, who)
                            return@launch
                        } else {
                            nullSelfStreak++
                            c.resetTransport()
                            if (nullSelfStreak >= 3) {
                                currentUser = null
                                problem = "Telegram session expired. Connect Telegram again."
                                updateBridge()
                                return@launch
                            }
                            problem = "Reconnecting to Telegram…"
                            updateBridge()
                        }
                    } catch (_: TelegramTimeoutException) {
                        if (!isActive || activeAccountId != model.accountId) return@launch
                        client?.resetTransport()
                        problem = "Connection to Telegram timed out — retrying…"
                        updateBridge()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: TelegramRpcException) {
                        if (!isActive || activeAccountId != model.accountId) return@launch
                        if (e.rpcMessage in REVOKED_RPC_MESSAGES) {
                            handleRevokedSession(model, client)
                            return@launch
                        }
                        client?.resetTransport()
                        problem = describeRpcError(e)
                        updateBridge()
                    } catch (_: Exception) {
                        if (!isActive || activeAccountId != model.accountId) return@launch
                        client?.resetTransport()
                        problem = "Offline — Telegram will reconnect when you’re back online."
                        updateBridge()
                    }
                    if (connectJob === myJob) connecting = false
                    delay(backoffMs)
                    backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                }
            } finally {
                if (connectJob === myJob) {
                    connecting = false
                    connectJob = null
                }
            }
        }
    }

    private val REVOKED_RPC_MESSAGES = setOf(
        "AUTH_KEY_UNREGISTERED",
        "SESSION_REVOKED",
        "USER_DEACTIVATED",
        "USER_DEACTIVATED_BAN",
    )

    /**
     * Forgets a sign-in Telegram has ended. One of the jobs it stops is often the one it runs in, hence `NonCancellable`:
     * the session would stay otherwise, and Telegram show as connecting for good.
     */
    internal suspend fun handleRevokedSession(model: AppModel, revokedClient: TelegramMtProtoClient?) = withContext(NonCancellable) {
        connectJob?.cancel()
        reconnectJob?.cancel()
        followJob?.cancel()
        updateJob?.cancel()
        writeBackJob?.cancel()
        fillFilesJob?.cancel()
        leaseJob?.cancel()
        connectJob = null
        reconnectJob = null
        followJob = null
        updateJob = null
        writeBackJob = null
        fillFilesJob = null
        leaseJob = null
        isUploadLeader = false
        if (revokedClient != null) {
            revokedClient.onDisconnect = null
            revokedClient.onUpdate = null
            revokedClient.close()
            if (client === revokedClient) client = null
        }
        saveSession(model.repo, null)
        noSessionAccountId = model.accountId
        currentUser = null
        connecting = false
        hasSavedSession = false
        savedAuthKeyBase64 = null
        problem = "Telegram sign-in ended elsewhere. Connect Telegram again."
        clearStickerState()
        clearStickerDiskCache(model.accountId)
        updateBridge()
    }

    private fun stickerCacheDir(accountId: String): java.io.File? {
        if (accountId.isBlank()) return null
        val ctx = appContext ?: return null
        val safeAccount = accountId.replace('/', '_').replace("..", "_")
        return java.io.File(java.io.File(ctx.cacheDir, "tg-stickers"), safeAccount)
    }

    internal suspend fun clearStickerDiskCache(accountId: String) {
        val dir = stickerCacheDir(accountId) ?: return
        withContext(Dispatchers.IO) { runCatching { dir.deleteRecursively() } }
    }

    private fun stickerCatalogFile(accountId: String): java.io.File? {
        val dir = stickerCacheDir(accountId) ?: return null
        return java.io.File(dir, "catalog.json")
    }

    /** Loads the last cached Telegram sticker pack list, faves, and pack stickers from disk so the picker opens instantly. */
    suspend fun hydrateStickerCatalog(model: AppModel) {
        val acct = model.accountId
        if (acct.isBlank()) return
        if (activeAccountId == acct && (stickerPacks.isNotEmpty() || favedStickers.isNotEmpty())) return
        val file = stickerCatalogFile(acct) ?: return
        val raw = withContext(Dispatchers.IO) { runCatching { if (file.isFile) file.readText() else null }.getOrNull() }
            ?: return
        if (activeAccountId != null && activeAccountId != acct) return
        val root = runCatching { Json.parseToJsonElement(raw).obj }.getOrNull() ?: return

        fun parseDoc(o: JsonObject): TelegramMtProtoClient.TelegramStickerDoc? {
            val id = o["id"].long ?: return null
            val accessHash = o["accessHash"].long ?: return null
            val refB64 = o["fileReference"].str.orEmpty()
            val ref = runCatching { android.util.Base64.decode(refB64, android.util.Base64.NO_WRAP) }.getOrNull() ?: ByteArray(0)
            return TelegramMtProtoClient.TelegramStickerDoc(
                id = id,
                accessHash = accessHash,
                fileReference = ref,
                dcId = o["dcId"].long?.toInt() ?: 2,
                mimeType = o["mimeType"].str ?: "image/webp",
                emoji = o["emoji"].str.orEmpty(),
                isAnimated = o["isAnimated"].bool == true,
                isVideo = o["isVideo"].bool == true,
                width = o["width"].long?.toInt() ?: 512,
                height = o["height"].long?.toInt() ?: 512,
                packId = o["packId"].str?.takeIf { it.isNotBlank() },
                thumbSizeType = o["thumbSizeType"].str?.takeIf { it.isNotBlank() },
            )
        }

        val packs = root["packs"].arr.orEmpty().mapNotNull { el ->
            val o = el.obj ?: return@mapNotNull null
            val id = o["id"].long ?: return@mapNotNull null
            TelegramMtProtoClient.StickerSetSummary(
                id = id,
                accessHash = o["accessHash"].long ?: 0L,
                shortName = o["shortName"].str.orEmpty(),
                title = o["title"].str.orEmpty().ifEmpty { "Stickers" },
                count = o["count"].long?.toInt() ?: 0,
                thumbDcId = o["thumbDcId"].long?.toInt(),
                thumbVersion = o["thumbVersion"].long?.toInt(),
                hasRasterThumb = o["hasRasterThumb"].bool == true,
            )
        }
        val faved = root["faved"].arr.orEmpty().mapNotNull { it.obj?.let(::parseDoc) }
        val packDocsObj = root["packDocs"].obj
        if (activeAccountId != null && activeAccountId != acct) return
        if (stickerPacks.isEmpty() && packs.isNotEmpty()) stickerPacks = packs
        if (favedStickers.isEmpty() && faved.isNotEmpty()) favedStickers = faved
        if (packDocsObj != null) {
            var addedAny = false
            for ((k, v) in packDocsObj) {
                val pid = k.toLongOrNull() ?: continue
                if (stickerPackDocs.containsKey(pid)) continue
                val docs = v.arr.orEmpty().mapNotNull { it.obj?.let(::parseDoc) }
                if (docs.isNotEmpty()) {
                    stickerPackDocs[pid] = docs
                    addedAny = true
                }
            }
            if (addedAny) stickerPackDocsVersion++
        }
    }

    private fun persistStickerCatalog(model: AppModel, accountId: String) {
        val file = stickerCatalogFile(accountId) ?: return
        val packsSnap = stickerPacks.toList()
        val favedSnap = favedStickers.toList()
        val docsSnap = stickerPackDocs.toMap()
        model.scope.launch(Dispatchers.IO) {
            fun encodeDoc(d: TelegramMtProtoClient.TelegramStickerDoc): JsonObject = buildJsonObject {
                put("id", d.id)
                put("accessHash", d.accessHash)
                put("fileReference", android.util.Base64.encodeToString(d.fileReference, android.util.Base64.NO_WRAP))
                put("dcId", d.dcId)
                put("mimeType", d.mimeType)
                put("emoji", d.emoji)
                put("isAnimated", d.isAnimated)
                put("isVideo", d.isVideo)
                put("width", d.width)
                put("height", d.height)
                d.packId?.let { put("packId", it) }
                d.thumbSizeType?.let { put("thumbSizeType", it) }
            }
            val payload = buildJsonObject {
                put("packs", JsonArray(packsSnap.map { p ->
                    buildJsonObject {
                        put("id", p.id)
                        put("accessHash", p.accessHash)
                        put("shortName", p.shortName)
                        put("title", p.title)
                        put("count", p.count)
                        p.thumbDcId?.let { put("thumbDcId", it) }
                        p.thumbVersion?.let { put("thumbVersion", it) }
                        put("hasRasterThumb", p.hasRasterThumb)
                    }
                }))
                put("faved", JsonArray(favedSnap.map(::encodeDoc)))
                put("packDocs", buildJsonObject {
                    for ((pid, docs) in docsSnap) {
                        put(pid.toString(), JsonArray(docs.map(::encodeDoc)))
                    }
                })
            }.toString()
            runCatching {
                file.parentFile?.mkdirs()
                val tmp = java.io.File(file.parentFile, "catalog.${java.util.UUID.randomUUID()}.tmp")
                tmp.writeText(payload)
                if (!tmp.renameTo(file)) {
                    file.writeText(payload)
                    tmp.delete()
                }
            }
        }
    }

    private fun clearStickerState() {
        stickerPacks = emptyList()
        favedStickers = emptyList()
        stickerPackDocs.clear()
        stickerPackDocsVersion++
        stickerPacksLoaded = false
        loadingStickerPacks = false
        stickerPacksError = null
        loadingStickerPackIds.clear()
        stickerPackErrors.clear()
        stickerBytesCache.evictAll()
        onClearStickerThumbCache?.invoke()
    }

    /** Loads the signed-in Telegram account's installed sticker packs and favorited stickers (cached per session). */
    suspend fun loadStickerPacks(model: AppModel, force: Boolean = false) {
        val c = client ?: return
        if (currentUser == null || activeAccountId != model.accountId) return
        if (loadingStickerPacks) return
        if (!force && stickerPacksLoaded) return
        val expectedAccount = model.accountId
        loadingStickerPacks = true
        stickerPacksError = null
        try {
            val (packs, faved) = coroutineScope {
                val packsDef = async { c.getAllStickers(model.scope) }
                val favedDef = async {
                    try {
                        c.getFavedStickers(model.scope)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        emptyList()
                    }
                }
                packsDef.await() to favedDef.await()
            }
            if (activeAccountId != expectedAccount || client !== c) return
            stickerPacks = packs
            favedStickers = faved
            stickerPacksLoaded = true
            persistStickerCatalog(model, expectedAccount)
        } catch (e: CancellationException) {
            throw e
        } catch (e: TelegramRpcException) {
            if (activeAccountId == expectedAccount && client === c) {
                if (e.rpcMessage in REVOKED_RPC_MESSAGES) {
                    handleRevokedSession(model, c)
                } else {
                    stickerPacksError = describeRpcError(e)
                }
            }
        } catch (e: Exception) {
            if (activeAccountId == expectedAccount && client === c) {
                stickerPacksError = describeRpcError(e)
            }
        } finally {
            if (activeAccountId == expectedAccount && client === c) loadingStickerPacks = false
        }
    }

    /** Loads all stickers in one installed Telegram sticker pack (cached per session). */
    suspend fun loadStickerPack(model: AppModel, pack: TelegramMtProtoClient.StickerSetSummary, force: Boolean = false) {
        val c = client ?: return
        if (currentUser == null || activeAccountId != model.accountId) return
        if (loadingStickerPackIds[pack.id] == true) return
        if (!force && stickerPackDocs.containsKey(pack.id)) return
        val expectedAccount = model.accountId
        loadingStickerPackIds[pack.id] = true
        stickerPackErrors.remove(pack.id)
        try {
            val docs = c.getStickerSet(model.scope, pack.id, pack.accessHash)
            if (activeAccountId != expectedAccount || client !== c) return
            stickerPackDocs[pack.id] = docs
            stickerPackDocsVersion++
            persistStickerCatalog(model, expectedAccount)
        } catch (e: CancellationException) {
            throw e
        } catch (e: TelegramRpcException) {
            if (activeAccountId == expectedAccount && client === c) {
                if (e.rpcMessage in REVOKED_RPC_MESSAGES) {
                    handleRevokedSession(model, c)
                } else {
                    stickerPackErrors[pack.id] = describeRpcError(e)
                }
            }
        } catch (e: Exception) {
            if (activeAccountId == expectedAccount && client === c) {
                stickerPackErrors[pack.id] = describeRpcError(e)
            }
        } finally {
            if (activeAccountId == expectedAccount && client === c) {
                loadingStickerPackIds.remove(pack.id)
            }
        }
    }

    private fun stickerCacheFile(accountId: String, key: String): java.io.File? {
        val dir = stickerCacheDir(accountId) ?: return null
        return java.io.File(dir, key.replace(':', '_'))
    }

    private fun trimStickerDiskCache(dir: java.io.File, maxFiles: Int = 2000) {
        val files = dir.listFiles()?.filter { it.isFile && !it.name.endsWith(".tmp") && it.name != "catalog.json" } ?: return
        if (files.size <= maxFiles) return
        val drop = files.sortedBy { it.lastModified() }.take(files.size - maxFiles)
        for (f in drop) runCatching { f.delete() }
    }

    private suspend fun fetchStickerCached(
        model: AppModel,
        cacheKey: String,
        fetch: suspend (TelegramMtProtoClient) -> ByteArray?,
    ): ByteArray? {
        val expectedAccount = model.accountId
        if (expectedAccount.isBlank()) return null
        val memKey = "$expectedAccount:$cacheKey"
        stickerBytesCache.get(memKey)?.let { return it }

        // Deduplicate concurrent requests for the same sticker blob to avoid redundant RPCs and racing disk writes.
        val (deferred, isOwner) = stickerFetchLock.withLock {
            val existing = stickerFetchInFlight[memKey]
            if (existing != null) existing to false
            else CompletableDeferred<ByteArray?>().also { stickerFetchInFlight[memKey] = it } to true
        }
        if (isOwner) {
            // Run owner fetch on model.scope so a single tile scrolling off-screen never cancels a shared download or leaves waiters stuck.
            model.scope.launch {
                var result: ByteArray? = null
                try {
                    val file = stickerCacheFile(expectedAccount, cacheKey)
                    if (file != null) {
                        val disk = withContext(Dispatchers.IO) { runCatching { if (file.isFile) file.readBytes() else null }.getOrNull() }
                        if (disk != null && disk.isNotEmpty()) {
                            stickerBytesCache.put(memKey, disk)
                            result = disk
                            return@launch
                        }
                    }
                    val c = client
                    if (c == null || currentUser == null || activeAccountId != expectedAccount) return@launch
                    val bytes = try {
                        fetch(c)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                    if (bytes != null && bytes.isNotEmpty() && activeAccountId == expectedAccount && client === c) {
                        stickerBytesCache.put(memKey, bytes)
                        if (file != null) {
                            withContext(Dispatchers.IO) {
                                runCatching {
                                    val dir = file.parentFile
                                    dir?.mkdirs()
                                    val tmp = java.io.File(dir, "${file.name}.${java.util.UUID.randomUUID()}.tmp")
                                    tmp.writeBytes(bytes)
                                    if (!tmp.renameTo(file)) {
                                        file.writeBytes(bytes)
                                        tmp.delete()
                                    }
                                    if (dir != null) trimStickerDiskCache(dir)
                                }
                            }
                        }
                        result = bytes
                    }
                } finally {
                    withContext(NonCancellable) {
                        stickerFetchLock.withLock {
                            if (stickerFetchInFlight[memKey] === deferred) stickerFetchInFlight.remove(memKey)
                        }
                        deferred.complete(result)
                    }
                }
            }
        }
        return deferred.await()
    }

    /** Downloads a Telegram file with automatic single refresh on `FILE_REFERENCE_EXPIRED` for cached sticker docs. */
    private suspend fun downloadDocWithRefresh(
        model: AppModel,
        c: TelegramMtProtoClient,
        doc: TelegramMtProtoClient.TelegramStickerDoc,
        refOf: (TelegramMtProtoClient.TelegramStickerDoc) -> LiveMediaRef?,
        maxBytes: Long,
        throttled: Boolean,
    ): ByteArray? {
        suspend fun runOne(ref: LiveMediaRef): ByteArray? =
            if (throttled) stickerThumbGate.withPermit { c.downloadFile(model.scope, ref, maxBytes = maxBytes) }
            else c.downloadFile(model.scope, ref, maxBytes = maxBytes)

        val initialRef = refOf(doc) ?: return null
        return try {
            runOne(initialRef)
        } catch (e: TelegramRpcException) {
            if (e.rpcMessage != "FILE_REFERENCE_EXPIRED") throw e
            val pid = doc.packId?.toLongOrNull()
            val pack = pid?.let { id -> stickerPacks.firstOrNull { it.id == id } }
            if (pack != null) {
                loadStickerPack(model, pack, force = true)
            } else {
                loadStickerPacks(model, force = true)
            }
            val fresh = (pid?.let { stickerPackDocs[it] }?.firstOrNull { it.id == doc.id })
                ?: favedStickers.firstOrNull { it.id == doc.id }
                ?: return null
            val freshRef = refOf(fresh) ?: return null
            runOne(freshRef)
        }
    }

    /** Downloads and caches a small raster icon for a Telegram sticker pack tab (pack thumb or first sticker thumb). */
    suspend fun downloadStickerPackIcon(model: AppModel, pack: TelegramMtProtoClient.StickerSetSummary): ByteArray? =
        fetchStickerCached(model, "pack:${pack.id}") { c ->
            val ref = pack.thumbRef()
            if (ref != null) {
                val raw = runCatching {
                    stickerThumbGate.withPermit { c.downloadFile(model.scope, ref, maxBytes = 1024L * 1024L) }
                }.getOrNull()
                val isGzip = raw != null && raw.size >= 2 && raw[0] == 0x1f.toByte() && raw[1] == 0x8b.toByte()
                if (raw != null && raw.isNotEmpty() && !isGzip) return@fetchStickerCached raw
            }
            val firstDoc = stickerPackDocs[pack.id]?.firstOrNull() ?: run {
                loadStickerPack(model, pack)
                stickerPackDocs[pack.id]?.firstOrNull()
            } ?: return@fetchStickerCached null
            downloadStickerThumb(model, firstDoc)
        }

    suspend fun downloadStickerThumb(model: AppModel, doc: TelegramMtProtoClient.TelegramStickerDoc): ByteArray? {
        val hasDirectRef = doc.thumbRef() != null || (!doc.isAnimated && !doc.isVideo)
        if (hasDirectRef) {
            return fetchStickerCached(model, "thumb:${doc.id}") { c ->
                downloadDocWithRefresh(
                    model = model,
                    c = c,
                    doc = doc,
                    refOf = { d -> d.thumbRef() ?: if (!d.isAnimated && !d.isVideo) d.fileRef() else null },
                    maxBytes = 2L * 1024L * 1024L,
                    throttled = true,
                )
            }
        }
        // Animated .tgs stickers with only vector/stripped thumbs: render and cache a still frame from the Lottie animation.
        if (doc.isAnimated) {
            return fetchStickerCached(model, "thumb:${doc.id}") { _ ->
                val full = downloadStickerFull(model, doc, throttled = true) ?: return@fetchStickerCached null
                val lottieJson = StickerFile.readSticker(full) ?: return@fetchStickerCached null
                withContext(Dispatchers.Default) { TelegramStorage.renderLottieStill(lottieJson) }
            }
        }
        // Video .webm stickers without a raster thumb: extract and cache a transparent frame-0 PNG (falling back to MediaMetadataRetriever).
        if (doc.isVideo) {
            return fetchStickerCached(model, "thumb:${doc.id}") { _ ->
                val file = downloadStickerFullFile(model, doc, throttled = true) ?: return@fetchStickerCached null
                WebmStickerRenderer.extractTransparentFirstFramePng(file)
                    ?: withContext(Dispatchers.IO) { extractVideoFramePng(file) }
            }
        }
        return null
    }

    suspend fun downloadStickerFull(
        model: AppModel,
        doc: TelegramMtProtoClient.TelegramStickerDoc,
        throttled: Boolean = false,
    ): ByteArray? = fetchStickerCached(model, "full:${doc.id}") { c ->
        downloadDocWithRefresh(
            model = model,
            c = c,
            doc = doc,
            refOf = { it.fileRef() },
            maxBytes = 6L * 1024L * 1024L,
            throttled = throttled,
        )
    }

    /** Ensures a Telegram sticker's full file (e.g. `.webm` video) is cached on disk and returns its `File` for playback. */
    suspend fun downloadStickerFullFile(
        model: AppModel,
        doc: TelegramMtProtoClient.TelegramStickerDoc,
        throttled: Boolean = true,
    ): java.io.File? {
        val acct = model.accountId
        if (acct.isBlank()) return null
        val file = stickerCacheFile(acct, "full:${doc.id}") ?: return null
        val exists = withContext(Dispatchers.IO) { file.isFile && file.length() > 0L }
        if (exists) return file
        val bytes = downloadStickerFull(model, doc, throttled = throttled) ?: return null
        return withContext(Dispatchers.IO) {
            if (file.isFile && file.length() > 0L) return@withContext file
            runCatching {
                file.parentFile?.mkdirs()
                file.writeBytes(bytes)
                file
            }.getOrNull()
        }
    }

    /** Resolves a synced Telegram favorite (`sourceId == "tg:<docId>"` or `id == "tg:<docId>"`) against loaded stickers. */
    fun findStickerDoc(saved: FavoriteSticker): TelegramMtProtoClient.TelegramStickerDoc? {
        val raw = saved.sourceId?.takeIf { it.startsWith("tg:") } ?: saved.id.takeIf { it.startsWith("tg:") } ?: return null
        val docId = raw.removePrefix("tg:").toLongOrNull() ?: return null
        favedStickers.firstOrNull { it.id == docId }?.let { return it }
        for (docs in stickerPackDocs.values) {
            docs.firstOrNull { it.id == docId }?.let { return it }
        }
        return null
    }

    fun stop() {
        val prevModel = boundModel
        val prevDevice = activeDeviceId
        if (prevModel != null && prevDevice != null) {
            prevModel.scope.launch { runCatching { prevModel.api.releaseTelegramUploadLease(prevDevice) } }
        }
        connectJob?.cancel()
        reconnectJob?.cancel()
        followJob?.cancel()
        updateJob?.cancel()
        writeBackJob?.cancel()
        fillFilesJob?.cancel()
        leaseJob?.cancel()
        connectJob = null
        reconnectJob = null
        followJob = null
        updateJob = null
        writeBackJob = null
        fillFilesJob = null
        leaseJob = null
        noSessionAccountId = null
        isUploadLeader = false
        activeDeviceId = null
        updateCh.close()
        updateCh = Channel(Channel.UNLIMITED)
        client?.close()
        client = null
        currentUser = null
        connecting = false
        hasSavedSession = false
        savedAuthKeyBase64 = null
        problem = null
        activeAccountId = null
        boundModel = null
        scrollState.clear()
        comingCounts.clear()
        presenceByVault.clear()
        lastMarkedRead.clear()
        knownUserNames.clear()
        justSent.clear()
        retryAt.clear()
        clearStickerState()
        updateBridge()
    }

    fun notifyCardsChanged() {
        if (currentUser != null) wakeWriteBack()
    }

    private fun wakeFiles() {
        wakeFilesCh.trySend(Unit)
    }

    private fun wakeWriteBack() {
        wakeWriteCh.trySend(Unit)
    }

    fun wantFiles(chatId: String, msgIds: List<Long>) {
        if (msgIds.isEmpty()) return
        want = TelegramFileOrder.Want(chatId, msgIds.take(200), System.currentTimeMillis())
        wakeFiles()
    }

    private sealed interface SessionLoad {
        data object None : SessionLoad
        data object TransientError : SessionLoad
        data class Loaded(val state: TelegramSessionState) : SessionLoad
    }

    /** Lookup-only KeyStore read — never generates a replacement key during decrypt (which would destroy existing ciphertext). */
    private fun readSessionKey(): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(TG_SESSION_KS_ALIAS, null) as? SecretKey
    }

    private fun getOrCreateSessionKey(): SecretKey {
        readSessionKey()?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(TG_SESSION_KS_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    private fun sealSessionJson(plain: String): String = runCatching {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSessionKey())
        val sealed = cipher.iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        TG_SESSION_KS_PREFIX + Base64.getEncoder().encodeToString(sealed)
    }.getOrElse { plain }

    private fun unsealSessionJson(stored: String): String? {
        if (!stored.startsWith(TG_SESSION_KS_PREFIX)) return stored
        return runCatching {
            val key = readSessionKey() ?: return@runCatching null
            val bytes = Base64.getDecoder().decode(stored.removePrefix(TG_SESSION_KS_PREFIX))
            if (bytes.size < 28) return@runCatching null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
        }.getOrNull()
    }

    private suspend fun loadSessionState(repo: Repository): SessionLoad {
        val raw = repo.metaString(TG_SESSION_KEY) ?: return SessionLoad.None
        if (raw.isBlank()) return SessionLoad.None
        val plain = unsealSessionJson(raw) ?: return SessionLoad.TransientError
        val parsed = runCatching { json.decodeFromString(TelegramSessionState.serializer(), plain) }.getOrNull()
            ?: return SessionLoad.TransientError
        return SessionLoad.Loaded(parsed)
    }

    enum class UiSessionCheck { Present, TransientError, Absent }

    suspend fun loadSessionStateForUi(repo: Repository): UiSessionCheck = when (val load = loadSessionState(repo)) {
        SessionLoad.None -> UiSessionCheck.Absent
        SessionLoad.TransientError -> UiSessionCheck.TransientError
        is SessionLoad.Loaded ->
            if (!load.state.authKeyBase64.isNullOrEmpty() && load.state.userId != null) UiSessionCheck.Present
            else UiSessionCheck.Absent
    }

    suspend fun loadSession(repo: Repository): TelegramSessionState? =
        (loadSessionState(repo) as? SessionLoad.Loaded)?.state

    private suspend fun saveSession(repo: Repository, state: TelegramSessionState?) {
        val encoded = state?.let { sealSessionJson(json.encodeToString(TelegramSessionState.serializer(), it)) }
        repo.setMetaString(TG_SESSION_KEY, encoded)
        savedAuthKeyBase64 = state?.authKeyBase64
        hasSavedSession = !state?.authKeyBase64.isNullOrEmpty() && state?.userId != null
        if (hasSavedSession) noSessionAccountId = null
    }

    /** Creates an isolated client for interactive QR/phone sign-in so unauthorized handshakes never clobber a saved session. */
    fun createLoginClient(): TelegramMtProtoClient = TelegramMtProtoClient(
        apiId = BuildConfig.TELEGRAM_API_ID,
        apiHash = BuildConfig.TELEGRAM_API_HASH,
        deviceModel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
        systemVersion = "Android ${Build.VERSION.RELEASE}",
        appVersion = BuildConfig.VERSION_NAME,
    )

    private fun sessionChangeHandler(model: AppModel): suspend (TelegramSessionState) -> Unit = { st ->
        val uid = currentUser?.id ?: st.userId
        val key = st.authKeyBase64
        // Never overwrite a saved authorized session with an unauthorized handshake key.
        if (uid != null && !key.isNullOrEmpty() && (currentUser != null || key == savedAuthKeyBase64)) {
            saveSession(
                model.repo,
                st.copy(
                    userId = uid,
                    displayName = currentUser?.displayName ?: st.displayName,
                    phone = currentUser?.phone ?: st.phone,
                ),
            )
        }
    }

    fun ensureClient(model: AppModel): TelegramMtProtoClient {
        client?.let { return it }
        val c = TelegramMtProtoClient(
            apiId = BuildConfig.TELEGRAM_API_ID,
            apiHash = BuildConfig.TELEGRAM_API_HASH,
            deviceModel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
            systemVersion = "Android ${Build.VERSION.RELEASE}",
            appVersion = BuildConfig.VERSION_NAME,
            onSessionChanged = sessionChangeHandler(model),
        )
        client = c
        return c
    }

    suspend fun onSignedIn(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        if (client !== c) {
            client?.onDisconnect = null
            client?.onUpdate = null
            client?.close()
            client = c
        }
        clearStickerState()
        clearStickerDiskCache(model.accountId)
        c.onSessionChanged = sessionChangeHandler(model)
        activeAccountId = model.accountId
        boundModel = model
        noSessionAccountId = null
        currentUser = user
        connecting = false
        hasSavedSession = true
        problem = null
        updateBridge()
        saveSession(model.repo, c.snapshotSession(user))
        startFollowing(model, c, user)
    }

    private suspend fun deviceId(repo: Repository): String {
        repo.metaString(TG_DEVICE_ID_KEY)?.takeIf { it.isNotBlank() }?.let { return it }
        val fresh = "android-${java.util.UUID.randomUUID()}"
        repo.setMetaString(TG_DEVICE_ID_KEY, fresh)
        return fresh
    }

    suspend fun signOut(model: AppModel) {
        val c = client
        val prevDevice = activeDeviceId
        connectJob?.cancel()
        reconnectJob?.cancel()
        followJob?.cancel()
        updateJob?.cancel()
        writeBackJob?.cancel()
        fillFilesJob?.cancel()
        leaseJob?.cancel()
        connectJob = null
        reconnectJob = null
        followJob = null
        updateJob = null
        writeBackJob = null
        fillFilesJob = null
        leaseJob = null
        isUploadLeader = false
        activeDeviceId = null
        if (prevDevice != null) runCatching { model.api.releaseTelegramUploadLease(prevDevice) }
        if (c != null) {
            c.onDisconnect = null
            c.onUpdate = null
            runCatching { c.logOut(model.scope) }
        }
        client = null
        currentUser = null
        connecting = false
        hasSavedSession = false
        savedAuthKeyBase64 = null
        noSessionAccountId = model.accountId
        problem = null
        saveSession(model.repo, null)
        TelegramLocalLinks.clearAll(model.repo)
        model.repo.setMetaString(TG_COMING_KEY, null)
        writeStateLock.withLock {
            model.repo.setMetaString(TG_KNOWN_KEY, null)
            model.repo.setMetaString(TG_UNSENT_KEY, null)
            model.repo.setMetaString(TG_DELETING_KEY, null)
        }
        justSent.clear()
        retryAt.clear()
        scrollState.clear()
        comingCounts.clear()
        clearStickerState()
        clearStickerDiskCache(model.accountId)
        updateBridge()
    }

    private suspend fun <V> readMetaMap(repo: Repository, key: String, serializer: KSerializer<Map<String, V>>): MutableMap<String, V> {
        val raw = repo.metaString(key) ?: return mutableMapOf()
        return runCatching { json.decodeFromString(serializer, raw).toMutableMap() }.getOrElse { mutableMapOf() }
    }

    private suspend fun <V> updateMetaMap(
        repo: Repository,
        key: String,
        serializer: KSerializer<Map<String, V>>,
        mutate: (MutableMap<String, V>) -> Unit,
    ) {
        val map = readMetaMap(repo, key, serializer)
        mutate(map)
        repo.setMetaString(key, json.encodeToString(serializer, map))
    }

    /** Schedules "Delete for everyone" in Telegram after Undo's 5s grace window. */
    suspend fun askToDeleteForEveryone(model: AppModel, cardId: String, chatId: String): Boolean =
        askToDeleteInTelegram(model, listOf(cardId to chatId)).isNotEmpty()

    /** Queues one or more trashed cards in linked Telegram chats to be deleted after the Undo grace window. */
    suspend fun askToDeleteInTelegram(model: AppModel, items: List<Pair<String, String>>): List<String> {
        if (items.isEmpty()) return emptyList()
        val links = TelegramLocalLinks.all(model.repo)
        val eligible = items.filter { (_, chatId) -> links[chatId]?.vaultId?.isNotEmpty() == true }
        if (eligible.isEmpty()) return emptyList()
        val now = System.currentTimeMillis()
        writeStateLock.withLock {
            updateMetaMap(model.repo, TG_DELETING_KEY, longMapSer) { map ->
                for ((cardId, _) in eligible) map[cardId] = now
            }
        }
        wakeWriteBack()
        return eligible.map { it.first }
    }

    /** Cancels queued Telegram deletions (e.g. when the user taps Undo or Keep in Telegram). */
    suspend fun cancelDeleteInTelegram(model: AppModel, cardIds: List<String>) {
        if (cardIds.isEmpty()) return
        writeStateLock.withLock {
            updateMetaMap(model.repo, TG_DELETING_KEY, longMapSer) { map ->
                for (id in cardIds) map.remove(id)
            }
        }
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

    private fun chatTypeOf(vault: Vault?, link: TelegramLocalLink?): String {
        link?.chatType?.takeIf { it.isNotEmpty() }?.let { return it }
        if (vault?.isSavedMessages == true) return "saved_messages"
        val personal = vault?.chat?.telegram?.personal
        if (personal == true) return "personal_chat"
        if (personal == false) return if (link?.peerType == "channel") "private_supergroup" else "private_group"
        return when (link?.peerType) {
            "chat" -> "private_group"
            "channel" -> "private_supergroup"
            else -> "personal_chat"
        }
    }

    private fun isWritableVault(model: AppModel, vault: Vault?): Boolean =
        vault != null && vault.isWritableTarget(model.lockedVaults)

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
        if (had != null && had.id in model.lockedVaults) {
            throw IllegalStateException("Unlock “${had.name}” first, then link again.")
        }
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
            since = prev?.since?.takeIf { it > 0L } ?: System.currentTimeMillis(),
            chatType = live.chat.type,
        )
        TelegramLocalLinks.put(model.repo, link)
        model.trackEvent("telegram_linked")
        publishScrollStates(model.repo)
        model.scope.launch {
            model.api.upsertTelegramSyncedLink(live.chat.id, live.peerId, vault.id, vault.name, mode, link.since)
        }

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
        TelegramLocalLinks.put(
            model.repo,
            link.copy(
                oldestId = oldest?.let { o -> prev?.oldestId?.let { minOf(it, o) } ?: o } ?: prev?.oldestId,
                newestId = maxOf(after, newest),
                complete = complete,
            ),
        )
        publishScrollStates(model.repo)
        return vault to saved
    }

    suspend fun setLinkMode(model: AppModel, chatId: String, mode: String): Int {
        val prev = TelegramLocalLinks.get(model.repo, chatId) ?: return 0
        if (prev.mode == mode) return 0
        if (mode == "scroll") {
            TelegramLocalLinks.put(model.repo, prev.copy(mode = "scroll"))
            publishScrollStates(model.repo)
            model.scope.launch {
                val vName = model.vault(prev.vaultId)?.name ?: "Telegram chat"
                model.api.upsertTelegramSyncedLink(chatId, chatId.toLongOrNull() ?: 0L, prev.vaultId, vName, "scroll", prev.since)
            }
            return 0
        }
        val peerType = prev.peerType ?: "user"
        val peerId = chatId.toLongOrNull() ?: return 0
        val vault = model.vault(prev.vaultId)
        val chatType = chatTypeOf(vault, prev)
        val live = TelegramLiveChat(
            chat = TelegramChat(chatId, vault?.name ?: "Telegram chat", chatType, emptyList()),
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
            val vault = model.vault(vaultId)?.takeIf { isWritableVault(model, it) } ?: return@launch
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
                    TelegramChat(link.chatId, vault.name, chatTypeOf(vault, link), emptyList()),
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
        val existingByMsgId = HashMap<Long, String>()
        for (card in model.index.byId.values) {
            val tg = card.telegram ?: continue
            if (card.vaultId == vault.id && tg.chat == chat.id) existingByMsgId[tg.id] = card.id
        }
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
            sentCard = { msgId -> justSent["${vault.id}:${chat.id}:$msgId"] ?: existingByMsgId[msgId] },
            claimLocal = { m -> claimUnsentCard(model, vault.id, chat.id, m) },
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
            val pinned = m.pins
            if (pinned != null && outcome != TelegramStorage.SaveOutcome.Had) {
                runCatching { TelegramStorage.savePin(saving, pinned, m.at) }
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

    private suspend fun awaitWriteBackSettled() {
        writeBackRunning.await()
    }

    private fun normalizeEchoText(text: String): String =
        text.trim().replace(Regex("\\s+"), " ")

    /**
     * Matches an outgoing Telegram echo against a recently written local entry whose `telegram.id` hasn't synced yet
     * (e.g. written on another device or sent before the RPC reply returned), stamping `telegram` on that entry so a
     * duplicate card isn't created.
     */
    private suspend fun claimUnsentCard(
        model: AppModel,
        vaultId: String,
        chatId: String,
        m: dev.notesapp.core.TelegramMessage,
    ): String? {
        if (m.author.id != model.accountId) return null
        val trimmed = normalizeEchoText(Doc.plainText(Doc.of(m.content)))
        if (trimmed.isEmpty()) return null
        var best: Card? = null
        var bestDiff = Long.MAX_VALUE
        for (c in model.index.byId.values) {
            if (c.vaultId != vaultId || c.deleted || !c.isEntry || c.isService || c.template || c.telegram != null) continue
            if (c.author?.id != model.accountId && c.author != null) continue
            val diff = kotlin.math.abs(c.createdAt - m.at)
            if (diff > 5 * 60_000L || diff >= bestDiff) continue
            val words = TelegramToText.fromCard(c)
            if (normalizeEchoText(words.text) != trimmed) continue
            best = c
            bestDiff = diff
        }
        val match = best ?: return null
        justSent["$vaultId:$chatId:${m.id}"] = match.id
        model.repo.rewrite(match.id) { cur ->
            if (cur.telegram == null) cur.withTelegram(TelegramSource(chatId, m.id)) else cur
        }
        val words = TelegramToText.fromCard(match)
        val reacted = TelegramToText.myReactions(match.reactions, model.accountId)
        val state = KnownSentState(TelegramToText.textKey(words), reacted.joinToString(" "))
        writeStateLock.withLock {
            updateMetaMap(model.repo, TG_KNOWN_KEY, knownSer) { it[match.id] = state }
        }
        withContext(Dispatchers.Main) {
            model.refresh()
            model.sync?.schedule(model.scope, 0)
        }
        return match.id
    }

    private fun sentCardFor(model: AppModel, vaultId: String, chatId: String, msgId: Long): String? {
        val key = "$vaultId:$chatId:$msgId"
        justSent[key]?.let { return it }
        return model.index.byId.values.firstOrNull {
            it.vaultId == vaultId && it.telegram?.chat == chatId && it.telegram?.id == msgId
        }?.id
    }

    private suspend fun catchUpLinkedChats(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        awaitWriteBackSettled()
        val links = TelegramLocalLinks.all(model.repo)
        for (link in links.values) {
            val vault = model.vault(link.vaultId)?.takeIf { isWritableVault(model, it) } ?: continue
            val peerId = link.chatId.toLongOrNull() ?: continue
            val peerType = link.peerType ?: "user"
            val after = link.newestId ?: 0L
            runCatching {
                val allMsgs = mutableListOf<TlObject>()
                val usersAcc = mutableMapOf<Long, String>()
                val chatsAcc = mutableMapOf<Long, String>()
                var offsetId = 0
                var pages = 0
                while (pages < 50) {
                    pages++
                    val page = c.getHistory(
                        model.scope, peerType, peerId, link.accessHash ?: 0L,
                        limit = 100, offsetId = offsetId, minId = after.toInt(),
                    )
                    if (page.messages.isEmpty()) break
                    allMsgs.addAll(page.messages)
                    usersAcc.putAll(page.peers.users)
                    chatsAcc.putAll(page.peers.chats)
                    val minInPage = page.messages.mapNotNull { it.int("id") }.minOrNull() ?: break
                    if (page.messages.size < 100 || minInPage <= after) break
                    offsetId = minInPage
                }
                if (allMsgs.isNotEmpty()) {
                    saveLiveBatch(
                        model, c, user,
                        TelegramChat(link.chatId, vault.name, chatTypeOf(vault, link), emptyList()),
                        peerType, peerId, link.accessHash ?: 0L, vault,
                        allMsgs, TelegramLiveMapper.PeerNames(usersAcc, chatsAcc), later = true, auto = true,
                    )
                    val maxId = allMsgs.mapNotNull { it.int("id")?.toLong() }.maxOrNull() ?: 0L
                    if (maxId > after) {
                        val latest = TelegramLocalLinks.get(model.repo, link.chatId) ?: link
                        TelegramLocalLinks.put(model.repo, latest.copy(newestId = maxOf(latest.newestId ?: 0L, maxId)))
                    }
                }
            }
        }
    }

    private suspend fun syncLinkedChatsFromServer(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        val remote = model.api.fetchTelegramSyncedLinks() ?: return
        val local = TelegramLocalLinks.all(model.repo)
        val res = ExternalImporters.reconcileTelegramLinks(local, remote, model.vaults, model.index.byId.values, "user${user.id}")
        if (res.changed) {
            val next = res.next.toMutableMap()
            if (res.adoptedChatIds.isNotEmpty()) {
                val dialogs = runCatching { c.getDialogs(model.scope, user.id) }.getOrNull().orEmpty().associateBy { it.chat.id }
                for (cid in res.adoptedChatIds) {
                    val cur = next[cid] ?: continue
                    val dlg = dialogs[cid] ?: continue
                    next[cid] = cur.copy(accessHash = dlg.accessHash, peerType = dlg.peerType, chatType = dlg.chat.type)
                }
            }
            TelegramLocalLinks.replaceAll(model.repo, next)
            publishScrollStates(model.repo)
        }
        for (link in res.pushToServer) {
            val vault = model.vault(link.vaultId)
            model.api.upsertTelegramSyncedLink(
                chatId = link.chatId,
                peerId = link.chatId.toLongOrNull() ?: 0L,
                vaultId = link.vaultId,
                name = vault?.name ?: "Telegram chat",
                mode = link.mode,
                since = link.since,
            )
        }
    }

    private fun startFollowing(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        followJob?.cancel()
        updateJob?.cancel()
        fillFilesJob?.cancel()
        writeBackJob?.cancel()
        leaseJob?.cancel()
        updateCh.close()
        val ch = Channel<TlObject>(Channel.UNLIMITED)
        updateCh = ch

        c.onUpdate = { tl -> ch.trySend(tl) }
        c.onDisconnect = { err ->
            val reconnectModel = boundModel ?: model
            reconnectModel.scope.launch {
                if (activeAccountId != reconnectModel.accountId || client !== c || currentUser == null) return@launch
                if (err is TelegramRpcException && err.rpcMessage in REVOKED_RPC_MESSAGES) {
                    handleRevokedSession(reconnectModel, c)
                } else {
                    if (reconnectJob?.isActive == true) return@launch
                    problem = "Offline — reconnecting to Telegram…"
                    updateBridge()
                    startPostAuthReconnect(reconnectModel, c, immediate = false)
                }
            }
        }

        // 0. Sequential live update processor (preserves message/edit/delete ordering)
        updateJob = model.scope.launch {
            for (tl in ch) {
                runCatching { handleUpdate(model, c, user, tl) }
            }
        }

        // 0b. Multi-device upload coordinator lease (desktop preempts mobile; offline falls back to leader)
        leaseJob = model.scope.launch {
            val devId = deviceId(model.repo)
            activeDeviceId = devId
            while (isActive) {
                val res = model.api.claimTelegramUploadLease(devId, "mobile_app")
                val nextLeader = res?.isLeader ?: true
                val promoted = !isUploadLeader && nextLeader
                isUploadLeader = nextLeader
                if (promoted) wakeFiles()
                delay(TG_LEASE_HEARTBEAT_MS)
            }
        }

        // 1. Sync linked chat registry across devices, then catch-up sync on open for all linked chats
        followJob = model.scope.launch {
            publishScrollStates(model.repo)
            updateComing(model.repo) {} // populate comingCounts
            runCatching { syncLinkedChatsFromServer(model, c, user) }
            catchUpLinkedChats(model, c, user)
            syncDialogsPresence(model, c, user)
        }

        // 2. Background coming-media downloader (4 concurrent workers, on-screen first; defers to higher-priority desktop)
        fillFilesJob = model.scope.launch {
            val busy = mutableSetOf<String>()
            val busyLock = Mutex()
            coroutineScope {
                repeat(TelegramFileOrder.DOWNLOADS_AT_ONCE) {
                    launch {
                        while (isActive) {
                            if (!isUploadLeader) {
                                try {
                                    withTimeoutOrNull(TG_LEADER_WAIT_MS) { wakeFilesCh.receive() }
                                } catch (_: CancellationException) {
                                    break
                                }
                                continue
                            }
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
                                try {
                                    withTimeoutOrNull(TG_MEDIA_IDLE_POLL_MS) { wakeFilesCh.receive() }
                                } catch (_: CancellationException) {
                                    break
                                }
                                continue
                            }
                            val msgId = pick.ids.first()
                            val key = TelegramFileOrder.fileKey(pick.chatId, msgId)
                            try {
                                val entry = stored[pick.chatId]
                                val vault = entry?.let { model.vault(it.vaultId) }?.takeIf { isWritableVault(model, it) }
                                val ctx = appContext
                                if (entry != null && vault != null && ctx != null) {
                                    val existingCard = model.index.byId[TelegramImport.cardId(vault.id, pick.chatId, msgId)]
                                    if (existingCard != null && !existingCard.deleted && existingCard.telegram?.coming == null && existingCard.media != null) {
                                        updateComing(model.repo) { map ->
                                            map[pick.chatId]?.let { cur -> map[pick.chatId] = cur.copy(ids = cur.ids.filterNot { it == msgId }) }
                                        }
                                        continue
                                    }
                                    val page = c.getMessages(model.scope, entry.peerType, entry.peerId, entry.accessHash, listOf(msgId.toInt()))
                                    val tlMsg = page.messages.firstOrNull { it.int("id")?.toLong() == msgId }
                                    if (tlMsg != null) {
                                        val chatPeer = peerObj(entry.peerType, entry.peerId)
                                        val mapped = TelegramLiveMapper.exportMessage(tlMsg, chatPeer, user.id, page.peers)
                                        if (mapped != null) {
                                            val (raw, ref) = mapped
                                            val files = if (ref != null) mapOf<String, suspend () -> ByteArray?>(ref.path to { c.downloadFile(model.scope, ref) }) else emptyMap()
                                            val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(model.accountId, "You")
                                            val link = TelegramLocalLinks.get(model.repo, pick.chatId)
                                            val tgMsgs = TelegramImport.messages(TelegramChat(pick.chatId, entry.name, chatTypeOf(vault, link), listOf(raw)), "user${user.id}", account)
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
                                    updateComing(model.repo) { map ->
                                        map[pick.chatId]?.let { cur -> map[pick.chatId] = cur.copy(ids = cur.ids.filterNot { it == msgId }) }
                                    }
                                } else if (entry == null || model.vault(entry.vaultId) == null) {
                                    updateComing(model.repo) { map ->
                                        map[pick.chatId]?.let { cur -> map[pick.chatId] = cur.copy(ids = cur.ids.filterNot { it == msgId }) }
                                    }
                                } else {
                                    // Vault is currently locked or withheld; wait before retrying.
                                    delay(TG_MEDIA_RETRY_DELAY_MS)
                                }
                            } catch (_: CancellationException) {
                                break
                            } catch (_: Exception) {
                                delay(TG_MEDIA_RETRY_DELAY_MS)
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
                val nextDelay = runCatching { writeBackPass(model, c, user) }.getOrDefault(TG_WRITE_IDLE_MS)
                try {
                    withTimeoutOrNull(nextDelay.coerceIn(TG_WRITE_MIN_DELAY_MS, TG_WRITE_IDLE_MS)) { wakeWriteCh.receive() }
                } catch (_: CancellationException) {
                    break
                }
            }
        }
    }

    private suspend fun handleUpdate(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser, tl: TlObject) {
        if (tl.name == "updatesTooLong") {
            catchUpLinkedChats(model, c, user)
            return
        }
        val links = TelegramLocalLinks.all(model.repo)
        if (tl.name == "updateShortMessage" || tl.name == "updateShortChatMessage") {
            val isChat = tl.name == "updateShortChatMessage"
            val cid = (if (isChat) tl.long("chat_id") else tl.long("user_id"))?.toString() ?: return
            val link = links[cid] ?: return
            val vault = model.vault(link.vaultId)?.takeIf { isWritableVault(model, it) } ?: return
            val pid = cid.toLongOrNull() ?: return
            val msgId = tl.int("id") ?: return
            val peer = if (isChat) TlObject("peerChat", mapOf("chat_id" to pid)) else TlObject("peerUser", mapOf("user_id" to pid))
            val fromId = when {
                isChat -> tl.long("from_id")?.let { TlObject("peerUser", mapOf("user_id" to it)) }
                tl.bool("out") -> TlObject("peerUser", mapOf("user_id" to user.id))
                else -> peer
            }
            val synthetic = TlObject(
                "message",
                buildMap {
                    put("id", msgId)
                    put("peer_id", peer)
                    fromId?.let { put("from_id", it) }
                    put("out", tl.bool("out"))
                    put("date", tl.int("date") ?: (System.currentTimeMillis() / 1000L).toInt())
                    put("message", tl.str("message") ?: "")
                    tl.fields["entities"]?.let { put("entities", it) }
                    tl.fields["reply_to"]?.let { put("reply_to", it) }
                    tl.fields["fwd_from"]?.let { put("fwd_from", it) }
                },
            )
            // Fetch full message + peer names if from a group or when user name isn't known, falling back to synthetic
            val fetched = runCatching {
                c.getMessages(model.scope, link.peerType ?: if (isChat) "chat" else "user", pid, link.accessHash ?: 0L, listOf(msgId))
            }.getOrNull()
            val msgObj = fetched?.messages?.firstOrNull() ?: synthetic
            val peerNames = fetched?.peers ?: TelegramLiveMapper.PeerNames(
                users = mapOf(user.id to user.displayName, pid to vault.name),
                chats = mapOf(pid to vault.name),
            )
            awaitWriteBackSettled()
            saveLiveBatch(
                model, c, user,
                TelegramChat(cid, vault.name, chatTypeOf(vault, link), emptyList()),
                link.peerType ?: if (isChat) "chat" else "user", pid, link.accessHash ?: 0L, vault,
                listOf(msgObj), peerNames, later = !isUploadLeader, auto = true,
            )
            if (msgId.toLong() > (link.newestId ?: 0L)) {
                TelegramLocalLinks.put(model.repo, link.copy(newestId = msgId.toLong()))
            }
            return
        }

        val updates = when (tl.name) {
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

        for (update in updates) {
            when (update.name) {
                "updateNewMessage", "updateNewChannelMessage" -> {
                    val m = update.obj("message") ?: continue
                    val peer = m.obj("peer_id") ?: continue
                    val cid = peerChatId(peer) ?: continue
                    val link = links[cid] ?: continue
                    val vault = model.vault(link.vaultId)?.takeIf { isWritableVault(model, it) } ?: continue
                    val pid = cid.toLongOrNull() ?: continue
                    awaitWriteBackSettled()
                    saveLiveBatch(
                        model, c, user,
                        TelegramChat(cid, vault.name, chatTypeOf(vault, link), emptyList()),
                        link.peerType ?: "user", pid, link.accessHash ?: 0L, vault,
                        listOf(m), peers, later = !isUploadLeader, auto = true,
                    )
                    val mid = m.int("id")?.toLong() ?: 0L
                    if (mid > (link.newestId ?: 0L)) {
                        val cur = TelegramLocalLinks.get(model.repo, cid) ?: link
                        TelegramLocalLinks.put(model.repo, cur.copy(newestId = maxOf(cur.newestId ?: 0L, mid)))
                    }
                }
                "updateEditMessage", "updateEditChannelMessage" -> {
                    val m = update.obj("message") ?: continue
                    applyLiveEdit(model, user, m, peers, links)
                }
                "updateMessageReactions" -> {
                    val peer = update.obj("peer") ?: continue
                    val msgId = update.int("msg_id") ?: continue
                    val cid = peerChatId(peer) ?: continue
                    val link = links[cid] ?: continue
                    val pid = cid.toLongOrNull() ?: continue
                    runCatching {
                        val page = c.getMessages(model.scope, link.peerType ?: "user", pid, link.accessHash ?: 0L, listOf(msgId))
                        page.messages.firstOrNull()?.let { applyLiveEdit(model, user, it, page.peers, links) }
                    }
                }
                "updateDeleteMessages", "updateDeleteChannelMessages" -> {
                    val chanId = update.long("channel_id")
                    val ids = update.intList("messages")
                    val targets = if (chanId != null) links.values.filter { it.chatId == chanId.toString() }
                    else links.values.filter { it.peerType != "channel" }
                    for (link in targets) {
                        if (!isWritableVault(model, model.vault(link.vaultId))) continue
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
                "updateReadHistoryOutbox" -> {
                    val peer = update.obj("peer") ?: continue
                    val cid = peerChatId(peer) ?: continue
                    val maxId = update.int("max_id") ?: continue
                    val link = links[cid] ?: continue
                    updatePresence(link.vaultId) { cur ->
                        cur.copy(peerId = cid.toLongOrNull() ?: cur.peerId, readOutboxMaxId = maxOf(cur.readOutboxMaxId, maxId))
                    }
                }
                "updateReadChannelOutbox" -> {
                    val cid = update.long("channel_id")?.toString() ?: continue
                    val maxId = update.int("max_id") ?: continue
                    val link = links[cid] ?: continue
                    updatePresence(link.vaultId) { cur ->
                        cur.copy(peerId = cid.toLongOrNull() ?: cur.peerId, readOutboxMaxId = maxOf(cur.readOutboxMaxId, maxId))
                    }
                }
                "updateUserStatus" -> {
                    val uid = update.long("user_id") ?: continue
                    val link = links[uid.toString()] ?: continue
                    val (st, lastOn, nextOff) = dev.notesapp.core.SpacePresence.parseTelegramUserStatus(update.obj("status"))
                    updatePresence(link.vaultId) { cur ->
                        cur.copy(peerId = uid, status = st, lastOnlineAt = lastOn, nextOfflineAt = nextOff)
                    }
                }
                "updateUserTyping", "updateChatUserTyping", "updateChannelUserTyping" -> {
                    val action = update.obj("action") ?: continue
                    val uid = update.long("user_id") ?: update.obj("from_id")?.long("user_id") ?: continue
                    if (uid == user.id) continue
                    val cid = when (update.name) {
                        "updateUserTyping" -> uid.toString()
                        "updateChatUserTyping" -> update.long("chat_id")?.toString()
                        "updateChannelUserTyping" -> update.long("channel_id")?.toString()
                        else -> null
                    } ?: continue
                    val link = links[cid] ?: continue
                    val vault = model.vault(link.vaultId)
                    val actName = action.name
                    val now = System.currentTimeMillis()
                    if (actName == "sendMessageCancelAction") {
                        updatePresence(link.vaultId) { cur -> cur.copy(typing = cur.typing.filter { it.id != uid.toString() && it.until > now }) }
                    } else {
                        val kind = when {
                            actName.contains("Record", ignoreCase = true) -> dev.notesapp.core.TelegramTypingAction.recording
                            actName.contains("Upload", ignoreCase = true) -> dev.notesapp.core.TelegramTypingAction.uploading
                            else -> dev.notesapp.core.TelegramTypingAction.typing
                        }
                        val who = users[uid] ?: knownUserNames[uid] ?: (if (cid == uid.toString()) vault?.name else null) ?: "Someone"
                        val entry = dev.notesapp.core.TelegramTypingEntry(uid.toString(), who, kind, now + 6_000L)
                        updatePresence(link.vaultId) { cur ->
                            cur.copy(typing = cur.typing.filter { it.id != entry.id && it.until > now } + entry)
                        }
                    }
                }
            }
        }
    }

    private fun updatePresence(vaultId: String, transform: (dev.notesapp.core.TelegramChatPresence) -> dev.notesapp.core.TelegramChatPresence) {
        val cur = presenceByVault[vaultId] ?: dev.notesapp.core.TelegramChatPresence()
        presenceByVault[vaultId] = transform(cur)
    }

    private suspend fun syncDialogsPresence(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser) {
        val links = TelegramLocalLinks.all(model.repo)
        if (links.isEmpty()) return
        val dialogs = runCatching { c.getDialogs(model.scope, user.id) }.getOrNull() ?: return
        for (d in dialogs) {
            if (d.peerType == "user") knownUserNames[d.peerId] = d.chat.name
            val link = links[d.chat.id] ?: continue
            updatePresence(link.vaultId) { cur ->
                cur.copy(
                    peerId = d.peerId,
                    readOutboxMaxId = maxOf(cur.readOutboxMaxId, d.readOutboxMaxId),
                    status = d.status ?: cur.status,
                    lastOnlineAt = d.lastOnlineAt ?: cur.lastOnlineAt,
                    nextOfflineAt = d.nextOfflineAt ?: cur.nextOfflineAt,
                )
            }
        }
    }

    /** Marks incoming messages in a linked Telegram chat read up to `maxId`. */
    fun markRead(model: AppModel, vaultId: String, maxId: Int) {
        val c = client ?: return
        val u = currentUser ?: return
        if (maxId <= 0 || (lastMarkedRead[vaultId] ?: 0) >= maxId) return
        model.scope.launch {
            val link = TelegramLocalLinks.all(model.repo).values.firstOrNull { it.vaultId == vaultId } ?: return@launch
            val pid = link.chatId.toLongOrNull() ?: return@launch
            if (link.peerType == "user" && pid == u.id) return@launch
            lastMarkedRead[vaultId] = maxId
            runCatching { c.readHistory(model.scope, link.peerType ?: "user", pid, link.accessHash ?: 0L, maxId) }
        }
    }

    /** Sends or cancels a typing action in a linked Telegram chat. */
    fun setTyping(model: AppModel, vaultId: String, typing: Boolean) {
        val c = client ?: return
        val u = currentUser ?: return
        model.scope.launch {
            val link = TelegramLocalLinks.all(model.repo).values.firstOrNull { it.vaultId == vaultId } ?: return@launch
            val pid = link.chatId.toLongOrNull() ?: return@launch
            if (link.peerType == "user" && pid == u.id) return@launch
            runCatching { c.setTyping(model.scope, link.peerType ?: "user", pid, link.accessHash ?: 0L, typing) }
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
        val vault = model.vault(link.vaultId)?.takeIf { isWritableVault(model, it) } ?: return
        val mid = m.int("id")?.toLong() ?: return
        val mapped = TelegramLiveMapper.exportMessage(m, peer, user.id, peers) ?: return
        val account = model.account?.let { CardAuthor(it.id, it.name, it.picture) } ?: CardAuthor(model.accountId, "You")
        val edited = TelegramImport.messages(TelegramChat(cid, vault.name, chatTypeOf(vault, link), listOf(mapped.first)), "user${user.id}", account).firstOrNull() ?: return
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
        // Record the remote state in TG_KNOWN_KEY so writeBackPass never echoes Telegram's edit/reaction back.
        model.repo.card(cardId)?.let { updated ->
            val words = TelegramToText.fromCard(updated)
            val reacted = TelegramToText.myReactions(updated.reactions, model.accountId)
            val state = KnownSentState(TelegramToText.textKey(words), reacted.joinToString(" "))
            writeStateLock.withLock {
                updateMetaMap(model.repo, TG_KNOWN_KEY, knownSer) { it[cardId] = state }
            }
        }
        model.refresh()
    }

    private fun cardHasMedia(card: Card): Boolean =
        card.media != null || (listOf(card.content) + card.turnPages).any { Doc.photoIds(it).isNotEmpty() || Doc.fileIds(it).isNotEmpty() }

    /** Ensures static sticker bytes are WebP before uploading to Telegram as `image/webp`. */
    private fun ensureWebpSticker(raw: ByteArray): ByteArray {
        val isWebp = raw.size >= 12 &&
            raw[0] == 'R'.code.toByte() && raw[1] == 'I'.code.toByte() && raw[2] == 'F'.code.toByte() && raw[3] == 'F'.code.toByte() &&
            raw[8] == 'W'.code.toByte() && raw[9] == 'E'.code.toByte() && raw[10] == 'B'.code.toByte() && raw[11] == 'P'.code.toByte()
        if (isWebp) return raw
        val bmp = Attachments.decodeScaled(raw, 512, software = true) ?: return raw
        return try {
            val out = java.io.ByteArrayOutputStream()
            val fmt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Bitmap.CompressFormat.WEBP_LOSSLESS
            } else {
                @Suppress("DEPRECATION")
                android.graphics.Bitmap.CompressFormat.WEBP
            }
            bmp.compress(fmt, 92, out)
            out.toByteArray().takeIf { it.isNotEmpty() } ?: raw
        } finally {
            if (!bmp.isRecycled) bmp.recycle()
        }
    }

    private suspend fun writeBackPass(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser): Long {
        val passDone = CompletableDeferred<Unit>()
        writeBackRunning = passDone
        try {
            return runWriteBackPass(model, c, user)
        } finally {
            passDone.complete(Unit)
        }
    }

    private suspend fun runWriteBackPass(model: AppModel, c: TelegramMtProtoClient, user: TelegramLiveUser): Long {
        val repoRef = model.repo
        val accountId = model.accountId
        val rawLinks = TelegramLocalLinks.all(repoRef)
        if (rawLinks.isEmpty()) return TG_WRITE_IDLE_MS
        // Switched off, nothing is lost: a later look finds it all again.
        if (!model.stillAllowed(dev.notesapp.core.FeatureFlags.TELEGRAM_SYNC)) return TG_WRITE_IDLE_MS
        val allCards = model.index.byId
        fun stillSameSession(): Boolean = activeAccountId == accountId && model.accountId == accountId && model.repo === repoRef
        val writableVaultIds = rawLinks.values.map { it.vaultId }.filter { isWritableVault(model, model.vault(it)) }.toSet()
        suspend fun sayOnMain(msg: String) = withContext(Dispatchers.Main) { if (stillSameSession()) model.say(msg) }
        return withContext(Dispatchers.Default) {
            if (!stillSameSession()) return@withContext TG_WRITE_IDLE_MS
            val now = System.currentTimeMillis()
            // Ensure legacy links without `since` never blast pre-existing local notes to Telegram.
            val links = rawLinks.mapValues { (_, link) ->
                if (link.since > 0L) link else link.copy(since = now).also {
                    if (stillSameSession()) TelegramLocalLinks.put(repoRef, it)
                }
            }
            val byVault = links.values.associateBy { it.vaultId }
            val (known, unsent, deleting) = writeStateLock.withLock {
                Triple(
                    readMetaMap(repoRef, TG_KNOWN_KEY, knownSer),
                    readMetaMap(repoRef, TG_UNSENT_KEY, stringMapSer),
                    readMetaMap(repoRef, TG_DELETING_KEY, longMapSer),
                )
            }

            val knownUpdates = mutableMapOf<String, KnownSentState>()
            val unsentUpdates = mutableMapOf<String, String>()
            val deletingRemovals = mutableSetOf<String>()
            var soonest = TG_WRITE_IDLE_MS
            var needsRefresh = false

            // Which entries go to Telegram as new messages, decided before anything is sent.
            var heldOld = 0
            var heldMany = 0
            val autoDeleting = writableVaultIds.filter { (model.vault(it)?.chat?.autoDeleteSeconds ?: 0) > 0 }.toSet()
            val waiting = mutableListOf<Card>()
            for (card in allCards.values) {
                val link = byVault[card.vaultId] ?: continue
                if (card.vaultId !in writableVaultIds || card.id in unsent) continue
                val why = TelegramSendRule.whyNot(card, accountId, link.since, now, autoDelete = card.vaultId in autoDeleting)
                if (why != null && why != TelegramSendRule.NotSent.COPY && why != TelegramSendRule.NotSent.OLD) continue
                // A blank entry has nothing to send yet, or to say wasn't sent.
                if (TelegramToText.fromCard(card).text.isEmpty() && card.location == null && dev.notesapp.core.TelegramMediaOut.extract(card).isEmpty()) continue
                if (why == null) {
                    waiting.add(card)
                    continue
                }
                // Kept, so renaming a copy later doesn't make it new, and an old one is told of once.
                unsentUpdates[card.id] = why.key
                if (why == TelegramSendRule.NotSent.OLD) heldOld++
            }
            val maySend = waiting.mapTo(mutableSetOf()) { it.id }
            for (chat in waiting.groupBy { it.vaultId }.values) {
                for (card in TelegramSendRule.heldAsTooMany(chat, now)) {
                    unsentUpdates[card.id] = "too-many"
                    maySend.remove(card.id)
                    heldMany++
                }
            }

            suspend fun recordSent(
                card: Card,
                link: TelegramLocalLink,
                sentId: Long,
                words: TelegramText,
                extraIds: List<Long> = emptyList(),
            ) {
                if (!stillSameSession()) return
                justSent["${card.vaultId}:${link.chatId}:$sentId"] = card.id
                for (extraId in extraIds) {
                    justSent["${card.vaultId}:${link.chatId}:$extraId"] = card.id
                }
                repoRef.rewrite(card.id) { cur ->
                    if (cur.telegram == null) cur.withTelegram(TelegramSource(link.chatId, sentId)) else cur
                }
                knownUpdates[card.id] = KnownSentState(TelegramToText.textKey(words), "")
                // If another connected device raced an echo card (`TelegramImport.cardId`) for this message, remove it.
                val dupId = TelegramImport.cardId(card.vaultId, link.chatId, sentId)
                if (dupId != card.id && repoRef.isKept(dupId)) {
                    repoRef.update(dupId, auto = true) { it.copy(deleted = true) }
                }
                needsRefresh = true
            }

            // 1. Batch due deletions per chat into a single deleteMessages RPC.
            data class PendingDelete(val card: Card, val link: TelegramLocalLink, val msgId: Int)
            val dueDeletesByChat = linkedMapOf<String, MutableList<PendingDelete>>()
            for ((cardId, delAt) in deleting) {
                val card = allCards[cardId]
                val link = card?.let { byVault[it.vaultId] }
                val tg = card?.telegram
                if (card == null || link == null || card.vaultId !in writableVaultIds || !card.deleted || tg == null) {
                    deletingRemovals.add(cardId)
                    continue
                }
                val wait = retryAt[cardId]
                if (wait != null && wait > now) {
                    soonest = minOf(soonest, wait - now)
                    continue
                }
                val left = delAt + TG_DELETE_GRACE_MS - now
                if (left > 0) {
                    soonest = minOf(soonest, left)
                    continue
                }
                dueDeletesByChat.getOrPut(link.chatId) { mutableListOf() }.add(PendingDelete(card, link, tg.id.toInt()))
            }
            for ((_, batch) in dueDeletesByChat) {
                val link = batch[0].link
                val peerId = link.chatId.toLongOrNull() ?: continue
                val peerType = link.peerType ?: "user"
                val accessHash = link.accessHash ?: 0L
                try {
                    c.deleteMessages(model.scope, peerType, peerId, accessHash, batch.map { it.msgId }, revoke = true)
                    for (item in batch) deletingRemovals.add(item.card.id)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (isRetryableRpc(e)) {
                        for (item in batch) retryAt[item.card.id] = now + TG_WRITE_RETRY_MS
                    } else {
                        for (item in batch) deletingRemovals.add(item.card.id)
                        sayOnMain(describeRpcError(e))
                    }
                }
            }

            suspend fun buildInputMedia(item: dev.notesapp.core.OutgoingTelegramMedia): TlObject? = when (item) {
                is dev.notesapp.core.OutgoingTelegramMedia.Photo -> {
                    val bytes = Attachments.data(item.id, model) ?: return null
                    val file = c.uploadFile(model.scope, bytes, "photo.jpg")
                    TlObject("inputMediaUploadedPhoto", mapOf("file" to file))
                }
                is dev.notesapp.core.OutgoingTelegramMedia.Sticker -> {
                    val animId = item.motionId
                    val (bytes, fileName, mime) = when {
                        animId != null -> Triple(Attachments.data(animId, model) ?: return null, "sticker.tgs", dev.notesapp.core.StickerFile.MIME)
                        item.isVideo -> Triple(Attachments.data(item.id, model) ?: return null, item.name ?: "sticker.webm", item.mime ?: "video/webm")
                        else -> {
                            val raw = Attachments.data(item.id, model) ?: return null
                            Triple(ensureWebpSticker(raw), "sticker.webp", "image/webp")
                        }
                    }
                    val file = c.uploadFile(model.scope, bytes, fileName)
                    val attrs = mutableListOf<TlObject>(
                        TlObject("documentAttributeSticker", mapOf("alt" to (item.emoji ?: ""), "stickerset" to TlObject("inputStickerSetEmpty"))),
                        TlObject("documentAttributeFilename", mapOf("file_name" to fileName)),
                    )
                    TlObject("inputMediaUploadedDocument", mapOf("file" to file, "mime_type" to mime, "attributes" to attrs))
                }
                is dev.notesapp.core.OutgoingTelegramMedia.Video -> {
                    val bytes = Attachments.data(item.id, model) ?: return null
                    val file = c.uploadFile(model.scope, bytes, item.name)
                    val thumb = item.poster?.let { pid ->
                        Attachments.data(pid, model)?.takeIf { it.size <= dev.notesapp.core.TelegramMediaOut.MAX_VIDEO_THUMB_BYTES }
                            ?.let { tb -> c.uploadFile(model.scope, tb, "thumb.jpg") }
                    }
                    val isGif = item.look == "gif"
                    val isRound = item.look == "round"
                    val vidFields = mutableMapOf<String, Any?>(
                        "duration" to (item.duration ?: 0.0),
                        "w" to (item.width ?: 0),
                        "h" to (item.height ?: 0),
                        "supports_streaming" to true,
                    )
                    if (isRound) vidFields["round_message"] = true
                    if (isGif) vidFields["nosound"] = true
                    val attrs = mutableListOf(
                        TlObject("documentAttributeVideo", vidFields),
                        TlObject("documentAttributeFilename", mapOf("file_name" to item.name)),
                    )
                    if (isGif) attrs.add(TlObject("documentAttributeAnimated"))
                    val docFields = mutableMapOf<String, Any?>(
                        "file" to file,
                        "mime_type" to item.mime,
                        "attributes" to attrs,
                    )
                    if (thumb != null) docFields["thumb"] = thumb
                    if (isGif) docFields["nosound_video"] = true
                    TlObject("inputMediaUploadedDocument", docFields)
                }
                is dev.notesapp.core.OutgoingTelegramMedia.Voice -> {
                    val bytes = Attachments.data(item.id, model) ?: return null
                    val file = c.uploadFile(model.scope, bytes, item.name)
                    val wf = dev.notesapp.core.TelegramMediaOut.packWaveform5Bit(item.peaks)
                    val audioFields = mutableMapOf<String, Any?>(
                        "voice" to true,
                        "duration" to (item.duration?.toInt() ?: 0),
                    )
                    if (wf.isNotEmpty()) audioFields["waveform"] = wf
                    val attrs = listOf(
                        TlObject("documentAttributeAudio", audioFields),
                        TlObject("documentAttributeFilename", mapOf("file_name" to item.name)),
                    )
                    TlObject("inputMediaUploadedDocument", mapOf("file" to file, "mime_type" to item.mime, "attributes" to attrs))
                }
                is dev.notesapp.core.OutgoingTelegramMedia.Audio -> {
                    val bytes = Attachments.data(item.id, model) ?: return null
                    val file = c.uploadFile(model.scope, bytes, item.name)
                    val attrs = listOf(
                        TlObject("documentAttributeAudio", mapOf("duration" to (item.duration?.toInt() ?: 0))),
                        TlObject("documentAttributeFilename", mapOf("file_name" to item.name)),
                    )
                    TlObject("inputMediaUploadedDocument", mapOf("file" to file, "mime_type" to item.mime, "attributes" to attrs))
                }
                is dev.notesapp.core.OutgoingTelegramMedia.Document -> {
                    val bytes = Attachments.data(item.id, model) ?: return null
                    val file = c.uploadFile(model.scope, bytes, item.name)
                    val attrs = listOf(TlObject("documentAttributeFilename", mapOf("file_name" to item.name)))
                    TlObject("inputMediaUploadedDocument", mapOf("file" to file, "mime_type" to item.mime, "attributes" to attrs))
                }
            }

            // Collect album groups (multiple pure photo/video cards sharing `batch` in the same linked vault).
            val handledBatchCards = mutableSetOf<String>()
            val pendingAlbumGroups = allCards.values
                .filter { card ->
                    card.id in maySend && !card.batch.isNullOrBlank() && (card.media == "photo" || card.media == "video")
                }
                .groupBy { "${it.vaultId}:${it.batch}" }
                .filterValues { it.size > 1 }

            for ((_, rawGroup) in pendingAlbumGroups) {
                val group = rawGroup.sortedBy { it.createdAt }
                val link = byVault[group[0].vaultId] ?: continue
                val peerId = link.chatId.toLongOrNull() ?: continue
                val peerType = link.peerType ?: "user"
                val accessHash = link.accessHash ?: 0L
                val newestUpdated = group.maxOf { it.updatedAt }
                val left = newestUpdated + TG_SETTLE_NEW_MS - now
                if (left > 0) {
                    soonest = minOf(soonest, left)
                    for (g in group) handledBatchCards.add(g.id)
                    continue
                }
                if (group.any { (retryAt[it.id] ?: 0L) > now }) {
                    for (g in group) {
                        handledBatchCards.add(g.id)
                        retryAt[g.id]?.takeIf { it > now }?.let { soonest = minOf(soonest, it - now) }
                    }
                    continue
                }
                for (g in group) handledBatchCards.add(g.id)
                for (chunk in group.chunked(dev.notesapp.core.TelegramMediaOut.MAX_ALBUM_ITEMS)) {
                    try {
                        val uploaded = mutableListOf<Triple<Card, TlObject, TelegramText>>()
                        val overflowCaptions = mutableListOf<Pair<Card, TelegramText>>()
                        var missingBlob = false
                        for (cItem in chunk) {
                            val m = dev.notesapp.core.TelegramMediaOut.extract(cItem).firstOrNull()
                            if (m == null) { missingBlob = true; break }
                            val rawInput = buildInputMedia(m)
                            if (rawInput == null) { missingBlob = true; break }
                            val serverMedia = c.uploadMediaForAlbum(model.scope, peerType, peerId, accessHash, rawInput)
                            if (serverMedia == null) { missingBlob = true; break }
                            val fullCap = TelegramToText.fromCard(cItem)
                            val caption = if (fullCap.text.length <= dev.notesapp.core.TelegramMediaOut.MAX_TELEGRAM_CAPTION) {
                                fullCap
                            } else {
                                overflowCaptions.add(cItem to fullCap)
                                TelegramText("", emptyList())
                            }
                            uploaded.add(Triple(cItem, serverMedia, caption))
                        }
                        if (missingBlob) {
                            for (cItem in chunk) retryAt[cItem.id] = now + TG_WRITE_RETRY_MS
                            soonest = minOf(soonest, TG_WRITE_RETRY_MS)
                            continue
                        }
                        val replyMsgId = chunk[0].replyTo?.id?.let { allCards[it] }?.telegram?.takeIf { it.chat == link.chatId }?.id?.toInt()
                        val multiItems = uploaded.map { (cItem, sm, cap) -> Triple(sm, cap, TelegramToText.randomIdLong(cItem.id)) }
                        val sentMap = c.sendMultiMedia(model.scope, peerType, peerId, accessHash, multiItems, replyMsgId)
                        var firstSentId: Int? = null
                        for ((idx, triple) in uploaded.withIndex()) {
                            val cItem = triple.first
                            val rid = multiItems[idx].third
                            val sentId = sentMap[rid] ?: continue
                            if (firstSentId == null) firstSentId = sentId.toInt()
                            recordSent(cItem, link, sentId, TelegramToText.fromCard(cItem))
                        }
                        for ((cItem, fullCap) in overflowCaptions) {
                            val capId = c.sendMessage(model.scope, peerType, peerId, accessHash, fullCap, firstSentId, TelegramToText.randomIdLong("${cItem.id}:cap"))
                            if (capId != null) justSent["${cItem.vaultId}:${link.chatId}:$capId"] = cItem.id
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (isRetryableRpc(e)) {
                            for (cItem in chunk) retryAt[cItem.id] = now + TG_WRITE_RETRY_MS
                        } else {
                            for (cItem in chunk) unsentUpdates[cItem.id] = (e as? TelegramRpcException)?.rpcMessage ?: "refused"
                            sayOnMain("Not sent to Telegram. ${describeRpcError(e)}")
                        }
                    }
                }
            }

            for (card in allCards.values) {
                if (card.id in handledBatchCards || card.deleted) continue
                val link = byVault[card.vaultId] ?: continue
                if (card.vaultId !in writableVaultIds) continue
                if (!card.isEntry || card.isService || card.template || card.call != null) continue
                val peerId = link.chatId.toLongOrNull() ?: continue
                val peerType = link.peerType ?: "user"
                val accessHash = link.accessHash ?: 0L
                val mine = card.author?.id == accountId
                val wait = retryAt[card.id]
                if (wait != null && wait > now) {
                    soonest = minOf(soonest, wait - now)
                    continue
                }

                // 2. New entry written here since linking (text, media, stickers, or location)
                val tg = card.telegram
                if (tg == null) {
                    if (card.id !in maySend) continue
                    val words = TelegramToText.fromCard(card)
                    val mediaItems = dev.notesapp.core.TelegramMediaOut.extract(card)
                    val loc = card.location
                    if (words.text.isEmpty() && mediaItems.isEmpty() && loc == null) continue
                    val isImmediateSticker = mediaItems.size == 1 && mediaItems[0] is dev.notesapp.core.OutgoingTelegramMedia.Sticker && words.text.isEmpty()
                    val settleMs = if (isImmediateSticker) 0L else TG_SETTLE_NEW_MS
                    val left = card.updatedAt + settleMs - now
                    if (left > 0) {
                        soonest = minOf(soonest, left)
                        continue
                    }
                    val replyTarget = card.replyTo?.id?.let { allCards[it] }
                    val replyMsgId = replyTarget?.telegram?.takeIf { it.chat == link.chatId }?.id?.toInt()
                    try {
                        val extraIds = mutableListOf<Long>()
                        val sentId: Long? = when {
                            mediaItems.isNotEmpty() -> {
                                val firstMedia = buildInputMedia(mediaItems[0])
                                if (firstMedia == null) {
                                    retryAt[card.id] = now + TG_WRITE_RETRY_MS
                                    soonest = minOf(soonest, TG_WRITE_RETRY_MS)
                                    continue
                                }
                                val overCaption = words.text.length > dev.notesapp.core.TelegramMediaOut.MAX_TELEGRAM_CAPTION
                                val caption = if (overCaption) TelegramText("", emptyList()) else words
                                val id = c.sendMedia(model.scope, peerType, peerId, accessHash, firstMedia, caption, replyMsgId, TelegramToText.randomIdLong(card.id))
                                // Send any remaining attachments in the same entry + overflow caption as follow-up messages.
                                if (id != null) {
                                    for (extraIdx in 1 until mediaItems.size) {
                                        val extraInput = buildInputMedia(mediaItems[extraIdx]) ?: continue
                                        c.sendMedia(model.scope, peerType, peerId, accessHash, extraInput, TelegramText("", emptyList()), null, TelegramToText.randomIdLong("${card.id}:$extraIdx"))?.let { extraIds.add(it) }
                                    }
                                    if (overCaption && words.text.isNotEmpty()) {
                                        c.sendMessage(model.scope, peerType, peerId, accessHash, words, id.toInt(), TelegramToText.randomIdLong("${card.id}:cap"))?.let { extraIds.add(it) }
                                    }
                                }
                                id
                            }
                            words.text.isEmpty() && loc != null -> {
                                c.sendLocation(model.scope, peerType, peerId, accessHash, loc.lat, loc.lng, replyMsgId, TelegramToText.randomIdLong(card.id))
                            }
                            else -> {
                                c.sendMessage(model.scope, peerType, peerId, accessHash, words, replyMsgId, TelegramToText.randomIdLong(card.id))
                            }
                        }
                        if (sentId != null) {
                            recordSent(card, link, sentId, words, extraIds)
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (isRetryableRpc(e)) {
                            retryAt[card.id] = now + TG_WRITE_RETRY_MS
                        } else {
                            unsentUpdates[card.id] = (e as? TelegramRpcException)?.rpcMessage ?: "refused"
                            sayOnMain("Not sent to Telegram. ${describeRpcError(e)}")
                        }
                    }
                    continue
                }

                // 3. Existing Telegram message: edits & reactions (allow clearing captions on media messages)
                if (tg.chat != link.chatId) continue
                val words = TelegramToText.fromCard(card)
                val reacted = TelegramToText.myReactions(card.reactions, accountId)
                val currentState = KnownSentState(TelegramToText.textKey(words), reacted.joinToString(" "))
                val prevState = known[card.id]
                if (prevState == null) {
                    knownUpdates[card.id] = currentState
                    continue
                }
                if (prevState == currentState) continue
                val left = card.updatedAt + TG_SETTLE_EDIT_MS - now
                if (left > 0) {
                    soonest = minOf(soonest, left)
                    continue
                }
                var nextKnown = prevState
                if (prevState.textKey != currentState.textKey) {
                    if (mine && (words.text.isNotEmpty() || cardHasMedia(card))) {
                        try {
                            c.editMessage(model.scope, peerType, peerId, accessHash, tg.id.toInt(), words)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            if (isRetryableRpc(e)) {
                                retryAt[card.id] = now + TG_WRITE_RETRY_MS
                                continue
                            }
                            if ((e as? TelegramRpcException)?.rpcMessage != "MESSAGE_NOT_MODIFIED") {
                                sayOnMain("Not changed in Telegram. ${describeRpcError(e)}")
                            }
                        }
                    }
                    nextKnown = nextKnown.copy(textKey = currentState.textKey)
                    knownUpdates[card.id] = nextKnown
                }
                if (prevState.reactionsKey != currentState.reactionsKey) {
                    try {
                        c.sendReaction(model.scope, peerType, peerId, accessHash, tg.id.toInt(), reacted)
                        knownUpdates[card.id] = nextKnown.copy(reactionsKey = currentState.reactionsKey)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (isRetryableRpc(e)) {
                            retryAt[card.id] = now + TG_WRITE_RETRY_MS
                            continue
                        }
                        sayOnMain(describeRpcError(e))
                        knownUpdates[card.id] = nextKnown.copy(reactionsKey = currentState.reactionsKey)
                    }
                }
            }

            if (!stillSameSession()) return@withContext TG_WRITE_IDLE_MS
            if (knownUpdates.isNotEmpty() || unsentUpdates.isNotEmpty() || deletingRemovals.isNotEmpty()) {
                writeStateLock.withLock {
                    if (!stillSameSession()) return@withLock
                    if (knownUpdates.isNotEmpty()) {
                        updateMetaMap(repoRef, TG_KNOWN_KEY, knownSer) { it.putAll(knownUpdates) }
                    }
                    if (unsentUpdates.isNotEmpty()) {
                        updateMetaMap(repoRef, TG_UNSENT_KEY, stringMapSer) { it.putAll(unsentUpdates) }
                    }
                    if (deletingRemovals.isNotEmpty()) {
                        updateMetaMap(repoRef, TG_DELETING_KEY, longMapSer) { cur ->
                            for (id in deletingRemovals) cur.remove(id)
                        }
                    }
                }
            }
            if (heldOld > 0) sayOnMain(TelegramSendRule.heldForAge(heldOld))
            if (heldMany > 0) sayOnMain(TelegramSendRule.heldForNumber(heldMany))
            if (needsRefresh && stillSameSession()) {
                withContext(Dispatchers.Main) {
                    if (stillSameSession()) {
                        model.refresh()
                        model.sync?.schedule(model.scope, 0)
                    }
                }
            }
            soonest
        }
    }

    private fun isRetryableRpc(e: Exception): Boolean {
        val code = (e as? TelegramRpcException)?.rpcMessage ?: return true
        return code.startsWith("FLOOD_WAIT") || code == "RANDOM_ID_DUPLICATE"
    }

    private fun startPostAuthReconnect(model: AppModel, c: TelegramMtProtoClient, immediate: Boolean) {
        if (!immediate && reconnectJob?.isActive == true) return
        reconnectJob?.cancel()
        reconnectJob = model.scope.launch {
            var backoffMs = TG_RECONNECT_INITIAL_MS
            var firstAttempt = immediate
            while (isActive && activeAccountId == model.accountId && client === c && currentUser != null) {
                if (!firstAttempt) delay(backoffMs)
                firstAttempt = false
                try {
                    c.connect(model.scope)
                    // Call getSelf() so invokeWithLayer/initConnection completes even with 0 linked chats.
                    val who = c.getSelf(model.scope)
                    if (!isActive || activeAccountId != model.accountId || client !== c) return@launch
                    if (who == null) {
                        c.resetTransport()
                        problem = "Reconnecting to Telegram…"
                        updateBridge()
                        backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                        continue
                    }
                    problem = null
                    updateBridge()
                    catchUpLinkedChats(model, c, who)
                    wakeFiles()
                    wakeWriteBack()
                    return@launch
                } catch (_: TelegramTimeoutException) {
                    if (!isActive || activeAccountId != model.accountId || client !== c) return@launch
                    c.resetTransport()
                    problem = "Connection to Telegram timed out — retrying…"
                    updateBridge()
                    backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: TelegramRpcException) {
                    if (!isActive || activeAccountId != model.accountId || client !== c) return@launch
                    if (e.rpcMessage in REVOKED_RPC_MESSAGES) {
                        handleRevokedSession(model, c)
                        return@launch
                    }
                    c.resetTransport()
                    problem = describeRpcError(e)
                    updateBridge()
                    backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                } catch (_: Exception) {
                    if (!isActive || activeAccountId != model.accountId || client !== c) return@launch
                    c.resetTransport()
                    problem = "Offline — reconnecting to Telegram…"
                    updateBridge()
                    backoffMs = minOf(backoffMs * 2L, TG_RECONNECT_MAX_MS)
                }
            }
        }
    }

    fun describeRpcError(e: Throwable): String {
        if (e is TelegramTimeoutException || e is TimeoutCancellationException) {
            return "Connection to Telegram timed out."
        }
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
    val dialogScope = rememberCoroutineScope()
    val hasKeys = TelegramLiveService.hasKeys

    var stage by remember { mutableStateOf(TgConnectStage.Checking) }
    var loadedChatsForUserId by remember { mutableStateOf<Long?>(null) }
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
    var loginClient by remember { mutableStateOf<TelegramMtProtoClient?>(null) }

    fun ensureLoginClient(): TelegramMtProtoClient =
        loginClient ?: TelegramLiveService.createLoginClient().also { loginClient = it }

    fun cancelQrLogin() {
        qrJob?.cancel()
        qrJob = null
    }

    fun closeSafe() {
        if (stage == TgConnectStage.Linking) {
            linkJob?.cancel()
            stage = TgConnectStage.Chats
            return
        }
        cancelQrLogin()
        onClose()
    }

    DisposableEffect(Unit) {
        onDispose {
            cancelQrLogin()
            linkJob?.cancel()
            linkJob = null
            // Close any unused interactive login client without touching the active live client.
            val lc = loginClient
            if (lc != null) {
                lc.close()
                loginClient = null
            }
        }
    }

    fun loadChats(who: TelegramLiveUser) {
        if (loadedChatsForUserId == who.id) return
        loadedChatsForUserId = who.id
        chats = null
        dialogScope.launch {
            try {
                val c = TelegramLiveService.ensureClient(model)
                chats = c.getDialogs(model.scope, who.id)
                linked = TelegramLocalLinks.all(model.repo)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                loadedChatsForUserId = null
                problem = TelegramLiveService.describeRpcError(e)
                chats = emptyList()
            }
        }
    }

    suspend fun completeSignIn(c: TelegramMtProtoClient): Boolean {
        val who = c.getSelf(model.scope)
        if (who == null) {
            problem = "Telegram didn’t return your account. Try again."
            return false
        }
        // Detach before onSignedIn suspends and shield promotion with NonCancellable so closing the dialog mid-save can't leave half-promoted state.
        if (loginClient === c) loginClient = null
        withContext(NonCancellable) {
            TelegramLiveService.onSignedIn(model, c, who)
        }
        me = who
        stage = TgConnectStage.Chats
        loadChats(who)
        return true
    }

    fun resetLoginClient() {
        loginClient?.close()
        loginClient = null
    }

    fun startQr() {
        cancelQrLogin()
        stage = TgConnectStage.Qr
        qrUrl = ""
        problem = ""
        val c = ensureLoginClient()
        qrJob = dialogScope.launch {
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
                                completeSignIn(c)
                                break
                            }
                        }
                        "auth.loginTokenSuccess" -> {
                            completeSignIn(c)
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
            } catch (_: TelegramTimeoutException) {
                if (isActive) problem = "Connection to Telegram timed out."
            } catch (e: Exception) {
                if (isActive && e !is CancellationException) {
                    problem = TelegramLiveService.describeRpcError(e)
                }
            }
        }
    }

    LaunchedEffect(hasKeys, TelegramLiveService.currentUser, TelegramLiveService.hasSavedSession) {
        if (!hasKeys) return@LaunchedEffect
        val existing = TelegramLiveService.currentUser
        if (existing != null) {
            me = existing
            if (stage != TgConnectStage.Linking) stage = TgConnectStage.Chats
            loadChats(existing)
            return@LaunchedEffect
        }
        if (stage != TgConnectStage.Checking) return@LaunchedEffect
        // If a saved session already exists, let the user retry or sign in again without clobbering it.
        if (TelegramLiveService.hasSavedSession) {
            if (!TelegramLiveService.connecting && TelegramLiveService.problem.isNullOrEmpty()) {
                TelegramLiveService.retryNow(model)
            }
            return@LaunchedEffect
        }
        when (TelegramLiveService.loadSessionStateForUi(model.repo)) {
            TelegramLiveService.UiSessionCheck.Present,
            TelegramLiveService.UiSessionCheck.TransientError -> TelegramLiveService.retryNow(model)
            TelegramLiveService.UiSessionCheck.Absent -> startQr()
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
                TgConnectStage.Checking -> {
                    val svcConnecting = TelegramLiveService.connecting
                    val svcProblem = TelegramLiveService.problem
                    val saved = TelegramLiveService.hasSavedSession
                    if (saved && !svcConnecting && !svcProblem.isNullOrEmpty()) {
                        Column(
                            Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(svcProblem, fontSize = 14.sp, color = Theme.alert)
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                                TextButton(onClick = ::startQr) { Text("Sign in again") }
                                Button(onClick = { TelegramLiveService.retryNow(model) }) { Text("Try again") }
                            }
                        }
                    } else {
                        Row(
                            Modifier.padding(horizontal = 18.dp, vertical = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                            Text(
                                problem.ifEmpty { if (saved) "Reconnecting to Telegram…" else "Connecting to Telegram…" },
                                fontSize = 14.sp,
                                color = Theme.text,
                            )
                        }
                    }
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
                        TextButton(onClick = { cancelQrLogin(); problem = ""; stage = TgConnectStage.Phone }) {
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
                                dialogScope.launch {
                                    try {
                                        val c = ensureLoginClient()
                                        val sent = c.sendCode(model.scope, phone.trim())
                                        val hash = sent.str("phone_code_hash")
                                        if (hash != null) {
                                            codeHash = hash
                                            code = ""
                                            stage = TgConnectStage.Code
                                        } else {
                                            completeSignIn(c)
                                        }
                                    } catch (e: Exception) {
                                        if (e is CancellationException) throw e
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
                                dialogScope.launch {
                                    val c = ensureLoginClient()
                                    try {
                                        c.signIn(model.scope, phone.trim(), codeHash, code.trim())
                                        completeSignIn(c)
                                    } catch (e: TelegramRpcException) {
                                        if (e.rpcMessage == "SESSION_PASSWORD_NEEDED") {
                                            hint = runCatching { c.getPassword(model.scope).str("hint") }.getOrNull().orEmpty()
                                            password = ""
                                            stage = TgConnectStage.Password
                                        } else {
                                            problem = TelegramLiveService.describeRpcError(e)
                                        }
                                    } catch (e: Exception) {
                                        if (e is CancellationException) throw e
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
                        TextButton(onClick = { resetLoginClient(); startQr() }) { Text("Start again") }
                        Button(
                            enabled = !busy && password.isNotEmpty(),
                            onClick = {
                                busy = true; problem = ""
                                val entered = password
                                dialogScope.launch {
                                    try {
                                        val c = ensureLoginClient()
                                        c.checkPassword(model.scope, entered)
                                        completeSignIn(c)
                                    } catch (e: Exception) {
                                        if (e is CancellationException) throw e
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
                        LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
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
                                                if (link != null) {
                                                    add(
                                                        when {
                                                            link.mode != "scroll" -> "Linked · everything"
                                                            link.complete -> "Linked · as you scroll, all in"
                                                            else -> "Linked · as you scroll"
                                                        },
                                                    )
                                                } else if (c.preview.isNotEmpty()) {
                                                    add(c.preview)
                                                }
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
                                                    TelegramLocalLinks.unlink(model, c.chat.id)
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
                        ) {
                            Text(
                                when {
                                    picked.size == 1 -> "Link 1 chat"
                                    picked.size > 1 -> "Link ${picked.size} chats"
                                    else -> "Link"
                                },
                            )
                        }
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
