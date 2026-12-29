package dev.notesapp.app

import android.content.Context
import android.os.Looper
import dev.notesapp.core.Account
import dev.notesapp.core.CardComment
import dev.notesapp.core.CardRecord
import dev.notesapp.core.ChatFolder
import dev.notesapp.core.EntryReminderEnvelope
import dev.notesapp.core.EntryReminderItem
import dev.notesapp.core.EntryRemindersResponse
import dev.notesapp.core.PullResponse
import dev.notesapp.core.Report
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VersionInfo
import dev.notesapp.core.VersionResponse
import dev.notesapp.core.arr
import dev.notesapp.core.bool
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.isNull
import dev.notesapp.core.json
import dev.notesapp.core.long
import dev.notesapp.core.obj
import dev.notesapp.core.parseJson
import dev.notesapp.core.str
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.robolectric.Shadows
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.Key
import java.security.KeyStore
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

/**
 * Installs an in-memory JCA Provider for `AndroidKeyStore` when running on a standard JVM (Robolectric),
 * so production `Tokens` and `TelegramLiveService` session sealing execute unmodified without touching prod code.
 */
object TestKeyStoreProvider {
    private var installed = false

    @Synchronized
    fun ensureInstalled() {
        if (installed) return
        val probe = runCatching { KeyStore.getInstance("AndroidKeyStore") }.getOrNull()
        if (probe != null) {
            installed = true
            return
        }
        Security.addProvider(FakeAndroidKeyStoreProvider())
        installed = true
    }

    private class FakeAndroidKeyStoreProvider : Provider("AndroidKeyStore", 1.0, "JVM test AndroidKeyStore") {
        init {
            put("KeyStore.AndroidKeyStore", InMemoryKeyStoreSpi::class.java.name)
            put("KeyGenerator.AES", AesKeyGenSpi::class.java.name)
        }
    }

    class InMemoryKeyStoreSpi : KeyStoreSpi() {
        override fun engineGetKey(alias: String, password: CharArray?): Key? = synchronized(keys) { keys[alias] }
        override fun engineGetCertificateChain(alias: String?): Array<Certificate>? = null
        override fun engineGetCertificate(alias: String?): Certificate? = null
        override fun engineGetCreationDate(alias: String?): Date = Date(0)
        override fun engineSetKeyEntry(alias: String, key: Key?, password: CharArray?, chain: Array<out Certificate>?) {
            if (key is SecretKey) synchronized(keys) { keys[alias] = key }
        }
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: Certificate?) {}
        override fun engineDeleteEntry(alias: String) { synchronized(keys) { keys.remove(alias) } }
        override fun engineAliases(): Enumeration<String> = synchronized(keys) { Collections.enumeration(keys.keys.toList()) }
        override fun engineContainsAlias(alias: String): Boolean = synchronized(keys) { alias in keys }
        override fun engineSize(): Int = synchronized(keys) { keys.size }
        override fun engineIsKeyEntry(alias: String): Boolean = engineContainsAlias(alias)
        override fun engineIsCertificateEntry(alias: String?): Boolean = false
        override fun engineGetCertificateAlias(cert: Certificate?): String? = null
        override fun engineStore(stream: OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: InputStream?, password: CharArray?) {}

        companion object {
            private val keys = mutableMapOf<String, SecretKey>()
            fun putGenerated(alias: String, key: SecretKey) {
                synchronized(keys) { keys[alias] = key }
            }
        }
    }

    class AesKeyGenSpi : KeyGeneratorSpi() {
        private var alias: String? = null
        private var sizeBits = 256

        override fun engineInit(random: SecureRandom?) {}
        override fun engineInit(params: AlgorithmParameterSpec?, random: SecureRandom?) {
            if (params != null) {
                alias = runCatching { params.javaClass.getMethod("getKeystoreAlias").invoke(params) as? String }.getOrNull()
                sizeBits = runCatching { (params.javaClass.getMethod("getKeySize").invoke(params) as? Int)?.takeIf { it > 0 } }.getOrNull() ?: 256
            }
        }
        override fun engineInit(keysize: Int, random: SecureRandom?) { sizeBits = keysize }
        override fun engineGenerateKey(): SecretKey {
            val raw = ByteArray(sizeBits / 8)
            SecureRandom().nextBytes(raw)
            val key = SecretKeySpec(raw, "AES")
            alias?.let { InMemoryKeyStoreSpi.putGenerated(it, key) }
            return key
        }
    }
}

/**
 * Minimal loopback HTTP/1.1 server speaking `notes-app`'s `/api/...` routes so both Robolectric JVM UI tests and
 * Android instrumented E2E tests can exercise real `AppModel`, `SyncEngine`, `ServerApi`, and `SqliteStore`.
 */
class FakeNotesHttpServer : AutoCloseable {
    val requests = CopyOnWriteArrayList<Pair<String, String>>()
    private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val pool = Executors.newCachedThreadPool()
    @Volatile private var closed = false
    val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"

