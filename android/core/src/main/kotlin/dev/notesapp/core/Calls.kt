package dev.notesapp.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import kotlin.math.max
import kotlin.math.roundToInt

// Structured call records, protocol DTOs, safety emoji verification, and the call SSE stream, matching Web's
// `src/domain/calls.ts`, `src/calls/protocol.ts`, and `src/calls/api.ts`.

/** A call history record stored in `Card.call`, shared by live app calls and imported Telegram calls. */
data class CallInfo(
    val kind: String, // "voice" | "video"
    val outcome: String, // "answered" | "missed" | "declined" | "cancelled" | "busy" | "started"
    val group: Boolean = false,
    val duration: Int? = null,
    val callId: String? = null,
    val participants: List<String>? = null,
) {
    val json: JsonObject
        get() {
            val fields = mutableMapOf<String, JsonElement>(
                "kind" to j(if (kind == "video") "video" else "voice"),
                "outcome" to j(outcome),
            )
            if (group) fields["group"] = j(true)
            if (duration != null && duration > 0) fields["duration"] = j(duration)
            callId?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["callId"] = j(it) }
            participants?.takeIf { it.isNotEmpty() }?.let { fields["participants"] = jstrings(it.take(Calls.MAX_PARTICIPANTS)) }
            return JsonObject(fields)
        }
}

data class CallPresentation(
    val title: String,
    val subtitle: String,
    val missed: Boolean,
)

@Serializable
data class CallParticipant(
    val userId: String = "",
    val peerId: String,
    val name: String,
    val picture: String? = null,
    val isGuest: Boolean? = null,
    val state: String, // "joined" | "declined" | "left"
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val video: Boolean = false,
    val screen: Boolean = false,
    val joinedAt: Long = 0L,
    val lastSeen: Long = 0L,
)

@Serializable
data class CallSession(
    val id: String,
    val vaultId: String,
    val vaultName: String = "",
    val kind: String = "voice", // "voice" | "video"
    val mode: String = "direct", // "direct" | "group"
    val dropIn: Boolean = false,
    val roomName: String? = null,
    val createdBy: String = "",
    val creatorName: String = "",
    val creatorPicture: String? = null,
    val state: String = "ringing", // "ringing" | "active" | "ended"
    val createdAt: Long = 0L,
    val answeredAt: Long? = null,
    val endedAt: Long? = null,
    val endReason: String? = null, // "ended" | "missed" | "declined" | "cancelled"
    val inviteToken: String? = null,
    val locked: Boolean = false,
    val waitingRoom: Boolean = false,
    val coHosts: List<String> = emptyList(),
    val participants: List<CallParticipant> = emptyList(),
)

@Serializable
data class PublicCallParticipant(
    val peerId: String,
    val name: String,
    val picture: String? = null,
    val isGuest: Boolean = false,
    val state: String, // "joined" | "declined" | "left"
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val video: Boolean = false,
    val screen: Boolean = false,
    val joinedAt: Long = 0L,
)

@Serializable
data class PublicCallSession(
    val id: String,
    val kind: String = "voice",
    val mode: String = "direct",
    val dropIn: Boolean = false,
    val roomName: String? = null,
    val hostName: String = "",
    val hostPicture: String? = null,
    val state: String = "ringing",
    val createdAt: Long = 0L,
    val answeredAt: Long? = null,
    val endedAt: Long? = null,
    val endReason: String? = null,
    val locked: Boolean = false,
    val waitingRoom: Boolean = false,
    val joinedCount: Int? = null,
    val participants: List<PublicCallParticipant> = emptyList(),
)

@Serializable
data class CallSignalEvent(
    val id: Long,
    val callId: String = "",
    val fromPeer: String,
    val fromUser: String = "",
    val toPeer: String? = null,
    val kind: String, // "offer" | "answer" | "ice" | "bye"
    val payload: JsonElement = JsonObject(emptyMap()),
    val createdAt: Long = 0L,
)

@Serializable
data class IceServerEntry(
    val urls: JsonElement,
    val username: String? = null,
    val credential: String? = null,
) {
    val urlList: List<String>
        get() = when (urls) {
            is JsonPrimitive -> urls.str?.takeIf { it.isNotBlank() }?.let(::listOf) ?: emptyList()
            is JsonArray -> urls.mapNotNull { it.str?.takeIf(String::isNotBlank) }
            else -> emptyList()
        }
}

/** Peer IDs of the participants currently in the call. */
val CallSession.joinedPeerIds: Set<String>
    get() = participants.filter { it.state == "joined" }.mapTo(HashSet()) { it.peerId }