    var account = Account(id = "u-demo", email = "demo@example.com", name = "Demo User")
    var vaults = mutableListOf(
        Vault(id = "notes-u-demo", name = "Quick notes", owner_id = "u-demo", created_at = 1_000L),
        Vault(id = "vault-u-demo", name = "Personal", owner_id = "u-demo", created_at = 1_000L),
    )
    /** Optional per-Bearer-token account & vaults map for race-free multi-account tests. */
    val sessionsByToken = java.util.concurrent.ConcurrentHashMap<String, Pair<Account, List<Vault>>>()
    val records: MutableMap<String, CardRecord> = java.util.Collections.synchronizedMap(linkedMapOf())
    val commentsByCard = linkedMapOf<String, MutableList<CardComment>>()
    val versionsByCard = java.util.concurrent.ConcurrentHashMap<String, CopyOnWriteArrayList<VersionResponse>>()
    val failedVersionIds: MutableSet<Long> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    val chatFolders = mutableListOf<ChatFolder>()
    val reports = mutableListOf<Report>()
    val reminders = mutableListOf<EntryReminderItem>()
    val feedsByVault = java.util.concurrent.ConcurrentHashMap<String, MutableList<dev.notesapp.core.SpaceFeedItem>>()
    val pttCommentsByCard = java.util.concurrent.ConcurrentHashMap<String, dev.notesapp.core.PttCommentsResponse>()
    @Volatile var failPttComments = false
    @Volatile var failComments = false
    var feedTasteProfile = dev.notesapp.core.FeedTasteProfile()
    @Volatile var feedAiAvailable = true
    @Volatile var failNextTasteSave = false
    @Volatile var failFeedDigest = false
    /** PTT boards the server says it can't add. */
    val refusedBoards = mutableSetOf<String>()
    @Volatile var failNextFeedFeedback = false
    /** Holds the answer about what's due back until it's opened, the server having cleared it. */
    @Volatile var dueGate: java.util.concurrent.CountDownLatch? = null
    /** Holds the answer to a saved feed preference back until it's opened. */
    @Volatile var tasteGate: java.util.concurrent.CountDownLatch? = null
    /** Holds a vote's answer back until it's opened. */
    @Volatile var voteGate: java.util.concurrent.CountDownLatch? = null
    /** GIF pages by where each starts, the first by "". */
    val gifPages = java.util.concurrent.ConcurrentHashMap<String, dev.notesapp.core.GifSearchResponse>()
    val folderLinkRequests = CopyOnWriteArrayList<JsonObject>()
    /** Photos and files by id. */
    val attachments = java.util.concurrent.ConcurrentHashMap<String, ByteArray>()
    val enrichRequests = CopyOnWriteArrayList<JsonObject>()
    val tasteRequests = CopyOnWriteArrayList<JsonObject>()
    val feedbackRequests = CopyOnWriteArrayList<JsonObject>()
    val feedbackBatchRequests = CopyOnWriteArrayList<JsonObject>()
    val refetchCardRequests = CopyOnWriteArrayList<Pair<String, JsonObject>>()
    val askFeedRequests = CopyOnWriteArrayList<JsonObject>()
    val briefingRequests = CopyOnWriteArrayList<JsonObject>()
    val feedLogsByVault = java.util.concurrent.ConcurrentHashMap<String, MutableList<dev.notesapp.core.FeedFetchLogEntry>>()
    var feedAskResponse: dev.notesapp.core.FeedAskResponse? = null
    var feedBriefingResponse: dev.notesapp.core.FeedBriefingResponse? = null
    @Volatile var feedMorningBriefing: dev.notesapp.core.FeedBriefing? = null
    @Volatile var feedDiscoveries: List<dev.notesapp.core.FeedBoardDiscovery> = emptyList()
    var feedCardAiByCard = java.util.concurrent.ConcurrentHashMap<String, dev.notesapp.core.FeedCardAi>()
    var feedVotesByCard = java.util.concurrent.ConcurrentHashMap<String, Int>()
    var feedSavedByCard = java.util.concurrent.ConcurrentHashMap<String, Long>()
    /** Posts scrolled past, as the server counted them. Null is a server that doesn't. */
    @Volatile var feedPasses: Map<String, dev.notesapp.core.FeedPass>? = null
    /** Hold a feed's summaries, or the answer to what was done with its posts, back until they're opened. */
    @Volatile var digestGate: java.util.concurrent.CountDownLatch? = null
    @Volatile var feedbackBatchGate: java.util.concurrent.CountDownLatch? = null
    val configuredFeedSources = CopyOnWriteArrayList<dev.notesapp.core.ConfiguredFeedSource>()
    var shortMediaHandler: ((String, String?, List<String>) -> dev.notesapp.core.ShortMediaResolveResponse)? = null
    var features = dev.notesapp.core.FeatureFlags.defaultState()
    /** Which feed posts are read, the latest action on each. */
    val feedReads = java.util.concurrent.ConcurrentHashMap<String, dev.notesapp.core.FeedReadChange>()
    var seq = 0L
    @Volatile var forceStatusOnSync: Int? = null
    /** Every answer's `X-App-Paused`, as when the owner paused this version. */
    @Volatile var paused: String? = null
    @Volatile var conflictOnNextPush = false

    /** Stores [payload] as a synced record in [vaultId], bumping [seq] the way an accepted push would. */
    fun putRecord(id: String, vaultId: String, payload: String, updatedAt: Long = System.currentTimeMillis()) {
        synchronized(this) {
            seq++
            records[id] = CardRecord(id = id, vault_id = vaultId, updated_at = updatedAt, deleted = false, seq = seq, payload = payload)
        }
    }

    private val acceptThread = Thread {
        while (!closed) {
            val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
            if (closed) {
                runCatching { sock.close() }
                break
            }
            runCatching { pool.submit { handleSocket(sock) } }.onFailure { runCatching { sock.close() } }
        }
    }.apply { isDaemon = true; start() }

    private fun handleSocket(sock: Socket) {
        sock.use { s ->
            val inp = BufferedInputStream(s.getInputStream())
            val out = s.getOutputStream()
            val reqLine = readLineAscii(inp) ?: return
            val parts = reqLine.split(' ')
            if (parts.size < 2) return
            val method = parts[0]
            val target = parts[1]
            var contentLength = 0
            var bearerToken: String? = null
            while (true) {
                val h = readLineAscii(inp) ?: break
                if (h.isEmpty()) break
                if (h.startsWith("Content-Length:", ignoreCase = true)) {
                    contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                } else if (h.startsWith("Authorization:", ignoreCase = true)) {
                    val v = h.substringAfter(':').trim()
                    if (v.startsWith("Bearer ", ignoreCase = true)) {
                        bearerToken = v.substring(7).trim().ifEmpty { null }
                    }
                }
            }
            val bodyBytes = ByteArray(contentLength)
            var off = 0
            while (off < contentLength) {
                val n = inp.read(bodyBytes, off, contentLength - off)
                if (n <= 0) break
                off += n
            }
            val body = bodyBytes.decodeToString()
            val (status, contentType, respBody) = route(method, target, body, bearerToken)
            if ("\"vote_" in body) voteGate?.await(20, java.util.concurrent.TimeUnit.SECONDS)
            if (method != "GET" && target == "/api/feeds/taste") tasteGate?.await(20, java.util.concurrent.TimeUnit.SECONDS)
            if (target.startsWith("/api/feeds/digest?")) digestGate?.await(20, java.util.concurrent.TimeUnit.SECONDS)
            if (target == "/api/feeds/feedback/batch") feedbackBatchGate?.await(20, java.util.concurrent.TimeUnit.SECONDS)
            if ("/deliver-due" in target) dueGate?.await(20, java.util.concurrent.TimeUnit.SECONDS)
            val payload = attachments[target.removePrefix("/api/attachments/")]?.takeIf { status == 200 } ?: respBody.toByteArray(Charsets.UTF_8)
            val header = buildString {
                append("HTTP/1.1 ").append(status).append(" OK\r\n")
                append("Content-Type: ").append(contentType).append("\r\n")
                append("Content-Length: ").append(payload.size).append("\r\n")
                paused?.let { append("X-App-Paused: ").append(it).append("\r\n") }
                append("Connection: close\r\n\r\n")
            }
            out.write(header.toByteArray(Charsets.US_ASCII))
            out.write(payload)
            out.flush()
        }
    }

    private fun readLineAscii(inp: InputStream): String? {
        val buf = ByteArrayOutputStream()
        while (true) {
            val b = inp.read()
            if (b == -1) return if (buf.size() == 0) null else buf.toString("US-ASCII")
            if (b == '\n'.code) {
                val bytes = buf.toByteArray()
                val len = if (bytes.isNotEmpty() && bytes[bytes.size - 1] == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                return String(bytes, 0, len, Charsets.US_ASCII)
            }
            buf.write(b)
        }
    }

    private fun route(method: String, target: String, body: String, bearerToken: String? = null): Triple<Int, String, String> {
        requests.add(method to target)
        val forced = forceStatusOnSync
        if (forced != null && (target.startsWith("/api/sync/pull") || target.startsWith("/api/sync/push") || target == "/api/me")) {
            return Triple(forced, "application/json", """{"error":"forced $forced"}""")
        }

        val purePath = target.substringBefore('?')
        val query = target.substringAfter('?', "")

        synchronized(this) {
            val (activeAccount, activeVaults) = bearerToken?.let { sessionsByToken[it] } ?: (account to vaults.toList())
            return when {
                purePath == "/api/me" -> {
                    val info = SessionInfo(user = activeAccount, vaults = activeVaults, features = features)
                    Triple(200, "application/json", json.encodeToString(SessionInfo.serializer(), info))
                }
                purePath == "/api/me/features" && method == "GET" -> {
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.UserFeaturesState.serializer(), features))
                }
                purePath == "/api/me/features" && method == "PUT" -> {
                    val reqObj = parseJson(body).obj
                    val overridesPatch = reqObj?.get("overrides")?.obj?.mapNotNull { (k, v) -> v.bool?.let { k to it } }?.toMap()
                    val goalsPatch = reqObj?.get("goals")?.arr?.mapNotNull { it.str }
                    features = dev.notesapp.core.FeatureFlags.applyOptimistic(features, overridesPatch, goalsPatch)
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.UserFeaturesState.serializer(), features))
                }
                purePath == "/api/shared" -> {
                    Triple(200, "application/json", """{"cards":[],"vault_shares":[]}""")
                }
                purePath == "/api/sync/pull" -> {
                    val since = query.substringAfter("since=", "").substringBefore('&').toLongOrNull() ?: 0L
                    val reachable = activeVaults.filter { it.withheld != true }.map { it.id }.toSet()
                    val snapshot = synchronized(records) { records.values.toList() }
                    val pulled = snapshot.filter { it.seq > since && it.vault_id in reachable }
                    val resp = PullResponse(records = pulled, gone = emptyList(), next = seq, more = false)
                    Triple(200, "application/json", json.encodeToString(PullResponse.serializer(), resp))
                }
                purePath == "/api/sync/push" && method == "POST" -> {
                    val reqObj = parseJson(body).obj
                    val pushed = reqObj?.get("records")?.arr.orEmpty()
                    val results = mutableListOf<JsonElement>()
                    for (el in pushed) {
                        val rec = runCatching { json.decodeFromJsonElement(CardRecord.serializer(), el) }.getOrNull() ?: continue
                        val targetVault = activeVaults.firstOrNull { it.id == rec.vault_id }
                        if (targetVault == null || targetVault.withheld == true || targetVault.role == "viewer") {
                            results.add(jobj("id" to j(rec.id), "status" to j("refused")))
                            continue
                        }
                        val existing = records[rec.id]
                        if (conflictOnNextPush && existing != null) {
                            conflictOnNextPush = false
                            results.add(jobj(
                                "id" to j(rec.id),
                                "status" to j("conflict_server_won"),
                                "server" to json.encodeToJsonElement(CardRecord.serializer(), existing),
                            ))
                        } else {
                            seq++
                            val stored = rec.copy(seq = seq)
                            records[rec.id] = stored
                            results.add(jobj("id" to j(rec.id), "status" to j("ok"), "seq" to j(seq)))
                        }
                    }
                    Triple(200, "application/json", jobj("results" to JsonArray(results)).toString())
                }
                purePath == "/api/sync/events" -> {
                    Triple(200, "text/event-stream", ": ok\n\n")
                }
                purePath == "/api/vaults" && method == "POST" -> {
                    val o = parseJson(body).obj
                    val parsedChat = o?.get("chat")?.takeUnless { it.isNull }?.let {
                        runCatching { json.decodeFromJsonElement(dev.notesapp.core.VaultChatSettings.serializer(), it) }.getOrNull()
                    }
                    val v = Vault(
                        id = o?.get("id").str ?: "v-${System.currentTimeMillis()}",
                        name = o?.get("name").str ?: "Untitled space",
                        owner_id = account.id,
                        created_at = System.currentTimeMillis(),
                        lock = o?.get("lock").str ?: "none",
                        hidden = o?.get("hidden").bool ?: false,
                        pin = o?.get("pin"),
                        chat = parsedChat,
                    )
                    vaults.removeAll { it.id == v.id }
                    vaults.add(v)
                    Triple(200, "application/json", json.encodeToString(Vault.serializer(), v))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/events") -> {
                    Triple(200, "application/json", """{"events":[]}""")
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/members") -> {
                    val payload = json.encodeToString(
                        dev.notesapp.core.VaultPeople.serializer(),
                        dev.notesapp.core.VaultPeople(
                            members = listOf(
                                dev.notesapp.core.VaultMember(
                                    user_id = account.id,
                                    name = account.name,
                                    email = account.email,
                                    role = "owner",
                                    isYou = true,
                                ),
                            ),
                            invites = emptyList(),
                        ),
                    )
                    Triple(200, "application/json", payload)
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/invite-links") && method == "GET" -> {
                    Triple(200, "application/json", """{"links":[]}""")
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/comments") -> {
                    Triple(200, "application/json", """{"comments":[]}""")
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/purge-plaintext") -> {
                    Triple(200, "application/json", """{"ok":true}""")
                }
                failComments && purePath.startsWith("/api/cards/") && purePath.endsWith("/comments") ->
                    Triple(503, "application/json", """{"error":"forced failure"}""")
                purePath.startsWith("/api/cards/") && purePath.endsWith("/comments") -> {
                    val cid = purePath.removePrefix("/api/cards/").removeSuffix("/comments")
                    val list = commentsByCard.getOrPut(cid) { mutableListOf() }
                    if (method == "POST") {
                        val o = parseJson(body).obj
                        val msg = CardComment(
                            id = "cmt-${list.size + 1}",
                            author_id = account.id,
                            author = account.name,
                            body = o?.get("body").str ?: "",
                            created_at = System.currentTimeMillis(),
                        )
                        list.add(msg)
                    }
                    Triple(200, "application/json", jobj("comments" to JsonArray(list.map { json.encodeToJsonElement(CardComment.serializer(), it) })).toString())
                }
                purePath.startsWith("/api/cards/") && purePath.endsWith("/versions/seal") && method == "POST" -> {
                    Triple(200, "application/json", """{"ok":true}""")
                }
                purePath.startsWith("/api/cards/") && purePath.endsWith("/versions") && method == "GET" -> {
                    val cid = purePath.removePrefix("/api/cards/").removeSuffix("/versions")
                    val infos = versionsByCard[cid].orEmpty().map {
                        VersionInfo(id = it.id, started_at = it.started_at, saved_at = it.saved_at, author = it.author, via = it.via)
                    }
                    Triple(200, "application/json", jobj("versions" to JsonArray(infos.map { json.encodeToJsonElement(VersionInfo.serializer(), it) })).toString())
                }
                purePath.startsWith("/api/cards/") && purePath.contains("/versions/") && method == "GET" -> {
                    val rest = purePath.removePrefix("/api/cards/")
                    val cid = rest.substringBefore("/versions/")
                    val vid = rest.substringAfter("/versions/").toLongOrNull()
                    if (vid != null && vid in failedVersionIds) {
                        Triple(500, "application/json", """{"error":"forced failure"}""")
                    } else {
                        val found = versionsByCard[cid].orEmpty().firstOrNull { it.id == vid }
                        if (found == null) Triple(404, "application/json", """{"error":"not found"}""")
                        else Triple(200, "application/json", json.encodeToString(VersionResponse.serializer(), found))
                    }
                }
                purePath == "/api/chat-folders" && method == "PUT" -> {
                    val fArr = parseJson(body).obj?.get("folders")?.arr.orEmpty()
                    chatFolders.clear()
                    for (el in fArr) runCatching { json.decodeFromJsonElement(ChatFolder.serializer(), el) }.getOrNull()?.let { chatFolders.add(it) }
                    Triple(200, "application/json", jobj("folders" to JsonArray(chatFolders.map { json.encodeToJsonElement(ChatFolder.serializer(), it) })).toString())
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/ai-session") && method == "POST" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/ai-session")
                    val o = parseJson(body).obj
                    val idx = vaults.indexOfFirst { it.id == vid }
                    if (idx < 0) {
                        Triple(404, "application/json", """{"error":"not found"}""")
                    } else {
                        val cur = vaults[idx]
                        val access = o?.get("access").str ?: "read"
                        val minutes = (o?.get("minutes").long ?: 5L).toInt()
                        val now = System.currentTimeMillis()
                        val running = cur.ai_access_until?.takeIf { it > now }
                        // As the server: `extend` adds to the time left of a running session, at most an hour from now.
                        val until = if (o?.get("extend").bool == true && running != null) {
                            minOf(running + minutes * 60_000L, now + 60 * 60_000L)
                        } else {
                            now + minutes * 60_000L
                        }
                        val updated = cur.copy(ai_temp_access = access, ai_access_until = until)
                        vaults[idx] = updated
                        Triple(200, "application/json", json.encodeToString(Vault.serializer(), updated))
                    }
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/ai-session") && method == "DELETE" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/ai-session")
                    val idx = vaults.indexOfFirst { it.id == vid }
                    if (idx < 0) {
                        Triple(404, "application/json", """{"error":"not found"}""")
                    } else {
                        val updated = vaults[idx].copy(ai_temp_access = null, ai_access_until = null)
                        vaults[idx] = updated
                        Triple(200, "application/json", json.encodeToString(Vault.serializer(), updated))
                    }
                }
                purePath.startsWith("/api/vaults/") && purePath.contains("/feeds/") && method == "PATCH" -> {
                    val rest = purePath.removePrefix("/api/vaults/")
                    val vid = rest.substringBefore("/feeds/")
                    val fid = rest.substringAfter("/feeds/")
                    val list = feedsByVault[vid]
                    val idx = list?.indexOfFirst { it.id == fid } ?: -1
                    if (list == null || idx < 0) Triple(404, "application/json", """{"error":"not found"}""")
                    else {
                        val o = parseJson(body).obj
                        val cur = list[idx]
                        val rotate = o?.get("rotateToken").bool == true
                        val updated = cur.copy(
                            title = o?.get("title").str ?: cur.title,
                            paused = o?.get("paused").bool ?: cur.paused,
                            intervalMinutes = o?.get("intervalMinutes").long?.toInt() ?: cur.intervalMinutes,
                            updatedAt = System.currentTimeMillis(),
                        )
                        list[idx] = updated
                        val resp = dev.notesapp.core.UpdateSpaceFeedResponse(
                            feed = updated,
                            token = if (rotate && cur.kind == "push") "tok-rotated-secret-${updated.id}" else null,
                            pushUrl = if (rotate && cur.kind == "push") "$baseUrl/api/feeds/push" else null,
                        )
                        Triple(200, "application/json", json.encodeToString(dev.notesapp.core.UpdateSpaceFeedResponse.serializer(), resp))
                    }
                }
                purePath.startsWith("/api/vaults/") && method == "PATCH" -> {
                    val vid = purePath.removePrefix("/api/vaults/")
                    val o = parseJson(body).obj
                    val idx = vaults.indexOfFirst { it.id == vid }
                    if (idx < 0) {
                        Triple(404, "application/json", """{"error":"not found"}""")
                    } else {
                        val cur = vaults[idx]
                        val clearPin = o?.get("clearPin").bool == true
                        val clearEnc = o?.get("clearEncryption").bool == true
                        val encReq = o?.get("encryption")
                        val nextEncryption = when {
                            clearEnc -> null
                            encReq != null -> encReq.takeUnless { it.isNull }
                            else -> cur.encryption
                        }
                        val nextLock = if (clearPin) "none" else (if (o?.containsKey("pin") == true || nextEncryption != null) "pin" else cur.lock)
                        val stoppedEncrypting = cur.encryption != null && nextEncryption == null
                        // As the server: encrypting or locking a space ends its timed AI session.
                        val endsSession = nextEncryption != null || (cur.lock != "pin" && nextLock == "pin")
                        // Encrypting turns the cloud features off; they stay off once it stops, unless turned on with it.
                        fun cloudFeature(key: String, current: Boolean?) = when {
                            nextEncryption != null -> false
                            else -> o?.get(key).bool ?: if (stoppedEncrypting) false else current
                        }
                        val aiAccessReq = o?.get("ai_access").str
                        val nextChat = when {
                            o?.containsKey("chat") == true -> {
                                val rawChat = o["chat"]
                                if (rawChat == null || rawChat.isNull) null
                                else runCatching { json.decodeFromJsonElement(dev.notesapp.core.VaultChatSettings.serializer(), rawChat) }.getOrNull()
                            }
                            else -> cur.chat
                        }
                        val updated = cur.copy(
                            name = o?.get("name").str ?: cur.name,
                            lock = nextLock,
                            pin = if (clearPin) null else (o?.get("pin") ?: cur.pin),
                            encryption = nextEncryption,
                            hidden = o?.get("hidden").bool ?: cur.hidden,
                            chat = nextChat,
                            ai_access = when (aiAccessReq) {
                                null -> cur.ai_access
                                "default" -> "off"
                                else -> aiAccessReq
                            },
                            ai_access_override = when (aiAccessReq) {
                                null -> cur.ai_access_override
                                "default" -> null
                                else -> aiAccessReq
                            },
                            cloud_translate = cloudFeature("cloud_translate", cur.cloud_translate),
                            photo_ocr = cloudFeature("photo_ocr", cur.photo_ocr),
                            ai_temp_access = if (endsSession) null else cur.ai_temp_access,
                            ai_access_until = if (endsSession) null else cur.ai_access_until,
                        )
                        vaults[idx] = updated
                        Triple(200, "application/json", json.encodeToString(Vault.serializer(), updated))
                    }
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds") && method == "GET" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds")
                    val list = feedsByVault[vid].orEmpty()
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.SpaceFeedListResponse.serializer(), dev.notesapp.core.SpaceFeedListResponse(list)))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds") && method == "POST" && parseJson(body).obj?.get("pttBoard").str in refusedBoards ->
                    Triple(422, "application/json", """{"error":"No such board"}""")
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds") && method == "POST" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds")
                    val o = parseJson(body).obj
                    val list = feedsByVault.getOrPut(vid) { mutableListOf() }
                    val kind = o?.get("kind").str ?: "rss"
                    val plat = o?.get("platform").str ?: if (o?.get("pttBoard").str != null) "ptt" else "rss"
                    val board = o?.get("pttBoard").str
                    val url = o?.get("url").str ?: board?.let { "https://www.ptt.cc/bbs/$it/index.html" }
                    val title = o?.get("title").str ?: board?.let { "PTT $it" } ?: (url ?: "Feed")
                    val interval = o?.get("intervalMinutes").long?.toInt() ?: 30
                    val now = System.currentTimeMillis()
                    val item = dev.notesapp.core.SpaceFeedItem(
                        id = "feed-${list.size + 1}-${now % 10000}",
                        vaultId = vid,
                        kind = kind,
                        platform = plat,
                        url = url,
                        title = title,
                        intervalMinutes = interval,
                        createdAt = now,
                        updatedAt = now,
                    )
                    list.add(0, item)
                    val resp = dev.notesapp.core.CreateSpaceFeedResponse(
                        feed = item,
                        imported = if (kind == "rss") 2 else null,
                        skipped = 0,
                        token = if (kind == "push") "tok-initial-secret-${item.id}" else null,
                        pushUrl = if (kind == "push") "$baseUrl/api/feeds/push" else null,
                    )
                    Triple(201, "application/json", json.encodeToString(dev.notesapp.core.CreateSpaceFeedResponse.serializer(), resp))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds/clear") && method == "POST" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds/clear")
                    val keepPinned = parseJson(body).obj?.get("keepPinned").bool ?: true
                    var cleared = 0
                    var kept = 0
                    synchronized(records) {
                        val iter = records.entries.iterator()
                        while (iter.hasNext()) {
                            val e = iter.next()
                            if (e.value.vault_id != vid) continue
                            val p = parseJson(e.value.payload).obj
                            if (p?.get("feed") == null) continue
                            if (keepPinned && p["pinnedAt"].long != null) {
                                kept++
                            } else {
                                iter.remove()
                                cleared++
                            }
                        }
                    }
                    val resp = dev.notesapp.core.ClearSpaceFeedsResponse(cleared = cleared, keptPinned = kept, hasMore = false)
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.ClearSpaceFeedsResponse.serializer(), resp))
                }
                purePath.startsWith("/api/vaults/") && purePath.contains("/feeds/") && purePath.endsWith("/sync") && method == "POST" -> {
                    val rest = purePath.removePrefix("/api/vaults/").removeSuffix("/sync")
                    val vid = rest.substringBefore("/feeds/")
                    val fid = rest.substringAfter("/feeds/")
                    val list = feedsByVault[vid].orEmpty()
                    val found = list.firstOrNull { it.id == fid }
                    if (found == null) Triple(404, "application/json", """{"error":"not found"}""")
                    else {
                        val updated = found.copy(lastPolledAt = System.currentTimeMillis(), lastItemCount = found.lastItemCount + 1)
                        val idx = list.indexOfFirst { it.id == fid }
                        if (idx >= 0) feedsByVault[vid]?.set(idx, updated)
                        Triple(200, "application/json", json.encodeToString(dev.notesapp.core.SyncSpaceFeedResponse.serializer(), dev.notesapp.core.SyncSpaceFeedResponse(updated, imported = 1, skipped = 0)))
                    }
                }
                purePath.startsWith("/api/vaults/") && purePath.contains("/feeds/") && method == "PATCH" -> {
                    val rest = purePath.removePrefix("/api/vaults/")
                    val vid = rest.substringBefore("/feeds/")
                    val fid = rest.substringAfter("/feeds/")
                    val list = feedsByVault[vid]
                    val idx = list?.indexOfFirst { it.id == fid } ?: -1
                    if (list == null || idx < 0) Triple(404, "application/json", """{"error":"not found"}""")
                    else {
                        val o = parseJson(body).obj
                        val cur = list[idx]
                        val rotate = o?.get("rotateToken").bool == true
                        val updated = cur.copy(
                            title = o?.get("title").str ?: cur.title,
                            paused = o?.get("paused").bool ?: cur.paused,
                            intervalMinutes = o?.get("intervalMinutes").long?.toInt() ?: cur.intervalMinutes,
                            updatedAt = System.currentTimeMillis(),
                        )
                        list[idx] = updated
                        val resp = dev.notesapp.core.UpdateSpaceFeedResponse(
                            feed = updated,
                            token = if (rotate && cur.kind == "push") "tok-rotated-secret-${updated.id}" else null,
                            pushUrl = if (rotate && cur.kind == "push") "$baseUrl/api/feeds/push" else null,
                        )
                        Triple(200, "application/json", json.encodeToString(dev.notesapp.core.UpdateSpaceFeedResponse.serializer(), resp))
                    }
                }
                purePath.startsWith("/api/vaults/") && purePath.contains("/feeds/") && method == "DELETE" -> {
                    val rest = purePath.removePrefix("/api/vaults/")
                    val vid = rest.substringBefore("/feeds/")
                    val fid = rest.substringAfter("/feeds/")
                    feedsByVault[vid]?.removeAll { it.id == fid }
                    Triple(200, "application/json", """{"ok":true}""")
                }
                purePath == "/api/feeds/ptt/comments" && method == "GET" -> {
                    val cid = query.substringAfter("cardId=", "").substringBefore('&')
                    val res = pttCommentsByCard[cid] ?: dev.notesapp.core.PttCommentsResponse(
                        board = "Soft_Job",
                        articleId = "M.1700000000.A.001",
                        url = "https://www.ptt.cc/bbs/Soft_Job/M.1700000000.A.001.html",
                    )
                    if (failPttComments) Triple(503, "application/json", """{"error":"PTT is not answering."}""")
                    else Triple(200, "application/json", json.encodeToString(dev.notesapp.core.PttCommentsResponse.serializer(), res))
                }
                (purePath == "/api/feeds/ptt/comments/summarize" || purePath == "/api/feeds/dcard/comments/summarize") && method == "POST" -> {
                    val resp = dev.notesapp.core.PttCommentsSummaryResponse(
                        summary = "Most commenters agree on the core takeaway.",
                        highlights = listOf("Point A gained high likes", "Point B added practical context"),
                        contrarian = "Some cautioned about edge cases.",
                        commentCount = 12,
                        cached = false,
                        usage = dev.notesapp.core.FeedAiUsage(used = 3, limit = 100, remaining = 97),
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.PttCommentsSummaryResponse.serializer(), resp))
                }
                purePath == "/api/feeds/resolve-short-media" && method == "POST" -> {
                    val o = parseJson(body).obj
                    val reqUrl = o?.get("url").str.orEmpty()
                    val pwd = o?.get("password").str
                    val cands = o?.get("candidatePasswords")?.arr?.mapNotNull { it.str } ?: emptyList()
                    val resp = shortMediaHandler?.invoke(reqUrl, pwd, cands) ?: dev.notesapp.core.ShortMediaResolveResponse(
                        status = "ok",
                        url = reqUrl,
                        host = if (reqUrl.contains("myppt.cc")) "myppt.cc" else "lurl.cc",
                        title = "Demo short media",
                        images = listOf("https://i.imgur.com/demo123.jpg"),
                        unlockedWith = pwd ?: cands.firstOrNull(),
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.ShortMediaResolveResponse.serializer(), resp))
                }
                purePath == "/api/feeds/digest" && method == "GET" && failFeedDigest ->
                    Triple(500, "application/json", """{"error":"Summaries are down."}""")
                purePath == "/api/feeds/digest" && method == "GET" -> {
                    val cfg = if (configuredFeedSources.isNotEmpty()) {
                        configuredFeedSources.toList()
                    } else {
                        buildList {
                            for ((vid, list) in feedsByVault) {
                                for (f in list) {
                                    val k = dev.notesapp.core.FeedDigest.spaceFeedSourceKey(f)
                                    if (k.isNotEmpty()) add(dev.notesapp.core.ConfiguredFeedSource(vid, k))
                                }
                            }
                            for (v in activeVaults) {
                                for (alias in v.chat?.feed?.dcardBoards.orEmpty()) {
                                    dev.notesapp.core.DcardParser.normalizeDcardForumAlias(alias)?.let {
                                        add(dev.notesapp.core.ConfiguredFeedSource(v.id, "dcard:$it"))
                                    }
                                }
                            }
                        }
                    }
                    val resp = dev.notesapp.core.FeedDigestStateResponse(
                        enrichments = feedCardAiByCard.values.toList(),
                        profile = feedTasteProfile,
                        votes = feedVotesByCard.toMap(),
                        saved = feedSavedByCard.toMap(),
                        configuredSources = cfg,
                        usage = dev.notesapp.core.FeedAiUsage(used = 2, limit = 100, remaining = 98),
                        aiAvailable = feedAiAvailable,
                        latestMorningBriefing = feedMorningBriefing,
                        discoveries = feedDiscoveries,
                        passes = feedPasses,
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedDigestStateResponse.serializer(), resp))
                }
                purePath == "/api/feeds/feedback" && method == "POST" -> {
                    val o = parseJson(body).obj ?: jobj()
                    feedbackRequests.add(o)
                    if (failNextFeedFeedback) {
                        failNextFeedFeedback = false
                        Triple(500, "application/json", """{"error":"Temporary feedback failure"}""")
                    } else {
                        val cid = o["cardId"].str.orEmpty()
                        val sig = o["signal"].str.orEmpty()
                        when (sig) {
                            "vote_up" -> feedVotesByCard[cid] = 1
                            "vote_down" -> feedVotesByCard[cid] = -1
                            "vote_clear" -> feedVotesByCard.remove(cid)
                            "save" -> feedSavedByCard[cid] = System.currentTimeMillis()
                            "unsave" -> feedSavedByCard.remove(cid)
                        }
                        val resp = dev.notesapp.core.FeedFeedbackResponse(
                            profile = feedTasteProfile,
                            vote = feedVotesByCard[cid] ?: 0,
                            saved = feedSavedByCard.containsKey(cid),
                        )
                        Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedFeedbackResponse.serializer(), resp))
                    }
                }
                purePath == "/api/feeds/feedback/batch" && method == "POST" -> {
                    val o = parseJson(body).obj ?: jobj()
                    feedbackBatchRequests.add(o)
                    val evs = o["events"]?.arr.orEmpty()
                    val resp = dev.notesapp.core.FeedFeedbackBatchResponse(
                        profile = feedTasteProfile,
                        processed = evs.size,
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedFeedbackBatchResponse.serializer(), resp))
                }
                purePath == "/api/feeds/ask" && method == "POST" -> {
                    val o = parseJson(body).obj ?: jobj()
                    askFeedRequests.add(o)
                    val resp = feedAskResponse ?: dev.notesapp.core.FeedAskResponse(
                        answer = "Answer for: ${o["question"].str.orEmpty()}",
                        citations = records.keys.take(1).map { dev.notesapp.core.FeedAskCitation(it, "Key citation") },
                        cardCount = records.size,
                        usage = dev.notesapp.core.FeedAiUsage(used = 3, limit = 100, remaining = 97),
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedAskResponse.serializer(), resp))
                }
                purePath == "/api/feeds/briefing" && method == "POST" -> {
                    val o = parseJson(body).obj ?: jobj()
                    briefingRequests.add(o)
                    val wk = o["windowKey"].str ?: "7d"
                    val resp = feedBriefingResponse ?: dev.notesapp.core.FeedBriefingResponse(
                        briefing = dev.notesapp.core.FeedBriefing(
                            windowKey = wk,
                            lang = o["lang"].str ?: "en",
                            headline = "Weekly AI Engineering Roundup",
                            summary = "Strong focus on local models and inference speedups.",
                            highlights = listOf(
                                dev.notesapp.core.FeedBriefingHighlight(
                                    title = "Fast on-device inference",
                                    summary = "New quantization results cut latency by 40%.",
                                    cardIds = records.keys.take(1).toList(),
                                    labels = listOf("AI"),
                                ),
                            ),
                            contrarian = "Some engineers argue benchmarks overstate real-world gains.",
                            cardCount = records.size.coerceAtLeast(1),
                            generatedAt = System.currentTimeMillis(),
                            cached = false,
                        ),
                        usage = dev.notesapp.core.FeedAiUsage(used = 4, limit = 100, remaining = 96),
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedBriefingResponse.serializer(), resp))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds/refetch-card") && method == "POST" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds/refetch-card")
                    val o = parseJson(body).obj ?: jobj()
                    refetchCardRequests.add(vid to o)
                    val resp = dev.notesapp.core.FeedRefetchCardResponse(
                        ok = true,
                        syncedAt = System.currentTimeMillis(),
                        updated = true,
                        commentCount = 12,
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedRefetchCardResponse.serializer(), resp))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds/logs") && method == "GET" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds/logs")
                    val kind = query.split('&').firstOrNull { it.startsWith("kind=") }?.removePrefix("kind=")
                    val allLogs = feedLogsByVault[vid].orEmpty()
                    val filtered = if (kind.isNullOrBlank()) allLogs else allLogs.filter { it.kind == kind }
                    val resp = dev.notesapp.core.FeedFetchLogsResponse(logs = filtered)
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedFetchLogsResponse.serializer(), resp))
                }
                purePath.startsWith("/api/vaults/") && purePath.endsWith("/feeds/logs") && method == "DELETE" -> {
                    val vid = purePath.removePrefix("/api/vaults/").removeSuffix("/feeds/logs")
                    feedLogsByVault[vid]?.clear()
                    Triple(200, "application/json", """{"ok":true}""")
                }
                purePath == "/api/feeds/taste" && method == "PUT" -> {
                    val o = parseJson(body).obj ?: jobj()
                    if (failNextTasteSave) {
                        failNextTasteSave = false
                        tasteRequests.add(o)
                        Triple(500, "application/json", """{"error":"Temporary taste save failure"}""")
                    } else {
                        var next = feedTasteProfile
                        o["lang"]?.str?.let { next = next.copy(lang = it) }
                        o["interestPrompt"]?.str?.let { next = next.copy(interestPrompt = it) }
                        o["autoDigest"]?.bool?.let { next = next.copy(autoDigest = it) }
                        o["autoDigestSources"]?.arr?.let { arr ->
                            next = next.copy(autoDigestSources = arr.mapNotNull { it.str })
                        }
                        o["autoSummarizePosts"]?.bool?.let { next = next.copy(autoSummarizePosts = it) }
                        o["autoSummarizePostSources"]?.arr?.let { arr ->
                            next = next.copy(autoSummarizePostSources = arr.mapNotNull { it.str })
                        }
                        o["autoSummarizeComments"]?.bool?.let { next = next.copy(autoSummarizeComments = it) }
                        o["autoSummarizeSources"]?.arr?.let { arr ->
                            next = next.copy(autoSummarizeSources = arr.mapNotNull { it.str })
                        }
                        fun weights(key: String) = o[key]?.obj?.mapValues { (it.value as kotlinx.serialization.json.JsonPrimitive).content.toDouble() }
                        weights("labelWeights")?.let { next = next.copy(labelWeights = it) }
                        weights("authorWeights")?.let { next = next.copy(authorWeights = it) }
                        if (o["dismissCheckIn"]?.bool == true) next = next.copy(checkinDismissedAt = System.currentTimeMillis())
                        if (o["resetLearned"]?.bool == true) {
                            next = next.copy(learnedLabels = emptyMap(), learnedAuthors = emptyMap(), learnedKinds = emptyMap())
                        }
                        feedTasteProfile = next
                        // Counted once it's saved, as tests wait for the count and then look at what was saved.
                        tasteRequests.add(o)
                        val resp = dev.notesapp.core.FeedTasteResponse(profile = feedTasteProfile)
                        Triple(200, "application/json", json.encodeToString(dev.notesapp.core.FeedTasteResponse.serializer(), resp))
                    }
                }
                purePath == "/api/feeds/digest/enrich" && method == "POST" -> {
                    val o = parseJson(body).obj ?: jobj()
                    enrichRequests.add(o)
                    val ids = o["cardIds"]?.arr?.mapNotNull { it.str } ?: emptyList()
                    val force = o["force"]?.bool == true
                    val reqLang = o["lang"]?.str ?: feedTasteProfile.lang.ifBlank { "en" }
                    val out = mutableListOf<dev.notesapp.core.FeedCardAi>()
                    var cacheHits = 0
                    var freshCount = 0
                    for (cid in ids) {
                        val existing = if (!force) feedCardAiByCard[cid] else null
                        if (existing != null) {
                            out.add(existing)
                            cacheHits++
                        } else {
                            val fresh = dev.notesapp.core.FeedCardAi(
                                cardId = cid,
                                vaultId = records[cid]?.vault_id ?: "",
                                lang = reqLang,
                                labels = listOf("Engineering", "AI"),
                                summary = if (force) "Fresh regenerated post summary for $cid." else "Concise AI summary for $cid.",
                                detailSummary = if (force) "Detailed refreshed breakdown for $cid." else "Detailed breakdown for $cid.",
                                kind = "deep-dive",
                                quality = 4,
                                updatedAt = System.currentTimeMillis(),
                            )
                            feedCardAiByCard[cid] = fresh
                            out.add(fresh)
                            freshCount++
                        }
                    }
                    val resp = dev.notesapp.core.EnrichFeedDigestResponse(
                        enriched = out,
                        cacheHits = cacheHits,
                        freshCount = freshCount,
                        remainingUnenriched = 0,
                        usage = dev.notesapp.core.FeedAiUsage(used = 3 + freshCount, limit = 100, remaining = 97 - freshCount),
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.EnrichFeedDigestResponse.serializer(), resp))
                }
                purePath == "/api/feeds/reads" && method == "PUT" -> {
                    val sent = (dev.notesapp.core.parseJson(body) as JsonObject)["reads"] as JsonArray
                    for (el in sent) {
                        val read = json.decodeFromJsonElement(dev.notesapp.core.FeedReadChange.serializer(), el)
                        if (read.at > (feedReads[read.cardId]?.at ?: 0L)) feedReads[read.cardId] = read
                    }
                    Triple(200, "application/json", """{"ok":true}""")
                }
                purePath == "/api/feeds/reads" -> {
                    val reads = JsonArray(feedReads.values.map { json.encodeToJsonElement(dev.notesapp.core.FeedReadChange.serializer(), it) })
                    Triple(200, "application/json", jobj("reads" to reads, "at" to j(System.currentTimeMillis())).toString())
                }
                purePath.startsWith("/api/gifs/") && method == "GET" -> {
                    val page = gifPages[query.substringAfter("pos=", "").substringBefore('&')]
                    if (page == null) Triple(502, "application/json", """{"error":"GIFs are away"}""")
                    else Triple(200, "application/json", json.encodeToString(dev.notesapp.core.GifSearchResponse.serializer(), page))
                }
                purePath == "/api/folder-invites" && method == "POST" -> {
                    val asked = parseJson(body).obj ?: JsonObject(emptyMap())
                    folderLinkRequests.add(asked)
                    val link = dev.notesapp.core.FolderInviteLink(
                        token = "tok", name = asked["name"].str.orEmpty(), vaultIds = asked["vaultIds"].arr?.mapNotNull { it.str }.orEmpty(),
                        role = asked["role"].str.orEmpty(), maxUses = 5, uses = 1,
                    )
                    Triple(200, "application/json", json.encodeToString(dev.notesapp.core.CreateFolderInviteResponse.serializer(), dev.notesapp.core.CreateFolderInviteResponse(link, listOf(link))))
                }
                purePath.startsWith("/api/attachments/") && method == "GET" ->
                    Triple(if (attachments.containsKey(purePath.removePrefix("/api/attachments/"))) 200 else 404, "application/octet-stream", "")
                purePath == "/api/drafts" && method == "GET" -> Triple(200, "application/json", """{"drafts":[],"at":1}""")
                purePath == "/api/drafts" && method == "PUT" -> Triple(200, "application/json", """{"ok":true}""")
                purePath == "/api/translations" && method == "GET" -> Triple(200, "application/json", """{"translations":[],"next":0,"more":false}""")
                purePath == "/api/translate/usage" && method == "GET" -> Triple(200, "application/json", """{"used":12,"limit":200,"day":"2026-12-16"}""")
                purePath == "/api/translate/batch" && method == "POST" -> Triple(200, "application/json", """{"results":[],"usage":{"used":12,"limit":200,"day":"2026-12-16"}}""")
                purePath == "/api/translate/text" && method == "POST" -> Triple(200, "application/json", """{"kind":"done","from":"en","to":"ja","pieces":["","こんにちは"],"sig":"sig-test","usage":{"used":13,"limit":200,"day":"2026-12-16"}}""")
                purePath.startsWith("/api/photo-places") -> Triple(200, "application/json", """{"places":[]}""")
                purePath.startsWith("/api/photo-vision") -> Triple(200, "application/json", """{"rows":[],"deleted":[]}""")
                purePath == "/api/reports/summary" -> Triple(200, "application/json", jobj("unread" to j(reports.count { it.unread })).toString())
                purePath == "/api/reports" && method == "GET" -> Triple(200, "application/json", jobj("reports" to JsonArray(reports.map { json.encodeToJsonElement(Report.serializer(), it) })).toString())
                purePath.startsWith("/api/reports/") && method == "GET" -> {
                    val rid = purePath.removePrefix("/api/reports/").toLongOrNull()
                    val found = reports.firstOrNull { it.id == rid }
                    if (found == null) Triple(404, "application/json", """{"error":"not found"}""")
                    else Triple(200, "application/json", json.encodeToString(Report.serializer(), found))
                }
                purePath == "/api/entry-reminders" && method == "GET" ->
                    Triple(200, "application/json", json.encodeToString(EntryRemindersResponse.serializer(), EntryRemindersResponse(reminders = reminders.toList(), serverNow = System.currentTimeMillis())))
                purePath == "/api/entry-reminders" && method == "POST" -> {
                    val b = parseJson(body).obj!!
                    val cardId = b["cardId"].str!!
                    val made = EntryReminderItem("rem-${requests.size}", cardId, b["vaultId"].str!!, activeAccount.id, b["remindAt"].long!!, b["scope"].str ?: "me", b["title"].str ?: "")
                    reminders.removeAll { it.cardId == cardId && it.scope == made.scope }
                    reminders.add(made)
                    Triple(200, "application/json", json.encodeToString(EntryReminderEnvelope.serializer(), EntryReminderEnvelope(made)))
                }
                purePath == "/api/entry-reminders/deliver-due" -> {
                    val due = reminders.count { it.remindAt <= System.currentTimeMillis() }
                    reminders.removeAll { it.remindAt <= System.currentTimeMillis() }
                    Triple(200, "application/json", """{"published":0,"reminded":$due}""")
                }
                purePath == "/api/versions" -> Triple(200, "application/json", """{"versions":[],"total":0}""")
                purePath == "/api/ai/apps" -> Triple(200, "application/json", """{"apps":[],"default_access":"off","settings":false}""")
                purePath == "/api/drive/storage" -> Triple(200, "application/json", """{"configured":false,"connected":false}""")
                purePath == "/api/account/summary" -> Triple(200, "application/json", """{"cards":${records.size},"vaults":${vaults.size}}""")
                purePath == "/api/config" -> Triple(200, "application/json", """{"googleClientId":""}""")
                purePath == "/api/auth/logout" -> Triple(200, "application/json", """{"ok":true}""")
                else -> Triple(200, "application/json", "{}")
            }
        }
    }

    override fun close() {
        closed = true
        runCatching { serverSocket.close() }
        acceptThread.interrupt()
        pool.shutdownNow()
    }
}