/** Guests currently waiting in the waiting room for host/co-host approval. */
val CallSession.waitingParticipants: List<CallParticipant>
    get() = participants.filter { it.state == "waiting" }

/** Peer IDs of the participants currently in the call. */
val PublicCallSession.joinedPeerIds: Set<String>
    get() = participants.filter { it.state == "joined" }.mapTo(HashSet()) { it.peerId }

@Serializable internal data class CallIceResponse(val iceServers: List<IceServerEntry> = emptyList())
@Serializable internal data class ActiveCallsResponse(val calls: List<CallSession> = emptyList())
@Serializable internal data class CallSessionResponse(val call: CallSession)
@Serializable internal data class CallInviteResponse(val inviteToken: String, val call: CallSession)
@Serializable internal data class CallSignalPostResponse(val id: Long = 0L)
@Serializable internal data class PublicCallGetResponse(val call: PublicCallSession, val iceServers: List<IceServerEntry> = emptyList())
@Serializable internal data class PublicCallSessionResponse(val call: PublicCallSession)

object Calls {
    const val MAX_PARTICIPANTS = 20
    const val DEFAULT_STUN_URL = "stun:stun.cloudflare.com:3478"

    /** Used when the server's TURN/STUN list can't be fetched. */
    val DEFAULT_ICE_SERVERS = listOf(IceServerEntry(j(DEFAULT_STUN_URL)))

    private val VALID_OUTCOMES = setOf("answered", "missed", "declined", "cancelled", "busy", "started")

    /** 64 distinct emojis matching Web's `SAFETY_EMOJIS` byte-for-byte for cross-platform 4-emoji E2EE verification. */
    val SAFETY_EMOJIS = listOf(
        "🐶", "🐱", "🦊", "🐻", "🐼", "🦁", "🐸", "🐵",
        "🦉", "🦆", "🐧", "🐢", "🐙", "🦋", "🐝", "🐞",
        "🌸", "🌻", "🌲", "🌵", "🍀", "🍎", "🍋", "🍉",
        "🍓", "🥑", "🍕", "🍩", "☕", "🍵", "⚽", "🏀",
        "🎸", "🎺", "🎨", "🎯", "🚀", "✈️", "⛵", "🚲",
        "🚂", "🏠", "🏰", "⛺", "🌋", "🌙", "⭐", "☀️",
        "🌈", "❄️", "🔥", "💧", "💎", "🔑", "🔔", "🎁",
        "🎈", "📚", "✏️", "🧭", "⚓", "🧩", "🎲", "👑",
    )

    private val FINGERPRINT_RX = Regex("""^a=fingerprint:([^\r\n]+)""", RegexOption.MULTILINE)
    private val CALL_URL_RX = Regex("""(?:/call/|notesapp(?:-dev|-bench)?://call/)([A-Za-z0-9_-]{8,128})""")

    fun normalizeCallInfo(raw: JsonElement?): CallInfo? {
        val obj = raw as? JsonObject ?: return null
        val outcome = obj["outcome"].str?.takeIf { it in VALID_OUTCOMES } ?: return null
        val kind = if (obj["kind"].str == "video") "video" else "voice"
        val duration = obj["duration"].double?.takeIf { it.isFinite() && it > 0.0 }?.roundToInt()
        val callId = obj["callId"].str?.trim()?.takeIf { it.isNotEmpty() }
        val participants = obj["participants"].arr
            ?.mapNotNull { it.str?.trim()?.takeIf(String::isNotEmpty) }
            ?.take(MAX_PARTICIPANTS)
            ?.takeIf { it.isNotEmpty() }
        return CallInfo(
            kind = kind,
            outcome = outcome,
            group = obj["group"].bool == true,
            duration = duration,
            callId = callId,
            participants = participants,
        )
    }

    /** Deterministic card ID so multiple participants never create duplicate call history cards. */
    fun callCardId(callId: String): String = "call-$callId"

    /** Human-readable call duration: "42 s", "3 min 15 s", "1 h 4 min". */
    fun formatCallDuration(seconds: Int): String {
        val s = max(0, seconds)
        if (s < 60) return "$s s"
        val h = s / 3600
        val m = (s % 3600) / 60
        val rem = s % 60
        if (h > 0) return if (m > 0) "$h h $m min" else "$h h"
        return if (rem > 0) "$m min $rem s" else "$m min"
    }

    /** Timer format shown inside an active call overlay: "00:42", "1:04:09". */
    fun formatCallTimer(seconds: Int): String {
        val s = max(0, seconds)
        val two = { n: Int -> n.toString().padStart(2, '0') }
        val h = s / 3600
        val m = (s % 3600) / 60
        val sec = s % 60
        return if (h > 0) "$h:${two(m)}:${two(sec)}" else "${two(m)}:${two(sec)}"
    }

    fun callPresentation(call: CallInfo, outgoing: Boolean, callerName: String? = null): CallPresentation {
        val kindWord = if (call.kind == "video") "video call" else "voice call"
        if (call.group) {
            val title = if (call.kind == "video") "Group video call" else "Group voice call"
            val parts = mutableListOf<String>()
            call.duration?.takeIf { it > 0 }?.let { parts.add(formatCallDuration(it)) }
            call.participants?.takeIf { it.size > 1 }?.let { parts.add("${it.size} people") }
            if (parts.isEmpty() && !callerName.isNullOrBlank()) {
                parts.add("Started by ${if (outgoing) "you" else callerName}")
            }
            return CallPresentation(title, parts.joinToString(" · "), missed = false)
        }

        return when (call.outcome) {
            "missed" -> CallPresentation(
                title = if (outgoing) "Unanswered $kindWord" else "Missed $kindWord",
                subtitle = if (outgoing) "No answer" else "Tap to call back",
                missed = !outgoing,
            )
            "declined", "busy" -> CallPresentation(
                title = "Declined $kindWord",
                subtitle = if (call.outcome == "busy") "Busy" else "Declined",
                missed = false,
            )
            "cancelled" -> CallPresentation(
                title = if (outgoing) "Cancelled $kindWord" else "Missed $kindWord",
                subtitle = if (outgoing) "Cancelled" else "Tap to call back",
                missed = !outgoing,
            )
            else -> CallPresentation(
                title = if (outgoing) "Outgoing $kindWord" else "Incoming $kindWord",
                subtitle = call.duration?.takeIf { it > 0 }?.let(::formatCallDuration) ?: "Connected",
                missed = false,
            )
        }
    }

    /** Order-independent 4-emoji DTLS-SRTP verification code matching Web's `deriveCallSafetyEmojis`. */
    fun deriveCallSafetyEmojis(fingerprintA: String, fingerprintB: String): List<String> {
        val pair = listOf(fingerprintA.trim().lowercase(), fingerprintB.trim().lowercase()).sorted().joinToString("|")
        val digest = MessageDigest.getInstance("SHA-256").digest(pair.toByteArray(Charsets.UTF_8))
        return listOf(
            SAFETY_EMOJIS[digest[0].toInt() and 63],
            SAFETY_EMOJIS[digest[1].toInt() and 63],
            SAFETY_EMOJIS[digest[2].toInt() and 63],
            SAFETY_EMOJIS[digest[3].toInt() and 63],
        )
    }

    fun extractSdpFingerprint(sdp: String?): String? {
        if (sdp.isNullOrBlank()) return null
        return FINGERPRINT_RX.find(sdp)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
    }

    fun parseCallToken(raw: String?): String? {
        val s = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return CALL_URL_RX.find(s)?.groupValues?.getOrNull(1)
    }

    /** Summarizes an ended `CallSession` into a persisted `CallInfo` history record. */
    fun buildCallInfo(session: CallSession, now: Long = System.currentTimeMillis()): CallInfo {
        val seen = LinkedHashMap<String, String>()
        for (p in session.participants) {
            if ((p.state == "joined" || p.state == "left") && p.userId !in seen) {
                seen[p.userId.ifEmpty { p.peerId }] = p.name
            }
        }
        val names = seen.values.toList()
        val answered = session.answeredAt
        val outcome: String
        val duration: Int?
        if (answered != null) {
            outcome = "answered"
            val ended = session.endedAt ?: now
            duration = max(1, ((ended - answered) / 1000.0).roundToInt())
        } else {
            outcome = when (session.endReason) {
                "declined" -> "declined"
                "missed" -> "missed"
                else -> "cancelled"
            }
            duration = null
        }
        return CallInfo(
            kind = if (session.kind == "video") "video" else "voice",
            outcome = outcome,
            group = session.mode == "group",
            duration = duration,
            callId = session.id,
            participants = names.takeIf { it.size > 1 },
        )
    }
}

/**
 * Reconnecting SSE stream for one live call (authenticated member or public guest invite link).
 * Mirrors `LiveSync.kt` using `HttpURLConnection` with immediate disconnect on `stop()`.
 */