/** Resets app-wide singletons cleanly between Robolectric UI tests and creates a fresh `AppModel`. */
object NotesUiTestEnv {
    fun createModel(context: Context, server: FakeNotesHttpServer, liveActive: Boolean = false): AppModel {
        TestKeyStoreProvider.ensureInstalled()
        // What the last test left in memory, which starting an account would store again for this one to read.
        Drafts.forgetAccount(server.account.id)
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("vault_seen_${server.account.id}", Context.MODE_PRIVATE).edit().clear().commit()
        context.deleteDatabase("notes-${server.account.id}.sqlite")

        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)

        val model = AppModel(context, server.baseUrl)
        model.setLiveActive(liveActive)
        // Wait for AppModel.init's initial start() coroutine before calling signedIn so they don't race.
        waitUntil { model.phase != AppModel.Phase.loading }
        model.signedIn(SessionInfo(user = server.account, vaults = server.vaults.toList()), token = "test-token")
        waitUntil { model.loaded && model.syncStatus.state != SyncEngine.State.syncing }
        return model
    }

    fun waitUntil(timeoutMs: Long = 10_000L, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
            if (condition()) return
            Thread.sleep(15)
        }
        error("Timed out after ${timeoutMs}ms waiting for test condition")
    }

    fun waitUntilUi(composeRule: androidx.compose.ui.test.junit4.ComposeContentTestRule, timeoutMs: Long = 10_000L, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
            composeRule.waitForIdle()
            if (condition()) return
            Thread.sleep(20)
        }
        error("Timed out after ${timeoutMs}ms waiting for UI condition")
    }

    /** Runs a suspend block on a worker thread while keeping Robolectric's Main Looper pumping (avoids Main-thread deadlocks). */
    fun <T> awaitMainIdle(timeoutMs: Long = 10_000L, block: suspend () -> T): T {
        val result = java.util.concurrent.CompletableFuture<T>()
        val worker = Thread {
            try {
                result.complete(kotlinx.coroutines.runBlocking { block() })
            } catch (t: Throwable) {
                result.completeExceptionally(t)
            }
        }
        worker.isDaemon = true
        worker.start()
        waitUntil(timeoutMs) { result.isDone }
        return result.get()
    }

    fun tearDown(model: AppModel, server: FakeNotesHttpServer) {
        runCatching { model.setLiveActive(false) }
        runCatching { awaitMainIdle(2_000L) { model.sync?.stop() } }
        model.scope.cancel()
        runCatching { Shadows.shadowOf(Looper.getMainLooper()).idle() }
        server.close()
    }
}