class CallEventStream(
    private val buildUrl: (after: Long) -> String,
    private val bearerToken: String?,
    private val scope: CoroutineScope,
    private val onStateJson: (String) -> Boolean, // returns true if call ended
    private val onSignal: (CallSignalEvent) -> Unit,
    private val onFatalClose: ((Int) -> Unit)? = null,
) {
    private var job: Job? = null
    @Volatile private var open: HttpURLConnection? = null
    @Volatile private var lastSignalId = 0L

    fun start() {
        if (job?.isActive == true) return
        job = scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        job?.cancel()
        job = null
        runCatching { open?.disconnect() }
        open = null
    }

    /** Immediately tears down the current socket after a Wi-Fi / 5G switch so SSE reconnects right away. */
    fun reconnectNow() {
        runCatching { open?.disconnect() }
    }

    private suspend fun loop() {
        var backoffMs = 500L
        val ctx = currentCoroutineContext()
        while (ctx.isActive) {
            var gotDone = false
            var ended = false
            var conn: HttpURLConnection? = null
            try {
                val url = URI(buildUrl(lastSignalId)).toURL()
                conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    if (!bearerToken.isNullOrBlank()) setRequestProperty("Authorization", "Bearer $bearerToken")
                    setRequestProperty("Accept", "text/event-stream")
                    connectTimeout = 10_000
                    readTimeout = 35_000
                }
                open = conn
                if (!ctx.isActive) break
                val code = conn.responseCode
                if (code == 200) {
                    BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                        var currentEvent = ""
                        while (ctx.isActive) {
                            val line = reader.readLine() ?: break
                            when {
                                line.startsWith("event:") -> currentEvent = line.substring(6).trim()
                                line.startsWith("data:") -> {
                                    val raw = line.substring(5).trim()
                                    when (currentEvent) {
                                        "done" -> {
                                            gotDone = true
                                            backoffMs = 500L
                                        }
                                        "state" -> {
                                            if (runCatching { onStateJson(raw) }.getOrDefault(false)) {
                                                ended = true
                                                break
                                            }
                                        }
                                        "signal" -> {
                                            runCatching {
                                                json.decodeFromString(CallSignalEvent.serializer(), raw)
                                            }.onSuccess { sig ->
                                                if (sig.id > lastSignalId) lastSignalId = sig.id
                                                onSignal(sig)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else if (code in FATAL_HTTP_CODES) {
                    onFatalClose?.invoke(code)
                    break
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Reconnect with gentle backoff unless stopped.
            } finally {
                runCatching { conn?.disconnect() }
                if (open === conn) open = null
            }
            if (ended || !ctx.isActive) break
            val wait = if (gotDone) 120L else backoffMs
            if (!gotDone) backoffMs = minOf(backoffMs * 2L, 5_000L)
            delay(wait)
        }
    }

    companion object {
        private val FATAL_HTTP_CODES = setOf(401, 403, 404, 410)

        fun forMember(
            site: String,
            token: String,
            callId: String,
            peerId: String,
            scope: CoroutineScope,
            onState: (CallSession) -> Unit,
            onSignal: (CallSignalEvent) -> Unit,
            onFatalClose: ((Int) -> Unit)? = null,
        ): CallEventStream {
            val base = site.trimEnd('/')
            val encId = URLEncoder.encode(callId, "UTF-8").replace("+", "%20")
            val encPeer = URLEncoder.encode(peerId, "UTF-8").replace("+", "%20")
            return CallEventStream(
                buildUrl = { after -> "$base/api/calls/$encId/events?peer=$encPeer&after=$after" },
                bearerToken = token,
                scope = scope,
                onStateJson = { raw ->
                    val s = json.decodeFromString(CallSession.serializer(), raw)
                    onState(s)
                    s.state == "ended"
                },
                onSignal = onSignal,
                onFatalClose = onFatalClose,
            )
        }

        fun forGuest(
            site: String,
            inviteToken: String,
            peerId: String,
            scope: CoroutineScope,
            onState: (PublicCallSession) -> Unit,
            onSignal: (CallSignalEvent) -> Unit,
            onFatalClose: ((Int) -> Unit)? = null,
        ): CallEventStream {
            val base = site.trimEnd('/')
            val encTok = URLEncoder.encode(inviteToken, "UTF-8").replace("+", "%20")
            val encPeer = URLEncoder.encode(peerId, "UTF-8").replace("+", "%20")
            return CallEventStream(
                buildUrl = { after -> "$base/api/public/calls/$encTok/events?peer=$encPeer&after=$after" },
                bearerToken = null,
                scope = scope,
                onStateJson = { raw ->
                    val s = json.decodeFromString(PublicCallSession.serializer(), raw)
                    onState(s)
                    s.state == "ended"
                },
                onSignal = onSignal,
                onFatalClose = onFatalClose,
            )
        }
    }
}
