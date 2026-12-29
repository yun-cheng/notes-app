package dev.notesapp.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder

sealed class ApiError(message: String) : Exception(message) {
    /** The server couldn't be reached. */
    class Offline : ApiError("offline")
    /** The session is gone; sign in again. */
    class SignedOut : ApiError("signed out")
    class Status(val code: Int, val error: String? = null) : ApiError(error ?: "status $code")
}

/** What sync needs from the server. Replaced by a fake in tests. */
interface SyncApi {
    suspend fun push(records: List<CardRecord>): List<PushResult>
    suspend fun pull(since: Long): PullResponse
    suspend fun vaults(): List<Vault>
    suspend fun shared(): SharedResponse
    suspend fun syncCreateVault(changes: VaultChanges): Vault? = null
    suspend fun syncUpdateVault(id: String, changes: VaultChanges): Vault? = null
    suspend fun syncSetAiDefaultAccess(access: String): List<Vault>? = null
    suspend fun syncSaveChatFolders(folders: List<ChatFolder>): List<ChatFolder>? = null
}

/** One request and its answer, so tests and the app can carry them their own way. */
data class HttpRequest(val method: String, val url: String, val headers: Map<String, String>, val body: ByteArray?)
/** `paused` is the answer's `AppPause.PAUSED` header. */
data class HttpResponse(val status: Int, val body: ByteArray, val paused: String? = null)

fun interface Transport { fun send(request: HttpRequest): HttpResponse }

/** Plain `HttpURLConnection`, which on Android takes PATCH as well. */
object UrlConnectionTransport : Transport {
    override fun send(request: HttpRequest): HttpResponse {
        val connection = URI(request.url).toURL().openConnection() as HttpURLConnection
        try {
            try {
                connection.requestMethod = request.method
            } catch (_: java.net.ProtocolException) {
                // A desktop JVM refuses PATCH; set it anyway, as Android's does.
                HttpURLConnection::class.java.getDeclaredField("method").apply { isAccessible = true }.set(connection, request.method)
            }
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.instanceFollowRedirects = true
            for ((k, v) in request.headers) connection.setRequestProperty(k, v)
            if (request.body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(request.body.size)
                connection.outputStream.use { it.write(request.body) }
            }
            val status = connection.responseCode
            val bytes = (if (status >= 400) connection.errorStream else connection.inputStream)?.use { it.readBytes() } ?: ByteArray(0)
            return HttpResponse(status, bytes, connection.getHeaderField(AppPause.PAUSED))
        } finally {
            connection.disconnect()
        }
    }
}

@Serializable data class VaultMember(
    val user_id: String,
    val name: String,
    val email: String,
    val role: String,
    val locked: Boolean = false,
    val key: MemberKey? = null,
    val picture: String? = null,
    val anonymous: Boolean? = null,
    val isYou: Boolean? = null,
)
@Serializable data class MemberKey(val public: String, val given: Boolean)
@Serializable data class VaultInvite(val email: String, val role: String)
@Serializable data class VaultPeople(val members: List<VaultMember>, val invites: List<VaultInvite>)

/** An active revocable invite link for joining a shared space. */
@Serializable data class VaultInviteLink(
    val token: String,
    val role: String,
    val allowAnonymous: Boolean = false,
    val createdAt: Long = 0L,
    val expiresAt: Long? = null,
    val maxUses: Int? = null,
    val useCount: Int = 0,
)

@Serializable data class VaultInviteLinksResponse(val links: List<VaultInviteLink> = emptyList())
@Serializable data class CreateVaultInviteLinkResponse(val link: VaultInviteLink, val links: List<VaultInviteLink> = emptyList())

/** Preview returned by `GET /api/join/:token` before accepting an invite link. */
@Serializable data class InviteLinkPreview(
    val vaultName: String,
    val inviterName: String,
    val role: String,
    val allowAnonymous: Boolean = false,
    val suggestedAlias: String? = null,
    val encrypted: Boolean = false,
    val membersNeedPin: Boolean = false,
    val membersCount: Int = 1,
)

/** Result returned by `POST /api/join/:token` after joining a space. */
@Serializable data class JoinInviteResult(
    val vaultId: String,
    val vaultName: String,
    val role: String,
    val alreadyMember: Boolean = false,
    val anonymous: Boolean? = null,
    val alias: String? = null,
    val aliasId: String? = null,
    val encrypted: Boolean = false,
    val membersNeedPin: Boolean = false,
)

@Serializable data class SharePerson(val user_id: String, val name: String, val email: String, val role: String)
@Serializable data class ShareInvite(val email: String, val role: String)
@Serializable data class ShareVault(val vault_id: String, val name: String, val role: String, val members: Int)
@Serializable data class ShareLink(val token: String, val created_at: Long, val expires_at: Long? = null)
@Serializable data class CardShares(val people: List<SharePerson>, val invites: List<ShareInvite>, val vaults: List<ShareVault>, val links: List<ShareLink>)

@Serializable data class CardComment(val id: String, val author_id: String, val author: String, val body: String, val created_at: Long, val resolved_at: Long? = null)
@Serializable data class VersionInfo(val id: Long, val started_at: Long, val saved_at: Long, val author: String? = null, val via: String? = null)
@Serializable data class VersionResponse(val id: Long, val started_at: Long, val saved_at: Long, val author: String? = null, val via: String? = null, val payload: String)

/** What a link's page says about itself, for a preview card. Only `url` is certain. */
@Serializable data class LinkPreview(val url: String, val title: String? = null, val description: String? = null, val image: String? = null, val site: String? = null)

@Serializable data class VaultComment(val id: String, val card_id: String, val body: String)
@Serializable data class DriveStorage(val used: Long, val limit: Long? = null, val drive: Long? = null)
@Serializable data class DriveStorageStatus(
    val configured: Boolean,
    val connected: Boolean,
    val email: String? = null,
    val storage: DriveStorage? = null,
    val appBytes: Long = 0,
    val failed: Boolean? = null,
)
@Serializable data class ConnectedApp(val id: String, val name: String, val created_at: Long, val last_used_at: Long? = null)
@Serializable data class OwnedVault(val id: String, val name: String, val cards: Int, val others: Int)
@Serializable data class DeleteVaultResult(val deleted: Boolean = true, val files: Int = 0)
/** What deleting an account would take: the vaults it owns, with their entries and other members. */
@Serializable data class AccountSummary(val vaults: List<OwnedVault>, val joined: Int)

@Serializable data class DraftChange(val kind: String, val key: String, val value: JsonElement)
@Serializable data class ServerDraft(val kind: String, val key: String, val value: JsonElement? = null, val at: Long)

@Serializable data class Pairing(val pair: String, val code: String)

@Serializable data class AiAppsInfo(val apps: List<ConnectedApp>, val default_access: String? = null, val settings: Boolean? = null)
@Serializable data class AiSettingsUpdate(val default_access: String, val vaults: List<Vault>)

/** Snapshot carried on the newest unencrypted AI version of a card so AI Activity can offer inline Undo. */
@Serializable data class AiCardUndoData(
    val started_at: Long,
    val after_payload: String,
    val after_deleted: Boolean,
    val before: RecentVersion.Before? = null,
)

/** One card or settings change made by an AI app, as returned by `GET /api/ai/activity`. */
@Serializable data class AiActivityItem(
    val kind: String, // "card" | "setting"
    val id: String,
    val at: Long,
    val via: String,
    // Card fields (present when kind == "card")
    val action: String? = null, // "created" | "edited" | "trashed" | "restored"
    val card_id: String? = null,
    val version_id: Long? = null,
    val vault_id: String? = null,
    val vault_name: String? = null,
    val title: String? = null,
    val card_type: String? = null,
    val deleted: Boolean = false,
    val locked: Boolean = false,
    val undo: AiCardUndoData? = null,
    // Setting fields (present when kind == "setting")
    val change: SettingsChange? = null,
    val is_latest: Boolean? = null,
) {
    fun toRecentVersion(): RecentVersion? {
        val u = undo ?: return null
        val cid = card_id ?: return null
        val vid = vault_id ?: return null
        val verId = version_id ?: return null
        return RecentVersion(
            id = verId,
            card_id = cid,
            vault_id = vid,
            started_at = u.started_at,
            saved_at = at,
            author = null,
            via = via,
            payload = u.after_payload,
            deleted = u.after_deleted,
            before = u.before,
            mine = true,
            device = null,
        )
    }
}

@Serializable data class AiActivityResponse(
    val items: List<AiActivityItem> = emptyList(),
    val counts_7d: Map<String, Int> = emptyMap(),
)

/** Account-level reciprocal chat privacy settings and custom avatar state. */
@Serializable data class ChatPrivacy(
    val shareOnline: Boolean = true,
    val shareRead: Boolean = true,
    val avatar: String? = null,
    val googlePicture: String? = null,
)

/** Per-member live presence & read-receipt state inside a shared space. */
@Serializable data class SpaceMemberPresence(
    val id: String,
    val name: String,
    val picture: String? = null,
    val anonymous: Boolean? = null,
    val isYou: Boolean? = null,
    val online: Boolean? = null,
    val lastSeenAt: Long? = null,
    val readAt: Long? = null,
)

@Serializable data class TypingMember(val id: String, val name: String)

/** Live presence, typing indicators, and read receipts for a shared space. */
@Serializable data class SpacePresenceResponse(
    val shareOnline: Boolean = true,
    val shareRead: Boolean = true,
    val members: List<SpaceMemberPresence> = emptyList(),
    val typing: List<TypingMember> = emptyList(),
)

@Serializable data class OnlineSpacesResponse(
    val onlineVaultIds: List<String> = emptyList(),
    val shareOnline: Boolean = true,
)

/**
 * What a vault's settings change: its name, this account's PIN, whether it's hidden, AI access, encryption. A field
 * left null is left out; `clearPin` and `clearEncryption` send null to clear them.
 */
@Serializable
data class VaultChanges(
    val id: String? = null, val name: String? = null, val pin: JsonElement? = null, val clearPin: Boolean = false, val hidden: Boolean? = null,
    val locked_display: LockedDisplay? = null, val clearLockedDisplay: Boolean = false,
    val ai_access: String? = null,
    val cloud_translate: Boolean? = null,
    val photo_ocr: Boolean? = null,
    val encryption: JsonElement? = null, val clearEncryption: Boolean = false, val members_need_pin: Boolean? = null,
    val notify: VaultNotify? = null, val clearNotify: Boolean = false,
    val chat: VaultChatSettings? = null, val clearChat: Boolean = false,
    val pinned_at: Long? = null, val clearPinnedAt: Boolean = false,
    val archived_at: Long? = null, val clearArchivedAt: Boolean = false,
) {
    val json: JsonObject get() = jobj(
        "id" to id?.let(::j), "name" to name?.let(::j), "pin" to (if (clearPin) JsonNull else pin), "hidden" to hidden?.let(::j),
        "locked_display" to (if (clearLockedDisplay) JsonNull else locked_display?.let { dev.notesapp.core.json.encodeToJsonElement(LockedDisplay.serializer(), it) }),
        "ai_access" to ai_access?.let(::j),
        "cloud_translate" to cloud_translate?.let(::j),
        "photo_ocr" to photo_ocr?.let(::j),
        "encryption" to (if (clearEncryption) JsonNull else encryption), "members_need_pin" to members_need_pin?.let(::j),
        "notify" to (if (clearNotify) JsonNull else notify?.let { dev.notesapp.core.json.encodeToJsonElement(VaultNotify.serializer(), it) }),
        "chat" to (if (clearChat) JsonNull else chat?.let { dev.notesapp.core.json.encodeToJsonElement(VaultChatSettings.serializer(), it) }),
        "pinned_at" to (if (clearPinnedAt) JsonNull else pinned_at?.let(::j)),
        "archived_at" to (if (clearArchivedAt) JsonNull else archived_at?.let(::j)),
    )

    private fun <T> mergeClearable(cur: T?, curClear: Boolean, next: T?, nextClear: Boolean): Pair<T?, Boolean> {
        val value = when {
            nextClear -> null
            next != null -> next
            else -> cur
        }
        val cleared = next == null && (nextClear || curClear)
        return value to cleared
    }

    fun merging(other: VaultChanges): VaultChanges {
        val (nextPin, nextClearPin) = mergeClearable(pin, clearPin, other.pin, other.clearPin)
        val (nextLockedDisplay, nextClearLockedDisplay) = mergeClearable(locked_display, clearLockedDisplay, other.locked_display, other.clearLockedDisplay)
        val (nextEnc, nextClearEnc) = mergeClearable(encryption, clearEncryption, other.encryption, other.clearEncryption)
        val (nextNotify, nextClearNotify) = mergeClearable(notify, clearNotify, other.notify, other.clearNotify)
        val (nextChat, nextClearChat) = mergeClearable(chat, clearChat, other.chat, other.clearChat)
        val (nextPinned, nextClearPinned) = mergeClearable(pinned_at, clearPinnedAt, other.pinned_at, other.clearPinnedAt)
        val (nextArchived, nextClearArchived) = mergeClearable(archived_at, clearArchivedAt, other.archived_at, other.clearArchivedAt)
        return VaultChanges(
            id = other.id ?: id,
            name = other.name ?: name,
            pin = nextPin, clearPin = nextClearPin,
            hidden = other.hidden ?: hidden,
            locked_display = nextLockedDisplay, clearLockedDisplay = nextClearLockedDisplay,
            ai_access = other.ai_access ?: ai_access,
            cloud_translate = other.cloud_translate ?: cloud_translate,
            photo_ocr = other.photo_ocr ?: photo_ocr,
            encryption = nextEnc, clearEncryption = nextClearEnc,
            members_need_pin = other.members_need_pin ?: members_need_pin,
            notify = nextNotify, clearNotify = nextClearNotify,
            chat = nextChat, clearChat = nextClearChat,
            pinned_at = nextPinned, clearPinnedAt = nextClearPinned,
            archived_at = nextArchived, clearArchivedAt = nextClearArchived,
        )
    }
}

/** The notes server over HTTPS, signed in with a bearer token, as the Swift app's `ServerAPI` and the web's `http.ts`. */
class ServerApi(
    val site: String = PRODUCTION,
    val token: String?,
    /** Which device this is, sent with each push, so history can tell this device's changes from the others'. */
    var device: Pair<String, String>? = null,
    private val transport: Transport = UrlConnectionTransport,
) : SyncApi {
    companion object {
        const val PRODUCTION = "https://notes-app.yuncheng-dev.workers.dev"
        /** A file bigger than this goes up in pieces, which can pick up where they left off. */
        private const val WHOLE_BYTES = 5 * 1024 * 1024
        private const val UPLOAD_PIECE = 8 * 1024 * 1024
        fun part(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20").replace("%7E", "~").replace("*", "%2A")
        fun card(id: String) = "/cards/${part(id)}"
        fun vault(id: String) = "/vaults/${part(id)}"
        fun query(items: List<Pair<String, String>>) = if (items.isEmpty()) "" else "?" + items.joinToString("&") { "${part(it.first)}=${part(it.second)}" }
    }

    suspend fun send(path: String, method: String = "GET", raw: ByteArray? = null, type: String = "application/json", headers: Map<String, String> = emptyMap()): HttpResponse {
        val h = mutableMapOf("Content-Type" to type)
        h.putAll(headers)
        token?.let { h["Authorization"] = "Bearer $it" }
        device?.let { h["X-Device-Id"] = it.first; h["X-Device-Name"] = it.second }
        AppPause.app?.let { h[AppPause.HEADER] = it }
        val request = HttpRequest(method, site.trimEnd('/') + "/api" + path, h, raw)
        val response = try {
            withContext(Dispatchers.IO) { transport.send(request) }
        } catch (_: IOException) {
            Trail.note("request", "$method ${Trail.plainRequest(path)} didn’t get through")
            throw ApiError.Offline()
        }
        AppPause.heard(response.paused)
        if (response.status !in 200..299) Trail.note("request", "$method ${Trail.plainRequest(path)} answered ${response.status}")
        if (response.status == 401) throw ApiError.SignedOut()
        return response
    }

    suspend fun send(path: String, method: String, body: JsonElement): HttpResponse = send(path, method, body.toString().toByteArray())

    private suspend fun sendPublic(path: String, method: String = "GET", body: JsonElement? = null): HttpResponse {
        val h = if (body != null) mapOf("Content-Type" to "application/json") else emptyMap()
        val request = HttpRequest(method, site.trimEnd('/') + "/api" + path, h, body?.toString()?.toByteArray())
        val response = try {
            withContext(Dispatchers.IO) { transport.send(request) }
        } catch (_: IOException) {
            throw ApiError.Offline()
        }
        return ok(response)
    }

    private suspend fun <T> jsonPublic(ser: KSerializer<T>, path: String, method: String = "GET", body: JsonElement? = null): T {
        val r = sendPublic(path, method, body)
        return withContext(Dispatchers.Default) {
            runCatching { json.decodeFromString(ser, r.body.decodeToString()) }.getOrNull()
        } ?: throw ApiError.Status(200, "unreadable")
    }

    private fun errorOf(r: HttpResponse) = runCatching { parseJson(r.body.decodeToString())["error"].str }.getOrNull()

    private fun ok(r: HttpResponse): HttpResponse {
        if (r.status !in 200..299) throw ApiError.Status(r.status, errorOf(r))
        return r
    }

    // Replies are read off the main thread: a pull of hundreds of cards, or the list of thousands of photos and files,
    // takes a while to parse, and the app calls the server from the main thread.
    suspend fun obj(path: String, method: String = "GET", body: JsonElement? = null): JsonElement {
        val r = ok(if (body == null && method == "GET") send(path) else send(path, method, body ?: JsonObject(emptyMap())))
        return withContext(Dispatchers.Default) { parseJson(r.body.decodeToString()) } ?: throw ApiError.Status(200, "unreadable")
    }

    suspend fun <T> json(ser: KSerializer<T>, path: String, method: String = "GET", body: JsonElement? = null): T {
        val r = ok(if (body == null && method == "GET") send(path) else send(path, method, body ?: JsonObject(emptyMap())))
        return withContext(Dispatchers.Default) {
            runCatching { json.decodeFromString(ser, r.body.decodeToString()) }.getOrNull()
        } ?: throw ApiError.Status(200, "unreadable")
    }

    private suspend fun <T> list(ser: KSerializer<T>, key: String, path: String, method: String = "GET", body: JsonElement? = null): List<T> {
        val o = obj(path, method, body)
        return withContext(Dispatchers.Default) { json.decodeFromJsonElement(ListSerializer(ser), o[key] ?: JsonArray(emptyList())) }
    }

    // Sync

    override suspend fun push(records: List<CardRecord>): List<PushResult> {
        val body = jobj("records" to json.encodeToJsonElement(ListSerializer(CardRecord.serializer()), records))
        return obj("/sync/push", "POST", body)["results"].arr?.mapNotNull { it.obj?.let(PushResult::from) }.orEmpty()
    }

    override suspend fun pull(since: Long) = json(PullResponse.serializer(), "/sync/pull?since=$since")
    suspend fun me() = json(SessionInfo.serializer(), "/me")
    override suspend fun vaults() = me().vaults
    override suspend fun shared() = json(SharedResponse.serializer(), "/shared")

    // Signing in through the browser

    sealed class Claim {
        data object Pending : Claim()
        data object Expired : Claim()
        data class SignedIn(val info: SessionInfo, val token: String) : Claim()
    }

    /** The web app's Google client ID: a sign-in on the device names it, so the server accepts the token it gets. */
    suspend fun googleClientId(): String = obj("/config")["googleClientId"].str.orEmpty()

    /** Optional public analytics & crash-reporting endpoints configured on the server (`/api/config`). */
    suspend fun telemetryConfig(): TelemetryConfig {
        val o = obj("/config")
        return TelemetryConfig(
            posthogKey = o["posthogKey"].str,
            posthogHost = o["posthogHost"].str ?: "https://us.i.posthog.com",
            sentryDsn = o["sentryDsn"].str,
        )
    }

    /** Sends a batch of allowlisted anonymous product events (`POST /api/telemetry/events`). */
    suspend fun sendTelemetryEvents(platform: String, events: List<TelemetryEvent>) {
        if (events.isEmpty()) return
        val items = events.map { ev ->
            jobj(
                "event" to j(ev.event),
                "route" to ev.route?.let { j(it) },
                "count" to j(ev.count),
            )
        }
        ok(send("/telemetry/events", "POST", jobj("platform" to j(platform), "events" to JsonArray(items))))
    }

    /** Sends a scrubbed client crash/error rollup (`POST /api/telemetry/errors`). */
    suspend fun sendTelemetryError(platform: String, appVersion: String, route: String, errorName: String, message: String) {
        ok(
            send(
                "/telemetry/errors",
                "POST",
                jobj(
                    "platform" to j(platform),
                    "appVersion" to j(appVersion),
                    "route" to j(route),
                    "errorName" to j(errorName),
                    "message" to j(message),
                ),
            ),
        )
    }

    /** Fetches resolved developer + user feature flags (`GET /api/me/features`). */
    suspend fun features(): UserFeaturesState = json(UserFeaturesState.serializer(), "/me/features")

    // Entry reminders & scheduled messages

    suspend fun entryReminders(vaultId: String? = null): EntryRemindersResponse {
        val q = vaultId?.takeIf { it.isNotBlank() }?.let { "?vaultId=${part(it)}" }.orEmpty()
        return json(EntryRemindersResponse.serializer(), "/entry-reminders$q")
    }

    suspend fun createEntryReminder(
        cardId: String,
        vaultId: String,
        remindAt: Long,
        scope: String = "me",
        title: String = "",
    ): EntryReminderItem =
        json(
            EntryReminderEnvelope.serializer(),
            "/entry-reminders",
            "POST",
            jobj(
                "cardId" to j(cardId),
                "vaultId" to j(vaultId),
                "remindAt" to j(remindAt),
                "scope" to j(scope),
                "title" to j(title),
            ),
        ).reminder

    suspend fun updateEntryReminder(
        id: String,
        remindAt: Long? = null,
        scope: String? = null,
    ): EntryReminderItem {
        val fields = mutableListOf<Pair<String, JsonElement>>()
        if (remindAt != null) fields.add("remindAt" to j(remindAt))
        if (scope != null) fields.add("scope" to j(scope))
        return json(
            EntryReminderEnvelope.serializer(),
            "/entry-reminders/${part(id)}",
            "PATCH",
            JsonObject(fields.toMap()),
        ).reminder
    }

    suspend fun deleteEntryReminder(id: String) {
        ok(send("/entry-reminders/${part(id)}", "DELETE"))
    }

    suspend fun deliverDueEntryReminders(): DeliverDueResponse =
        json(DeliverDueResponse.serializer(), "/entry-reminders/deliver-due", "POST", JsonObject(emptyMap()))

    suspend fun scheduleCard(
        vaultId: String,
        sendAt: Long,
        payload: String,
        id: String? = null,
        remind: Boolean = false,
        remindScope: String = "me",
    ): ScheduledCardItem {
        val fields = mutableMapOf<String, JsonElement>(
            "vaultId" to j(vaultId),
            "sendAt" to j(sendAt),
            "payload" to j(payload),
            "remind" to j(remind),
            "remindScope" to j(remindScope),
        )
        if (!id.isNullOrBlank()) fields["id"] = j(id)
        return json(ScheduledCardEnvelope.serializer(), "/scheduled-cards", "POST", JsonObject(fields)).scheduled
    }

    suspend fun updateScheduledCard(
        id: String,
        sendAt: Long? = null,
        payload: String? = null,
        remind: Boolean? = null,
        remindScope: String? = null,
    ): ScheduledCardItem {
        val fields = mutableMapOf<String, JsonElement>()
        if (sendAt != null) fields["sendAt"] = j(sendAt)
        if (payload != null) fields["payload"] = j(payload)
        if (remind != null) fields["remind"] = j(remind)
        if (remindScope != null) fields["remindScope"] = j(remindScope)
        return json(ScheduledCardEnvelope.serializer(), "/scheduled-cards/${part(id)}", "PATCH", JsonObject(fields)).scheduled
    }

    suspend fun publishScheduledCardNow(id: String): String =
        json(SendScheduledNowResponse.serializer(), "/scheduled-cards/${part(id)}/send-now", "POST").cardId

    suspend fun cancelScheduledCard(id: String) {
        ok(send("/scheduled-cards/${part(id)}", "DELETE"))
    }

    /** Saves user feature overrides and/or usage goals (`PUT /api/me/features`). */
    suspend fun updateFeatures(
        overrides: Map<String, Boolean>? = null,
        goals: List<String>? = null,
    ): UserFeaturesState {
        val pairs = mutableListOf<Pair<String, JsonElement?>>()
        if (overrides != null) {
            pairs.add("overrides" to JsonObject(overrides.mapValues { j(it.value) }))
        }
        if (goals != null) {
            pairs.add("goals" to JsonArray(goals.map { j(it) }))
        }
        return json(UserFeaturesState.serializer(), "/me/features", "PUT", jobj(*pairs.toTypedArray()))
    }

    /** Trades the ID token from the device's own Google account picker for this device's session. */
    suspend fun signInWithGoogle(idToken: String): Claim.SignedIn {
        val info = json(SessionInfo.serializer(), "/auth/google", "POST", jobj("credential" to j(idToken), "token" to j(true)))
        return Claim.SignedIn(info, info.token ?: throw ApiError.Status(200))
    }

    suspend fun startPairing() = json(Pairing.serializer(), "/auth/pair/start", "POST", jobj())

    /**
     * The page the browser opens to approve this device; it comes back to the app at `notesapp://paired`, or at
     * `notesapp-dev://paired` for a dev build (`dev` true), which is installed beside the released app.
     */
    fun pairingPage(p: Pairing, dev: Boolean = false) = site.trimEnd('/') + "/pair" + query(listOf("p" to p.pair, "return" to if (dev) "app-dev" else "app"))

    suspend fun claim(p: Pairing): Claim {
        val r = send("/auth/pair/claim", "POST", jobj("pair" to j(p.pair), "token" to j(true)))
        return when (r.status) {
            202 -> Claim.Pending
            200 -> {
                val info = json.decodeFromString(SessionInfo.serializer(), r.body.decodeToString())
                Claim.SignedIn(info, info.token ?: throw ApiError.Status(200))
            }
            else -> Claim.Expired
        }
    }

    /** Whether the server is on this computer (`npm run dev`; the emulator's 10.0.2.2 too), where a dev build can sign in to the demo. */
    val isLocal: Boolean
        get() = runCatching { URI(site).host }.getOrNull()?.let { it == "localhost" || it == "127.0.0.1" || it == "10.0.2.2" || it.endsWith(".local") } == true

    /**
     * Signs in to the demo account `npm run demo` made (or Sam's, the other side of what it shares), as the web's /demo
     * does: only the dev server answers, with a session of the app's own.
     */
    suspend fun demoSession(sam: Boolean = false): Claim.SignedIn {
        val info = json(SessionInfo.serializer(), "/demo-session/app" + if (sam) "?as=sam" else "", "POST", jobj())
        return Claim.SignedIn(info, info.token ?: throw ApiError.Status(200))
    }

    suspend fun signOut() { runCatching { send("/auth/logout", "POST", jobj()) } }

    // Vaults

    suspend fun createVault(c: VaultChanges) = json(Vault.serializer(), "/vaults", "POST", c.json)
    suspend fun updateVault(id: String, c: VaultChanges) = json(Vault.serializer(), vault(id), "PATCH", c.json)
    /** Deletes a space for everyone in it, by its owner, and its photos and files from Drive too if asked. */
    suspend fun deleteVault(id: String, fromDrive: Boolean = false) =
        json(DeleteVaultResult.serializer(), vault(id) + if (fromDrive) "?files=1" else "", "DELETE")
    /**
     * Opens a timed AI session on an owner's non-encrypted space for `minutes` (5, 15, or 30), or with `extend` adds
     * them to the time left of an active one (at most an hour from now).
     */
    suspend fun startAiSession(id: String, access: String, minutes: Int, extend: Boolean = false): Vault =
        json(
            Vault.serializer(), vault(id) + "/ai-session", "POST",
            jobj("access" to j(access), "minutes" to j(minutes), "extend" to (if (extend) j(true) else null)),
        )
    /** Ends a space's timed AI session now. */
    suspend fun revokeAiSession(id: String): Vault =
        json(Vault.serializer(), vault(id) + "/ai-session", "DELETE")
    /** What happened in a shared space, as lines for its chat (`SpaceEvents`). */
    suspend fun spaceEvents(id: String): List<SpaceEvent> =
        json(SpaceEventsResponse.serializer(), vault(id) + "/events").events
    override suspend fun syncCreateVault(changes: VaultChanges): Vault = createVault(changes)
    override suspend fun syncUpdateVault(id: String, changes: VaultChanges): Vault = updateVault(id, changes)
    override suspend fun syncSetAiDefaultAccess(access: String): List<Vault> = setAiDefaultAccess(access).vaults
    suspend fun saveChatFolders(folders: List<ChatFolder>): List<ChatFolder> =
        json(
            ChatFoldersResponse.serializer(),
            "/chat-folders",
            "PUT",
            jobj("folders" to json.encodeToJsonElement(ListSerializer(ChatFolder.serializer()), folders)),
        ).folders
    override suspend fun syncSaveChatFolders(folders: List<ChatFolder>): List<ChatFolder> = saveChatFolders(folders)
    suspend fun vaultPeople(id: String) = json(VaultPeople.serializer(), vault(id) + "/members")
    suspend fun addMember(vaultId: String, email: String, role: String) =
        json(VaultPeople.serializer(), vault(vaultId) + "/members", "POST", jobj("email" to j(email), "role" to j(role)))
    /** Updates an existing member's role by `user_id` or anonymous `alias_id`, so anonymous emails never leave the server. */
    suspend fun updateMemberRole(vaultId: String, memberId: String, role: String) =
        json(VaultPeople.serializer(), vault(vaultId) + "/members/" + part(memberId), "PATCH", jobj("role" to j(role)))
    suspend fun removeMember(vaultId: String, userId: String) { ok(send(vault(vaultId) + "/members/" + part(userId), "DELETE")) }
    suspend fun cancelInvite(vaultId: String, email: String) = json(VaultPeople.serializer(), vault(vaultId) + "/invites/" + part(email), "DELETE")
    suspend fun vaultInviteLinks(vaultId: String): List<VaultInviteLink> =
        json(VaultInviteLinksResponse.serializer(), vault(vaultId) + "/invite-links").links
    suspend fun createVaultInviteLink(
        vaultId: String,
        role: String,
        expiresInDays: Int? = null,
        maxUses: Int? = null,
        allowAnonymous: Boolean = false,
    ): CreateVaultInviteLinkResponse {
        val fields = mutableMapOf<String, JsonElement>(
            "role" to j(role),
            "expiresInDays" to (expiresInDays?.let(::j) ?: JsonNull),
            "maxUses" to (maxUses?.let(::j) ?: JsonNull),
            "allowAnonymous" to j(allowAnonymous),
        )
        return json(CreateVaultInviteLinkResponse.serializer(), vault(vaultId) + "/invite-links", "POST", JsonObject(fields))
    }
    suspend fun revokeVaultInviteLink(vaultId: String, token: String): List<VaultInviteLink> =
        json(VaultInviteLinksResponse.serializer(), vault(vaultId) + "/invite-links/" + part(token), "DELETE").links
    suspend fun previewInviteLink(token: String) = json(InviteLinkPreview.serializer(), "/join/" + part(token))
    suspend fun acceptInviteLink(token: String, anonymous: Boolean = false, alias: String? = null): JoinInviteResult {
        val body = if (anonymous) {
            val fields = mutableMapOf<String, JsonElement>("anonymous" to j(true))
            alias?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["alias"] = j(it) }
            JsonObject(fields)
        } else jobj()
        return json(JoinInviteResult.serializer(), "/join/" + part(token), "POST", body)
    }
    fun joinLink(token: String) = site.trimEnd('/') + "/join/" + part(token)
    fun entryLink(cardId: String) = site.trimEnd('/') + "/journal/" + part(cardId)
    /** The owner lets someone into an encrypted vault, with its key sealed to the public key they asked with. */
    suspend fun giveVaultKey(vaultId: String, userId: String, publicKey: String, grant: String) =
        json(VaultPeople.serializer(), vault(vaultId) + "/members/" + part(userId) + "/key", "PUT", jobj("public" to j(publicKey), "grant" to j(grant)))

    suspend fun vaultComments(vaultId: String) = list(VaultComment.serializer(), "comments", vault(vaultId) + "/comments")
    suspend fun putVaultComments(vaultId: String, comments: List<Pair<String, String>>) {
        for (batch in comments.chunked(500)) {
            ok(send(vault(vaultId) + "/comments", "PUT", jobj("comments" to JsonArray(batch.map { jobj("id" to j(it.first), "body" to j(it.second)) }))))
        }
    }
    /** Removes plaintext versions from an encrypted vault's history on the server. */
    suspend fun purgePlaintextHistory(vaultId: String) { ok(send(vault(vaultId) + "/purge-plaintext", "POST", jobj())) }
    /** Crash-safe E2EE decryption: uploads decrypted card batches while `vaults.encryption` stays intact on the server. */
    suspend fun decryptVaultCards(vaultId: String, records: List<DecryptedCardPayload>) {
        for (batch in records.chunked(200)) {
            val arr = JsonArray(batch.map { r -> jobj("id" to j(r.id), "payload" to j(r.payload), "updated_at" to j(r.updatedAt), "seq" to j(r.seq)) })
            ok(send(vault(vaultId) + "/decrypt-cards", "POST", jobj("records" to arr)))
        }
    }

    // Sharing a card

    suspend fun shares(cardId: String) = json(CardShares.serializer(), card(cardId) + "/shares")
    suspend fun share(cardId: String, email: String? = null, vaultId: String? = null, role: String) =
        json(CardShares.serializer(), card(cardId) + "/shares", "POST", jobj("email" to j(email), "vault_id" to j(vaultId), "role" to j(role)))
    /** `type` is `user`, `vault` or `invite`. */
    suspend fun unshare(cardId: String, type: String, target: String) = json(CardShares.serializer(), card(cardId) + "/shares/$type/" + part(target), "DELETE")
    suspend fun createLink(cardId: String, expiresInDays: Int?) =
        json(CardShares.serializer(), card(cardId) + "/links", "POST", jobj("expires_in_days" to (expiresInDays?.let(::j) ?: JsonNull)))
    suspend fun deleteLink(cardId: String, token: String) = json(CardShares.serializer(), card(cardId) + "/links/" + part(token), "DELETE")
    fun publicLink(token: String) = site.trimEnd('/') + "/s/" + token

    // Comments

    suspend fun comments(cardId: String) = list(CardComment.serializer(), "comments", card(cardId) + "/comments")
    suspend fun addComment(cardId: String, body: String) = list(CardComment.serializer(), "comments", card(cardId) + "/comments", "POST", jobj("body" to j(body)))
    suspend fun resolveComment(cardId: String, id: String, resolved: Boolean) =
        list(CardComment.serializer(), "comments", card(cardId) + "/comments/" + part(id), "PATCH", jobj("resolved" to j(resolved)))
    suspend fun deleteComment(cardId: String, id: String) = list(CardComment.serializer(), "comments", card(cardId) + "/comments/" + part(id), "DELETE")

    // History

    suspend fun versions(cardId: String) = list(VersionInfo.serializer(), "versions", card(cardId) + "/versions")
    suspend fun version(cardId: String, versionId: Long) = json(VersionResponse.serializer(), card(cardId) + "/versions/$versionId")
    /** The account's recent versions across entries, for the History page, as the web's `fetchRecentVersions`. */
    suspend fun recentVersions(before: String? = null) = json(RecentVersions.serializer(), "/versions" + (before?.let { "?before=" + part(it) } ?: ""))
    /** Closes the card's newest version, so a restore shows up as its own entry. */
    suspend fun sealVersions(cardId: String) { send(card(cardId) + "/versions/seal", "POST", jobj()) }

    // Links, pictures, translation

    /** The server reads the page's Open Graph tags, as the web app's `fetchLinkPreview`. */
    suspend fun unfurl(url: String): LinkPreview {
        if (ShortMediaLink.isDestructiveUrl(url)) throw IllegalArgumentException("Blocked destructive short-media URL")
        return json(LinkPreview.serializer(), "/unfurl", "POST", jobj("url" to j(url)))
    }

    /** A picture on the web, fetched by the server, since most sites don't let others fetch their pictures. */
    suspend fun fetchPicture(url: String): ByteArray {
        if (ShortMediaLink.isDestructiveUrl(url)) throw IllegalArgumentException("Blocked destructive short-media URL")
        return ok(send("/fetch-image", "POST", jobj("url" to j(url)))).body
    }

    sealed class Translated {
        data class Done(
            val from: String,
            val to: String,
            val pieces: List<String>,
            val usage: TranslateUsage? = null,
            val sig: String? = null,
        ) : Translated()
        data class Same(val from: String, val usage: TranslateUsage? = null) : Translated()
        data class Limit(val usage: TranslateUsage? = null) : Translated()
        data object Failed : Translated()
    }

    data class BatchTranslateInput(val cardId: String, val pieces: List<String>)

    sealed class BatchTranslateItem {
        abstract val cardId: String
        data class Done(override val cardId: String, val from: String, val to: String, val pieces: List<String>) : BatchTranslateItem()
        data class Same(override val cardId: String, val from: String) : BatchTranslateItem()
        data class Skipped(override val cardId: String) : BatchTranslateItem()
    }

    sealed class BatchTranslateResult {
        data class Ok(val results: List<BatchTranslateItem>, val usage: TranslateUsage? = null) : BatchTranslateResult()
        data class Limit(val usage: TranslateUsage? = null) : BatchTranslateResult()
        data object Failed : BatchTranslateResult()
    }

    data class TranslationsPage(val translations: List<SyncedTranslation>, val next: Long, val more: Boolean)

    private fun parseUsage(o: JsonElement?): TranslateUsage? {
        val u = o as? JsonObject ?: return null
        val used = u["used"].long?.toInt() ?: return null
        val limit = u["limit"].long?.toInt() ?: return null
        val day = u["day"].str ?: return null
        return TranslateUsage(used = used, limit = limit, day = day)
    }

    /** An entry's pieces translated by the server into `to`, or into `otherwise` when they're in `to` already. */
    suspend fun translate(cardId: String, pieces: List<String>, to: String, otherwise: String?, vaultId: String? = null): Translated {
        val fields = linkedMapOf<String, JsonElement>(
            "cardId" to j(cardId),
            "pieces" to jstrings(pieces),
            "to" to j(to),
        )
        otherwise?.let { fields["otherwise"] = j(it) }
        vaultId?.let { fields["vaultId"] = j(it) }
        val r = runCatching { send("/translate", "POST", JsonObject(fields)) }.getOrNull() ?: return Translated.Failed
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull()
        val usage = parseUsage(o?.get("usage"))
        if (r.status == 429) return Translated.Limit(usage)
        if (r.status !in 200..299 || o == null) return Translated.Failed
        if (o["kind"].str == "same") return Translated.Same(o["from"].str ?: "", usage)
        val got = o["pieces"].arr?.mapNotNull { it.str } ?: return Translated.Failed
        return Translated.Done(o["from"].str ?: return Translated.Failed, o["to"].str ?: to, got, usage, o["sig"].str)
    }

    /** Whole-space batch translation (`POST /api/translate/batch`). */
    suspend fun translateBatch(
        items: List<BatchTranslateInput>,
        to: String,
        vaultId: String? = null,
        skipLangs: List<String> = emptyList(),
    ): BatchTranslateResult {
        val fields = linkedMapOf<String, JsonElement>(
            "to" to j(to),
            "items" to jarr(items.map { jobj("cardId" to j(it.cardId), "pieces" to jstrings(it.pieces)) }),
        )
        vaultId?.let { fields["vaultId"] = j(it) }
        if (skipLangs.isNotEmpty()) fields["skipLangs"] = jstrings(skipLangs)
        val r = runCatching { send("/translate/batch", "POST", JsonObject(fields)) }.getOrNull() ?: return BatchTranslateResult.Failed
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull()
        val usage = parseUsage(o?.get("usage"))
        if (r.status == 429) return BatchTranslateResult.Limit(usage)
        if (r.status !in 200..299 || o == null) return BatchTranslateResult.Failed
        val rawResults = o["results"].arr ?: return BatchTranslateResult.Failed
        val parsed = rawResults.mapNotNull { el ->
            val cardId = el["cardId"].str ?: return@mapNotNull null
            when (el["kind"].str) {
                "done" -> {
                    val pieces = el["pieces"].arr?.mapNotNull { it.str } ?: return@mapNotNull null
                    BatchTranslateItem.Done(cardId, el["from"].str ?: "und", el["to"].str ?: to, pieces)
                }
                "same" -> BatchTranslateItem.Same(cardId, el["from"].str ?: "und")
                else -> BatchTranslateItem.Skipped(cardId)
            }
        }
        return BatchTranslateResult.Ok(parsed, usage)
    }

    /** Translates unsaved composer text ("Translate on send", `POST /api/translate/text`). */
    suspend fun translateText(pieces: List<String>, to: String): Translated {
        val body = jobj("pieces" to jstrings(pieces), "to" to j(to))
        val r = runCatching { send("/translate/text", "POST", body) }.getOrNull() ?: return Translated.Failed
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull()
        val usage = parseUsage(o?.get("usage"))
        if (r.status == 429) return Translated.Limit(usage)
        if (r.status !in 200..299 || o == null) return Translated.Failed
        if (o["kind"].str == "same") return Translated.Same(o["from"].str ?: "", usage)
        val got = o["pieces"].arr?.mapNotNull { it.str } ?: return Translated.Failed
        return Translated.Done(o["from"].str ?: "und", o["to"].str ?: to, got, usage, o["sig"].str)
    }

    /** Fetches durable Gemma 4 translations from D1 (`GET /api/translations`). */
    suspend fun fetchTranslations(since: Long? = null, vaultId: String? = null, to: String? = null, limit: Int? = null): TranslationsPage? {
        val params = mutableListOf<String>()
        if (since != null && since > 0) params.add("since=$since")
        if (!vaultId.isNullOrBlank()) params.add("vault=${part(vaultId)}")
        if (!to.isNullOrBlank()) params.add("to=${part(to)}")
        if (limit != null && limit > 0) params.add("limit=$limit")
        val path = if (params.isEmpty()) "/translations" else "/translations?${params.joinToString("&")}"
        val r = runCatching { send(path, "GET") }.getOrNull() ?: return null
        if (r.status !in 200..299) return null
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull() ?: return null
        val list = o["translations"].arr?.mapNotNull { el ->
            val cardId = el["cardId"].str ?: return@mapNotNull null
            val source = el["source"].str ?: return@mapNotNull null
            val from = el["from"].str ?: "und"
            val target = el["to"].str ?: return@mapNotNull null
            val pieces = el["pieces"].arr?.mapNotNull { it.str } ?: return@mapNotNull null
            val updatedAt = el["updatedAt"].long ?: 0L
            SyncedTranslation(cardId, source, from, target, pieces, updatedAt)
        }.orEmpty()
        return TranslationsPage(list, o["next"].long ?: (since ?: 0L), o["more"].bool == true)
    }

    /** Fetches the signed-in user's current daily server translation quota (`GET /api/translate/usage`). */
    suspend fun fetchTranslateUsage(): TranslateUsage? {
        val r = runCatching { send("/translate/usage", "GET") }.getOrNull() ?: return null
        if (r.status !in 200..299) return null
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull() ?: return null
        return parseUsage(o)
    }

    sealed class TranscribeError : Exception() {
        class Encrypted : TranscribeError()
        class Limit : TranscribeError()
        class NotSetUp : TranscribeError()
        class Offline : TranscribeError()
        class Failed : TranscribeError()
    }

    data class Heard(val text: String, val language: String?, val cues: List<Doc.Cue>)

    /** One piece of a voice message transcribed by the server's Whisper, as WAV at 16 kHz. */
    suspend fun transcribe(vaultId: String, wav: ByteArray): Heard {
        val r = try { send("/transcribe?vault=" + part(vaultId), "POST", wav, "audio/wav") } catch (_: Exception) { throw TranscribeError.Offline() }
        when (r.status) {
            in 200..299 -> {
                val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull() ?: throw TranscribeError.Failed()
                val cues = o["cues"].arr?.mapNotNull { c ->
                    val s = c["start"].double
                    val t = c["text"].str
                    if (s != null && t != null) Doc.Cue(s, t) else null
                }.orEmpty()
                return Heard(o["text"].str ?: throw TranscribeError.Failed(), o["language"].str, cues)
            }
            403 -> throw TranscribeError.Encrypted()
            429 -> throw TranscribeError.Limit()
            501 -> throw TranscribeError.NotSetUp()
            else -> throw TranscribeError.Failed()
        }
    }

    // Drafts

    suspend fun drafts(since: Long): Pair<List<ServerDraft>, Long> {
        val o = obj("/drafts?since=$since")
        return json.decodeFromJsonElement(ListSerializer(ServerDraft.serializer()), o["drafts"] ?: JsonArray(emptyList())) to (o["at"].long ?: since)
    }

    suspend fun sendDrafts(drafts: List<DraftChange>) { ok(send("/drafts", "PUT", jobj("drafts" to json.encodeToJsonElement(ListSerializer(DraftChange.serializer()), drafts)))) }

    /** Feed posts read or marked unread on the account's devices after `since` (all of them from 0), and the time to ask from next. */
    suspend fun feedReads(since: Long): Pair<List<FeedReadChange>, Long> {
        val o = obj("/feeds/reads?since=$since")
        return json.decodeFromJsonElement(ListSerializer(FeedReadChange.serializer()), o["reads"] ?: JsonArray(emptyList())) to (o["at"].long ?: since)
    }

    suspend fun sendFeedReads(reads: List<FeedReadChange>, now: Long) {
        ok(send("/feeds/reads", "PUT", jobj("reads" to json.encodeToJsonElement(ListSerializer(FeedReadChange.serializer()), reads), "now" to j(now))))
    }

    // Photos and files

    /** A photo's or file's bytes, as stored (sealed, in an encrypted vault). Null when the server has none. */
    suspend fun attachment(id: String): ByteArray? {
        val r = send("/attachments/" + part(id))
        if (r.status in listOf(404, 409, 503)) return null
        return ok(r).body
    }

    enum class UploadResult { Ok, NeedsDrive, NotConfigured, Rejected }

    /** Uploads a photo or file as the web app's `photoTransport.upload`. A sealed one says nothing of what it is. */
    suspend fun upload(
        id: String, data: ByteArray, mime: String, vaultId: String, sealed: Boolean,
        fileName: String? = null, width: Double? = null, height: Double? = null, duration: Double? = null,
    ): UploadResult {
        val q = mutableListOf("vault" to vaultId)
        if (sealed) q.add("sealed" to "1") else {
            if (fileName != null) { q.add("kind" to "file"); q.add("name" to fileName) }
            width?.let { q.add("w" to it.toInt().toString()) }
            height?.let { q.add("h" to it.toInt().toString()) }
            duration?.let { q.add("d" to it.toString()) }
        }
        val path = "/attachments/" + part(id)
        fun refused(r: HttpResponse): UploadResult {
            val error = errorOf(r)
            if (error == "drive_not_connected") return UploadResult.NeedsDrive
            if (error == "photos_not_configured") return UploadResult.NotConfigured
            if (r.status >= 500) throw ApiError.Status(r.status, error)
            return UploadResult.Rejected
        }
        if ((fileName != null || sealed) && data.size > WHOLE_BYTES) {
            q.add("size" to data.size.toString())
            repeat(2) {
                var r = send(path + "/upload" + query(q), "POST", null, mime)
                if (r.status !in 200..299) return refused(r)
                var at = runCatching { parseJson(r.body.decodeToString())["next"].long }.getOrNull()
                var expired = false
                while (at != null) {
                    val start = at.toInt()
                    val end = minOf(data.size, start + UPLOAD_PIECE)
                    r = send(path + "/upload", "PUT", data.copyOfRange(start, end), "application/octet-stream", mapOf("Content-Range" to "bytes $start-${end - 1}/${data.size}"))
                    val next = runCatching { parseJson(r.body.decodeToString()) }.getOrNull()
                    if (r.status == 409 && next["error"].str == "upload_expired") { expired = true; break }
                    if (r.status !in 200..299) return refused(r)
                    if (next["id"].str != null) return UploadResult.Ok
                    at = next["next"].long
                }
                if (!expired) return UploadResult.Ok
            }
            throw ApiError.Status(409)
        }
        val r = send(path + query(q), "PUT", data, mime)
        return if (r.status in 200..299) UploadResult.Ok else refused(r)
    }

    suspend fun attachments() = list(StoredAttachment.serializer(), "attachments", "/attachments")
    /** Sends photos and files no entry holds to the Trash, and brings back those held again. */
    suspend fun markAttachments(trash: List<TrashMark>, keep: List<String>) {
        ok(send("/attachments/state", "POST", jobj("trash" to json.encodeToJsonElement(ListSerializer(TrashMark.serializer()), trash), "keep" to jstrings(keep))))
    }

    enum class DeleteResult { Ok, Gone, InUse, NeedsDrive, Error }

    /** Deletes a photo or file in the Trash for good; its file goes to Google Drive's own trash. */
    suspend fun deleteAttachment(id: String): DeleteResult {
        val r = send("/attachments/" + part(id), "DELETE")
        if (r.status in 200..299) return DeleteResult.Ok
        if (r.status == 404) return DeleteResult.Gone
        return when (errorOf(r)) {
            "in_use" -> DeleteResult.InUse
            "drive_not_connected" -> DeleteResult.NeedsDrive
            else -> DeleteResult.Error
        }
    }

    /** Lets anyone with its Drive link open it, and answers with the link, or a sentence saying why not. */
    suspend fun shareDriveLink(id: String): Result<String> {
        val r = runCatching { send("/attachments/" + part(id) + "/link", "POST", jobj()) }.getOrElse { return Result.failure(Exception("Sharing needs a connection.")) }
        val o = runCatching { parseJson(r.body.decodeToString()) }.getOrNull()
        o["url"].str?.takeIf { r.status in 200..299 }?.let { return Result.success(it) }
        val why = when {
            r.status == 404 -> "It isn't uploaded yet. Try again in a moment."
            o["error"].str == "drive_not_connected" -> "Connect Google Drive in Settings first."
            o["error"].str == "drive_refused" -> "Google Drive won't share it by a link (a Workspace that forbids it)."
            o["error"].str == "not_in_drive" -> "It isn't in a Google Drive."
            else -> "It couldn't be shared. Try again."
        }
        return Result.failure(Exception(why))
    }

    suspend fun stopDriveLink(id: String) = runCatching { send("/attachments/" + part(id) + "/link", "DELETE").status in 200..299 }.getOrDefault(false)

    // Settings

    suspend fun driveStorage() = json(DriveStorageStatus.serializer(), "/drive/storage")

    suspend fun listPhotoPlaces(version: String? = null): PhotoPlacesResponse =
        json(PhotoPlacesResponse.serializer(), "/photo-places" + (version?.let { "?version=" + part(it) } ?: ""))
    suspend fun putPhotoPlace(photoId: String, vaultId: String, data: String) {
        ok(send("/photo-places/" + part(photoId), "PUT", jobj("vault" to j(vaultId), "data" to j(data))))
    }
    suspend fun removePhotoPlace(photoId: String) {
        ok(send("/photo-places/" + part(photoId), "DELETE"))
    }

    suspend fun listPhotoVision(since: Long = 0, version: String? = null): PhotoVisionListResponse =
        json(PhotoVisionListResponse.serializer(), "/photo-vision?since=$since" + (version?.let { "&version=" + part(it) } ?: ""))

    suspend fun analyzePhotoVision(photoId: String, vaultId: String, data: ByteArray, mime: String = "image/jpeg", force: Boolean = false): VisionAnalyzeResult {
        val path = "/photo-vision/" + part(photoId) + "?vault=" + part(vaultId) + if (force) "&force=1" else ""
        val r = runCatching { send(path, "POST", data, mime) }.getOrElse {
            return VisionAnalyzeResult.Error("Couldn't reach the server to scan this photo.")
        }
        if (r.status in 200..299) {
            runCatching { json.decodeFromString(PhotoVisionRow.serializer(), r.body.decodeToString()) }.getOrNull()
                ?.let { return VisionAnalyzeResult.Ok(it) }
        }
        val msg = errorOf(r)
        return when (r.status) {
            429 -> VisionAnalyzeResult.Limited(msg ?: "Daily photo scan limit reached. Try again tomorrow.")
            501 -> VisionAnalyzeResult.Unavailable(msg ?: "Photo scanning isn't enabled on this server.")
            403 -> VisionAnalyzeResult.Encrypted(msg ?: "Encrypted spaces aren't scanned on the server.")
            else -> VisionAnalyzeResult.Error(msg ?: "Could not scan this photo right now.")
        }
    }

    suspend fun embedPhotoQuery(text: String): String? = runCatching {
        json(PhotoVisionEmbedResponse.serializer(), "/photo-vision/embed", "POST", jobj("text" to j(text))).embedding
    }.getOrNull()

    /** The Google page that connects Drive; opened in the browser, which comes back to the app at `notesapp://drive` (`notesapp-dev://` for a dev build). */
    suspend fun driveConnectUrl(dev: Boolean = false): String =
        obj("/drive/connect", "POST", jobj("app" to if (dev) j("dev") else j(true)))["url"].str ?: throw ApiError.Status(0)
    suspend fun disconnectDrive() { ok(send("/drive", "DELETE")) }
    suspend fun aiAppsInfo() = json(AiAppsInfo.serializer(), "/ai/apps")
    suspend fun aiActivity(via: String? = null, limit: Int = 20): AiActivityResponse {
        val params = buildList {
            if (!via.isNullOrBlank()) add("via" to via)
            add("limit" to limit.toString())
        }
        return json(AiActivityResponse.serializer(), "/ai/activity" + query(params))
    }
    suspend fun setAiDefaultAccess(access: String) = json(AiSettingsUpdate.serializer(), "/ai/settings", "PATCH", jobj("default_access" to j(access)))
    suspend fun setAiSettingsAllowed(settings: Boolean) { ok(send("/ai/settings", "PATCH", jobj("settings" to j(settings)))) }
    suspend fun updateNotifyDefault(mode: String) { ok(send("/notify-default", "PUT", jobj("mode" to j(mode)))) }
    suspend fun settingsHistory(vaultId: String? = null): List<SettingsChange> =
        json(SettingsHistoryResponse.serializer(), "/settings-history" + (vaultId?.let { "?vault=" + part(it) } ?: "")).changes
    suspend fun disconnectAiApp(id: String) { ok(send("/ai/apps/" + part(id), "DELETE")) }
    /** The address AI apps connect to. */
    val mcpUrl get() = site.trimEnd('/') + "/api/mcp"

    // Problems and suggestions

    suspend fun sendReport(report: NewReport) { ok(send("/reports", "POST", withContext(Dispatchers.Default) { json.encodeToJsonElement(NewReport.serializer(), report) })) }
    /** How many of this account's reports have something new: an answer, or a change in where it stands. */
    suspend fun reportsUnread(): Int = obj("/reports/summary")["unread"].long?.toInt() ?: 0
    suspend fun reports() = list(Report.serializer(), "reports", "/reports")
    suspend fun report(id: Long) = json(Report.serializer(), "/reports/$id")
    suspend fun answerReport(id: Long, body: String, shots: List<NewShot>) =
        json(Report.serializer(), "/reports/$id/messages", "POST", jobj("body" to j(body), "shots" to json.encodeToJsonElement(ListSerializer(NewShot.serializer()), shots)))
    suspend fun deleteReport(id: Long) { ok(send("/reports/$id", "DELETE", jobj())) }
    suspend fun reportShot(id: String): ByteArray = ok(send("/reports/shots/" + part(id))).body

    suspend fun accountSummary() = json(AccountSummary.serializer(), "/account/summary")

    // Chat presence, avatars, read receipts, typing indicators

    suspend fun chatPrivacy() = json(ChatPrivacy.serializer(), "/account/privacy")
    suspend fun updateChatPrivacy(shareOnline: Boolean? = null, shareRead: Boolean? = null): ChatPrivacy {
        val fields = mutableMapOf<String, JsonElement>()
        if (shareOnline != null) fields["shareOnline"] = j(shareOnline)
        if (shareRead != null) fields["shareRead"] = j(shareRead)
        return json(ChatPrivacy.serializer(), "/account/privacy", "PUT", JsonObject(fields))
    }
    suspend fun updateAccountAvatar(avatar: String?) =
        json(ChatPrivacy.serializer(), "/account/avatar", "PUT", jobj("avatar" to (avatar?.let(::j) ?: JsonNull)))
    suspend fun pingPresence() { ok(send("/presence/ping", "POST", jobj())) }
    suspend fun onlineSpaces() = json(OnlineSpacesResponse.serializer(), "/presence/online")
    suspend fun spacePresence(vaultId: String) = json(SpacePresenceResponse.serializer(), vault(vaultId) + "/presence")
    suspend fun reportVaultRead(vaultId: String, at: Long) {
        ok(send(vault(vaultId) + "/read", "POST", jobj("at" to j(at))))
    }
    suspend fun sendVaultTyping(vaultId: String, typing: Boolean) {
        ok(send(vault(vaultId) + "/typing", "POST", jobj("typing" to j(typing))))
    }

    // Voice, video & group calls (signed-in spaces + public /call/:token guest links)

    fun callInviteLink(token: String) = "${site.trimEnd('/')}/call/${part(token)}"

    suspend fun callIceServers(): List<IceServerEntry> =
        json(CallIceResponse.serializer(), "/calls/ice").iceServers

    suspend fun activeCalls(): List<CallSession> =
        json(ActiveCallsResponse.serializer(), "/calls/active").calls

    suspend fun startCall(
        vaultId: String,
        kind: String,
        peerId: String,
        invite: Boolean = false,
        dropIn: Boolean = false,
        roomName: String? = null,
        waitingRoom: Boolean = false,
        muted: Boolean = false,
    ): CallSession {
        val fields = mutableMapOf<String, JsonElement>(
            "vault_id" to j(vaultId),
            "kind" to j(kind),
            "peer_id" to j(peerId),
        )
        if (invite) fields["invite"] = j(true)
        if (dropIn) fields["drop_in"] = j(true)
        if (!roomName.isNullOrBlank()) fields["room_name"] = j(roomName)
        if (waitingRoom) fields["waiting_room"] = j(true)
        if (muted) fields["muted"] = j(true)
        return json(CallSessionResponse.serializer(), "/calls", "POST", JsonObject(fields)).call
    }

    suspend fun createCallInvite(callId: String): Pair<String, CallSession> {
        val res = json(CallInviteResponse.serializer(), "/calls/${part(callId)}/invite", "POST", jobj())
        return res.inviteToken to res.call
    }

    suspend fun revokeCallInvite(callId: String): CallSession =
        json(CallSessionResponse.serializer(), "/calls/${part(callId)}/invite", "DELETE").call

    suspend fun updateCallSettings(callId: String, locked: Boolean? = null, waitingRoom: Boolean? = null): CallSession {
        val fields = mutableMapOf<String, JsonElement>()
        if (locked != null) fields["locked"] = j(locked)
        if (waitingRoom != null) fields["waiting_room"] = j(waitingRoom)
        return json(CallSessionResponse.serializer(), "/calls/${part(callId)}/settings", "PATCH", JsonObject(fields)).call
    }

    suspend fun admitWaitingGuest(callId: String, peerId: String? = null, all: Boolean = false): CallSession =
        json(
            CallSessionResponse.serializer(),
            "/calls/${part(callId)}/admit",
            "POST",
            if (all) jobj("all" to j(true)) else jobj("peer_id" to j(peerId.orEmpty())),
        ).call

    suspend fun denyWaitingGuest(callId: String, peerId: String): CallSession =
        json(CallSessionResponse.serializer(), "/calls/${part(callId)}/deny", "POST", jobj("peer_id" to j(peerId))).call

    suspend fun muteCallParticipant(callId: String, peerId: String? = null, all: Boolean = false): CallSession =
        json(
            CallSessionResponse.serializer(),
            "/calls/${part(callId)}/mute",
            "POST",
            if (all) jobj("all" to j(true)) else jobj("peer_id" to j(peerId.orEmpty())),
        ).call

    suspend fun setCallCoHost(callId: String, userId: String, coHost: Boolean): CallSession =
        json(
            CallSessionResponse.serializer(),
            "/calls/${part(callId)}/cohost",
            "POST",
            jobj("user_id" to j(userId), "co_host" to j(coHost)),
        ).call

    suspend fun kickCallParticipant(callId: String, peerId: String): CallSession =
        json(CallSessionResponse.serializer(), "/calls/${part(callId)}/kick", "POST", jobj("peer_id" to j(peerId))).call

    suspend fun registerCallPushToken(token: String) {
        send("/calls/push-token", "POST", jobj("platform" to j("android_fcm"), "token" to j(token)))
    }

    suspend fun unregisterCallPushToken(token: String) {
        send("/calls/push-token", "DELETE", jobj("platform" to j("android_fcm"), "token" to j(token)))
    }

    // Feed-Linked Spaces & Taiwan PTT boards / live comments

    suspend fun listSpaceFeeds(vaultId: String): List<SpaceFeedItem> =
        json(SpaceFeedListResponse.serializer(), vault(vaultId) + "/feeds").feeds

    suspend fun createPttBoardFeed(
        vaultId: String,
        pttBoard: String,
        minPush: Int = 0,
        skipAnnouncements: Boolean = true,
        title: String? = null,
        intervalMinutes: Int = 30,
        titleTags: List<String> = emptyList(),
        keywords: List<String> = emptyList(),
        authors: List<String> = emptyList(),
    ): CreateSpaceFeedResponse {
        val fields = mutableMapOf<String, JsonElement>(
            "kind" to j("rss"),
            "platform" to j("ptt"),
            "pttBoard" to j(pttBoard),
            "minPush" to j(minPush),
            "skipAnnouncements" to j(skipAnnouncements),
            "intervalMinutes" to j(intervalMinutes),
        )
        title?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["title"] = j(it) }
        if (titleTags.isNotEmpty()) fields["titleTags"] = JsonArray(titleTags.map { j(it) })
        if (keywords.isNotEmpty()) fields["keywords"] = JsonArray(keywords.map { j(it) })
        if (authors.isNotEmpty()) fields["authors"] = JsonArray(authors.map { j(it) })
        return json(CreateSpaceFeedResponse.serializer(), vault(vaultId) + "/feeds", "POST", JsonObject(fields))
    }

    suspend fun createRssFeed(
        vaultId: String,
        url: String,
        platform: String? = null,
        title: String? = null,
        intervalMinutes: Int = 30,
        syncNow: Boolean? = null,
    ): CreateSpaceFeedResponse {
        val fields = mutableMapOf<String, JsonElement>(
            "kind" to j("rss"),
            "url" to j(url),
            "intervalMinutes" to j(intervalMinutes),
        )
        platform?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["platform"] = j(it) }
        title?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["title"] = j(it) }
        syncNow?.let { fields["syncNow"] = j(it) }
        return json(CreateSpaceFeedResponse.serializer(), vault(vaultId) + "/feeds", "POST", JsonObject(fields))
    }

    suspend fun createPushBridge(
        vaultId: String,
        platform: String,
        title: String? = null,
    ): CreateSpaceFeedResponse {
        val fields = mutableMapOf<String, JsonElement>(
            "kind" to j("push"),
            "platform" to j(platform),
        )
        title?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["title"] = j(it) }
        return json(CreateSpaceFeedResponse.serializer(), vault(vaultId) + "/feeds", "POST", JsonObject(fields))
    }

    suspend fun updateSpaceFeed(
        vaultId: String,
        feedId: String,
        title: String? = null,
        platform: String? = null,
        paused: Boolean? = null,
        intervalMinutes: Int? = null,
        rotateToken: Boolean? = null,
        minPush: Int? = null,
        skipAnnouncements: Boolean? = null,
        titleTags: List<String>? = null,
        keywords: List<String>? = null,
        authors: List<String>? = null,
    ): UpdateSpaceFeedResponse {
        val fields = mutableMapOf<String, JsonElement>()
        title?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["title"] = j(it) }
        platform?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["platform"] = j(it) }
        paused?.let { fields["paused"] = j(it) }
        intervalMinutes?.let { fields["intervalMinutes"] = j(it) }
        if (rotateToken == true) fields["rotateToken"] = j(true)
        minPush?.let { fields["minPush"] = j(it) }
        skipAnnouncements?.let { fields["skipAnnouncements"] = j(it) }
        titleTags?.let { fields["titleTags"] = JsonArray(it.map { s -> j(s) }) }
        keywords?.let { fields["keywords"] = JsonArray(it.map { s -> j(s) }) }
        authors?.let { fields["authors"] = JsonArray(it.map { s -> j(s) }) }
        return json(
            UpdateSpaceFeedResponse.serializer(),
            vault(vaultId) + "/feeds/" + part(feedId),
            "PATCH",
            JsonObject(fields),
        )
    }

    suspend fun syncSpaceFeedNow(vaultId: String, feedId: String): SyncSpaceFeedResponse =
        json(SyncSpaceFeedResponse.serializer(), vault(vaultId) + "/feeds/" + part(feedId) + "/sync", "POST", jobj())

    suspend fun clearSpaceFeeds(vaultId: String, keepPinned: Boolean = true): ClearSpaceFeedsResponse =
        json(
            ClearSpaceFeedsResponse.serializer(),
            vault(vaultId) + "/feeds/clear",
            "POST",
            jobj("keepPinned" to j(keepPinned)),
        )

    suspend fun deleteSpaceFeed(vaultId: String, feedId: String) {
        ok(send(vault(vaultId) + "/feeds/" + part(feedId), "DELETE"))
    }

    suspend fun pttComments(cardId: String, refresh: Boolean = false): PttCommentsResponse {
        val params = buildList {
            add("cardId" to cardId)
            if (refresh) add("refresh" to "1")
        }
        return json(PttCommentsResponse.serializer(), "/feeds/ptt/comments" + query(params))
    }

    suspend fun summarizePttComments(
        cardId: String,
        lang: String? = null,
        refresh: Boolean = false,
        force: Boolean = false,
    ): PttCommentsSummaryResponse {
        val fields = mutableMapOf<String, JsonElement>("cardId" to j(cardId))
        lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
            ?.let { fields["lang"] = j(it) }
        if (refresh) fields["refresh"] = j(true)
        if (force) fields["force"] = j(true)
        return json(PttCommentsSummaryResponse.serializer(), "/feeds/ptt/comments/summarize", "POST", JsonObject(fields))
    }

    suspend fun summarizeDcardComments(
        cardId: String,
        lang: String? = null,
        force: Boolean = false,
    ): PttCommentsSummaryResponse {
        val fields = mutableMapOf<String, JsonElement>("cardId" to j(cardId))
        lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
            ?.let { fields["lang"] = j(it) }
        if (force) fields["force"] = j(true)
        return json(PttCommentsSummaryResponse.serializer(), "/feeds/dcard/comments/summarize", "POST", JsonObject(fields))
    }

    suspend fun resolveShortMedia(
        url: String,
        password: String? = null,
        candidatePasswords: List<String>? = null,
    ): ShortMediaResolveResponse {
        if (ShortMediaLink.isDestructiveUrl(url)) throw IllegalArgumentException("Blocked destructive short-media URL")
        val fields = mutableMapOf<String, JsonElement>("url" to j(url))
        password?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["password"] = j(it) }
        candidatePasswords?.takeIf { it.isNotEmpty() }?.let { list ->
            fields["candidatePasswords"] = JsonArray(list.take(4).map { j(it) })
        }
        return json(ShortMediaResolveResponse.serializer(), "/feeds/resolve-short-media", "POST", JsonObject(fields))
    }

    suspend fun fetchFeedDigestState(
        vaultId: String? = null,
        limit: Int? = null,
        lang: String? = null,
        /**
         * The unlocked ones of `unlockedPrivateFeeds`: sending it, even empty, says this app shows nothing of a space while
         * it's locked.
         */
        privateSpaces: List<String>,
    ): FeedDigestStateResponse {
        val params = buildList {
            vaultId?.trim()?.takeIf { it.isNotEmpty() }?.let { add("vaultId" to it) }
            limit?.takeIf { it > 0 }?.let { add("limit" to it.toString()) }
            lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
                ?.let { add("lang" to it) }
            add("private" to privateSpaces.take(50).joinToString(","))
        }
        return json(FeedDigestStateResponse.serializer(), "/feeds/digest" + query(params))
    }

    suspend fun enrichFeedDigest(
        cardIds: List<String>? = null,
        vaultId: String? = null,
        lang: String? = null,
        maxItems: Int? = null,
        force: Boolean = false,
    ): EnrichFeedDigestResponse {
        val fields = mutableMapOf<String, JsonElement>()
        cardIds?.takeIf { it.isNotEmpty() }?.let { ids ->
            fields["cardIds"] = JsonArray(ids.map { j(it) })
        }
        vaultId?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["vaultId"] = j(it) }
        lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
            ?.let { fields["lang"] = j(it) }
        maxItems?.takeIf { it > 0 }?.let { fields["maxItems"] = j(it) }
        if (force) fields["force"] = j(true)
        return json(EnrichFeedDigestResponse.serializer(), "/feeds/digest/enrich", "POST", JsonObject(fields))
    }

    suspend fun saveFeedTasteProfile(patch: FeedTasteProfilePatch): FeedTasteResponse {
        val fields = mutableMapOf<String, JsonElement>()
        patch.lang?.let { fields["lang"] = j(it) }
        patch.interestPrompt?.let { fields["interestPrompt"] = j(it) }
        patch.labelWeights?.let { m -> fields["labelWeights"] = JsonObject(m.mapValues { j(it.value) }) }
        patch.authorWeights?.let { m -> fields["authorWeights"] = JsonObject(m.mapValues { j(it.value) }) }
        patch.kindWeights?.let { m -> fields["kindWeights"] = JsonObject(m.mapValues { j(it.value) }) }
        patch.sourceWeights?.let { m -> fields["sourceWeights"] = JsonObject(m.mapValues { j(it.value) }) }
        patch.serendipity?.let { fields["serendipity"] = j(it) }
        patch.autoDigest?.let { fields["autoDigest"] = j(it) }
        patch.autoDigestSources?.let { list -> fields["autoDigestSources"] = JsonArray(list.map { j(it) }) }
        patch.autoSummarizePosts?.let { fields["autoSummarizePosts"] = j(it) }
        patch.autoSummarizePostSources?.let { list -> fields["autoSummarizePostSources"] = JsonArray(list.map { j(it) }) }
        patch.autoSummarizeComments?.let { fields["autoSummarizeComments"] = j(it) }
        patch.autoSummarizeSources?.let { list -> fields["autoSummarizeSources"] = JsonArray(list.map { j(it) }) }
        if (patch.morningBriefingHourSet) {
            fields["morningBriefingHour"] = patch.morningBriefingHour?.let { j(it) } ?: JsonNull
        }
        patch.tzOffsetMinutes?.let { fields["tzOffsetMinutes"] = j(it) }
        patch.timeZone?.let { fields["timeZone"] = j(it) }
        patch.morningBriefingPush?.let { fields["morningBriefingPush"] = j(it) }
        if (patch.resetLearned == true) fields["resetLearned"] = j(true)
        if (patch.dismissCheckIn == true) fields["dismissCheckIn"] = j(true)
        return json(FeedTasteResponse.serializer(), "/feeds/taste", "PUT", JsonObject(fields))
    }

    suspend fun sendFeedFeedback(cardId: String, signal: String): FeedFeedbackResponse =
        json(
            FeedFeedbackResponse.serializer(),
            "/feeds/feedback",
            "POST",
            jobj("cardId" to j(cardId), "signal" to j(signal)),
        )

    suspend fun sendFeedFeedbackBatch(events: List<FeedSignalEvent>): FeedFeedbackBatchResponse {
        val arr = JsonArray(
            events.take(20).map { ev ->
                val fields = jobj("cardId" to j(ev.cardId), "signal" to j(ev.signal))
                if (ev.passed) JsonObject(fields + ("passed" to j(true))) else fields
            },
        )
        return json(FeedFeedbackBatchResponse.serializer(), "/feeds/feedback/batch", "POST", jobj("events" to arr))
    }

    suspend fun refetchFeedCard(vaultId: String, cardId: String): FeedRefetchCardResponse =
        json(
            FeedRefetchCardResponse.serializer(),
            vault(vaultId) + "/feeds/refetch-card",
            "POST",
            jobj("cardId" to j(cardId)),
        )

    suspend fun askFeed(
        question: String,
        windowKey: String = "30d",
        label: String? = null,
        vaultId: String? = null,
        lang: String? = null,
        privateSpaces: List<String> = emptyList(),
    ): FeedAskResponse {
        val fields = mutableMapOf<String, JsonElement>(
            "question" to j(question.trim().take(500)),
            "windowKey" to j(windowKey),
        )
        label?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["label"] = j(it) }
        vaultId?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["vaultId"] = j(it) }
        lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
            ?.let { fields["lang"] = j(it) }
        fields["privateSpaces"] = jstrings(privateSpaces.take(50))
        return json(FeedAskResponse.serializer(), "/feeds/ask", "POST", JsonObject(fields))
    }

    suspend fun fetchFeedBriefing(
        windowKey: String = "7d",
        label: String? = null,
        vaultId: String? = null,
        lang: String? = null,
        force: Boolean = false,
        privateSpaces: List<String> = emptyList(),
    ): FeedBriefingResponse {
        val fields = mutableMapOf<String, JsonElement>("windowKey" to j(windowKey))
        label?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["label"] = j(it) }
        vaultId?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["vaultId"] = j(it) }
        lang?.trim()?.takeIf { it.isNotEmpty() && !it.equals(SpaceFeedSettings.FEED_SUMMARY_LANG_AUTO, ignoreCase = true) }
            ?.let { fields["lang"] = j(it) }
        if (force) fields["force"] = j(true)
        fields["privateSpaces"] = jstrings(privateSpaces.take(50))
        return json(FeedBriefingResponse.serializer(), "/feeds/briefing", "POST", JsonObject(fields))
    }

    suspend fun listFeedLogs(
        vaultId: String,
        kind: String? = null,
        limit: Int = 80,
    ): FeedFetchLogsResponse {
        val params = buildList {
            kind?.trim()?.takeIf { it.isNotEmpty() && it != "all" }?.let { add("kind" to it) }
            add("limit" to limit.coerceIn(1, 100).toString())
        }
        return json(FeedFetchLogsResponse.serializer(), vault(vaultId) + "/feeds/logs" + query(params))
    }

    suspend fun clearFeedLogs(vaultId: String) {
        ok(send(vault(vaultId) + "/feeds/logs", "DELETE"))
    }

    suspend fun joinCall(callId: String, peerId: String, video: Boolean = false, muted: Boolean = false): CallSession =
        json(
            CallSessionResponse.serializer(),
            "/calls/${part(callId)}/join",
            "POST",
            jobj("peer_id" to j(peerId), "video" to j(video), "muted" to j(muted)),
        ).call

    suspend fun declineCall(callId: String, peerId: String): CallSession =
        json(CallSessionResponse.serializer(), "/calls/${part(callId)}/decline", "POST", jobj("peer_id" to j(peerId))).call

    suspend fun leaveCall(callId: String, peerId: String): CallSession? =
        runCatching {
            json(CallSessionResponse.serializer(), "/calls/${part(callId)}/leave", "POST", jobj("peer_id" to j(peerId))).call
        }.getOrNull()

    private fun callStateBody(
        peerId: String,
        muted: Boolean?,
        deafened: Boolean?,
        video: Boolean?,
        screen: Boolean?,
    ): JsonObject =
        jobj(
            "peer_id" to j(peerId),
            "muted" to muted?.let(::j),
            "deafened" to deafened?.let(::j),
            "video" to video?.let(::j),
            "screen" to screen?.let(::j),
        )

    private fun callSignalBody(fromPeer: String, toPeer: String?, kind: String, payload: JsonElement): JsonObject =
        jobj("from_peer" to j(fromPeer), "to_peer" to toPeer?.takeIf { it.isNotBlank() }?.let(::j), "kind" to j(kind), "payload" to payload)

    suspend fun updateCallMediaState(
        callId: String,
        peerId: String,
        muted: Boolean? = null,
        deafened: Boolean? = null,
        video: Boolean? = null,
        screen: Boolean? = null,
    ) {
        ok(send("/calls/${part(callId)}/state", "POST", callStateBody(peerId, muted, deafened, video, screen)))
    }

    suspend fun postCallSignal(callId: String, fromPeer: String, toPeer: String?, kind: String, payload: JsonElement): Long =
        json(CallSignalPostResponse.serializer(), "/calls/${part(callId)}/signal", "POST", callSignalBody(fromPeer, toPeer, kind, payload)).id

    data class CallTranscribeResult(val text: String, val language: String?)
    data class CallTranslateResult(val text: String, val from: String, val to: String, val unchanged: Boolean)

    suspend fun transcribeCallChunk(callId: String, wav: ByteArray, lang: String? = null): CallTranscribeResult {
        val qs = if (!lang.isNullOrBlank()) "?lang=" + part(lang) else ""
        val r = ok(send("/calls/${part(callId)}/transcribe$qs", "POST", wav, "audio/wav"))
        val o = parseJson(r.body.decodeToString())
        return CallTranscribeResult(o["text"].str.orEmpty(), o["language"].str)
    }

    suspend fun translateCallCaption(callId: String, text: String, to: String, from: String? = null): CallTranslateResult {
        val pairs = buildList {
            add("text" to j(text))
            add("to" to j(to))
            if (!from.isNullOrBlank()) add("from" to j(from))
        }
        val r = ok(send("/calls/${part(callId)}/translate", "POST", jobj(*pairs.toTypedArray())))
        val o = parseJson(r.body.decodeToString())
        return CallTranslateResult(
            text = o["text"].str ?: text,
            from = o["from"].str ?: from.orEmpty(),
            to = o["to"].str ?: to,
            unchanged = o["unchanged"].bool ?: false,
        )
    }

    suspend fun publicCall(token: String): Pair<PublicCallSession, List<IceServerEntry>> {
        val res = jsonPublic(PublicCallGetResponse.serializer(), "/public/calls/${part(token)}")
        return res.call to res.iceServers
    }

    suspend fun joinPublicCall(token: String, name: String, peerId: String, video: Boolean = false, muted: Boolean = false): PublicCallSession =
        jsonPublic(
            PublicCallSessionResponse.serializer(),
            "/public/calls/${part(token)}/join",
            "POST",
            jobj("name" to j(name), "peer_id" to j(peerId), "video" to j(video), "muted" to j(muted)),
        ).call

    suspend fun leavePublicCall(token: String, peerId: String): PublicCallSession? =
        runCatching {
            jsonPublic(PublicCallSessionResponse.serializer(), "/public/calls/${part(token)}/leave", "POST", jobj("peer_id" to j(peerId))).call
        }.getOrNull()

    suspend fun updatePublicCallState(
        token: String,
        peerId: String,
        muted: Boolean? = null,
        deafened: Boolean? = null,
        video: Boolean? = null,
        screen: Boolean? = null,
    ) {
        sendPublic("/public/calls/${part(token)}/state", "POST", callStateBody(peerId, muted, deafened, video, screen))
    }

    suspend fun postPublicCallSignal(token: String, fromPeer: String, toPeer: String?, kind: String, payload: JsonElement): Long =
        jsonPublic(CallSignalPostResponse.serializer(), "/public/calls/${part(token)}/signal", "POST", callSignalBody(fromPeer, toPeer, kind, payload)).id

    suspend fun transcribePublicCallChunk(token: String, peerId: String, wav: ByteArray, lang: String? = null): CallTranscribeResult {
        val params = buildList {
            add("peer" to peerId)
            if (!lang.isNullOrBlank()) add("lang" to lang)
        }
        val req = HttpRequest("POST", site.trimEnd('/') + "/api/public/calls/${part(token)}/transcribe" + query(params), mapOf("Content-Type" to "audio/wav"), wav)
        val response = try {
            withContext(Dispatchers.IO) { transport.send(req) }
        } catch (_: IOException) {
            throw ApiError.Offline()
        }
        val r = ok(response)
        val o = parseJson(r.body.decodeToString())
        return CallTranscribeResult(o["text"].str.orEmpty(), o["language"].str)
    }

    suspend fun translatePublicCallCaption(token: String, peerId: String, text: String, to: String, from: String? = null): CallTranslateResult {
        val pairs = buildList {
            add("peer_id" to j(peerId))
            add("text" to j(text))
            add("to" to j(to))
            if (!from.isNullOrBlank()) add("from" to j(from))
        }
        val r = sendPublic("/public/calls/${part(token)}/translate", "POST", jobj(*pairs.toTypedArray()))
        val o = parseJson(r.body.decodeToString())
        return CallTranslateResult(
            text = o["text"].str ?: text,
            from = o["from"].str ?: from.orEmpty(),
            to = o["to"].str ?: to,
            unchanged = o["unchanged"].bool ?: false,
        )
    }

    /** Deletes this account and everything it owns. Throws a sentence saying what went wrong. */
    suspend fun deleteAccount(email: String) {
        val r = send("/account/delete", "POST", jobj("email" to j(email)))
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "The account couldn't be deleted. Try again.")
    }

    // Multi-device Telegram & generalized integration coordinator (upload lease + synced links)

    suspend fun claimTelegramUploadLease(deviceId: String, platform: String = "mobile_app"): SyncLeaseStatus? =
        runCatching {
            json(
                SyncLeaseStatus.serializer(),
                "/telegram/lease",
                "POST",
                jobj("deviceId" to j(deviceId), "platform" to j(platform)),
            )
        }.getOrNull()

    suspend fun releaseTelegramUploadLease(deviceId: String) {
        runCatching { send("/telegram/lease" + query(listOf("deviceId" to deviceId)), "DELETE") }
    }

    suspend fun fetchTelegramSyncedLinks(): List<SyncedTelegramLink>? =
        runCatching { json(SyncedTelegramLinksResponse.serializer(), "/telegram/links").links }.getOrNull()

    suspend fun upsertTelegramSyncedLink(chatId: String, peerId: Long, vaultId: String, name: String, mode: String, since: Long) {
        runCatching {
            send(
                "/telegram/links/${part(chatId)}",
                "PUT",
                jobj("peerId" to j(peerId), "vaultId" to j(vaultId), "name" to j(name), "mode" to j(mode), "since" to j(since)),
            )
        }
    }

    suspend fun deleteTelegramSyncedLink(chatId: String) {
        runCatching { send("/telegram/links/${part(chatId)}", "DELETE") }
    }

    suspend fun claimIntegrationSyncLease(provider: String, deviceId: String, platform: String = "mobile_app"): SyncLeaseStatus? =
        runCatching {
            json(
                SyncLeaseStatus.serializer(),
                "/integrations/${part(provider)}/lease",
                "POST",
                jobj("deviceId" to j(deviceId), "platform" to j(platform)),
            )
        }.getOrNull()

    suspend fun releaseIntegrationSyncLease(provider: String, deviceId: String) {
        runCatching { send("/integrations/${part(provider)}/lease" + query(listOf("deviceId" to deviceId)), "DELETE") }
    }

    suspend fun fetchIntegrationSyncedLinks(provider: String): List<SyncedIntegrationLink>? =
        runCatching { json(SyncedIntegrationLinksResponse.serializer(), "/integrations/${part(provider)}/links").links }.getOrNull()

    suspend fun upsertIntegrationSyncedLink(
        provider: String,
        sourceId: String,
        sourceType: String,
        title: String,
        vaultId: String,
        lastSyncedAt: Long,
        meta: JsonObject? = null,
    ) {
        runCatching {
            val fields = mutableMapOf<String, JsonElement>(
                "sourceType" to j(sourceType),
                "title" to j(title),
                "vaultId" to j(vaultId),
                "lastSyncedAt" to j(lastSyncedAt),
            )
            if (meta != null) fields["meta"] = meta
            send("/integrations/${part(provider)}/links/${part(sourceId)}", "PUT", JsonObject(fields))
        }
    }

    suspend fun deleteIntegrationSyncedLink(provider: String, sourceId: String) {
        runCatching { send("/integrations/${part(provider)}/links/${part(sourceId)}", "DELETE") }
    }

    // Notion API sync

    suspend fun notionStatus(): NotionStatus = json(NotionStatus.serializer(), "/integrations/notion/status")

    suspend fun connectNotionToken(token: String): NotionConnectResult {
        val r = send("/integrations/notion/connect", "POST", jobj("token" to j(token)))
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not connect Notion.")
        return json.decodeFromString(NotionConnectResult.serializer(), r.body.decodeToString())
    }

    suspend fun startNotionOAuthUrl(): String {
        val r = send("/integrations/notion/oauth/start", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Notion OAuth is not available.")
        return parseJson(r.body.decodeToString())["url"].str ?: throw Exception("Missing OAuth URL.")
    }

    suspend fun disconnectNotion() {
        ok(send("/integrations/notion", "DELETE"))
    }

    suspend fun searchNotion(queryText: String = ""): List<NotionSearchItem> {
        val path = if (queryText.isBlank()) "/integrations/notion/search" else "/integrations/notion/search" + query(listOf("q" to queryText))
        val r = send(path)
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Notion search failed.")
        return json.decodeFromString(NotionSearchResponse.serializer(), r.body.decodeToString()).items
    }

    suspend fun pullNotionTarget(
        targetId: String,
        targetType: String,
        since: Long? = null,
        startCursor: String? = null,
    ): NotionPullResponse {
        val fields = mutableMapOf<String, JsonElement>("targetId" to j(targetId), "targetType" to j(targetType))
        if (since != null && since > 0L) fields["since"] = j(since)
        if (!startCursor.isNullOrBlank()) fields["startCursor"] = j(startCursor)
        val r = send("/integrations/notion/pull", "POST", JsonObject(fields))
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not pull from Notion.")
        return json.decodeFromString(NotionPullResponse.serializer(), r.body.decodeToString())
    }

    suspend fun downloadNotionMedia(url: String): ByteArray? {
        val r = runCatching { send("/integrations/notion/media", "POST", jobj("url" to j(url))) }.getOrNull() ?: return null
        return if (r.status in 200..299 && r.body.isNotEmpty()) r.body else null
    }

    // Google Photos Picker API

    suspend fun googlePhotosStatus(): GooglePhotosStatus = json(GooglePhotosStatus.serializer(), "/integrations/google-photos/status")

    suspend fun startGooglePhotosConnectUrl(): String {
        val r = send("/integrations/google-photos/connect", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Google Photos is not configured on this server.")
        return parseJson(r.body.decodeToString())["url"].str ?: throw Exception("Missing Google Photos connect URL.")
    }

    suspend fun disconnectGooglePhotos() {
        ok(send("/integrations/google-photos", "DELETE"))
    }

    suspend fun createGooglePhotosSession(): GooglePhotosPickerSession {
        val r = send("/integrations/google-photos/session", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not start Google Photos picker.")
        return json.decodeFromString(GooglePhotosPickerSession.serializer(), r.body.decodeToString())
    }

    suspend fun pollGooglePhotosSession(sessionId: String, pageToken: String? = null): GooglePhotosPollResponse {
        val qs = if (pageToken.isNullOrBlank()) "" else query(listOf("pageToken" to pageToken))
        val r = send("/integrations/google-photos/session/${part(sessionId)}$qs")
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Google Photos picker session ended.")
        return json.decodeFromString(GooglePhotosPollResponse.serializer(), r.body.decodeToString())
    }

    suspend fun closeGooglePhotosSession(sessionId: String) {
        runCatching { send("/integrations/google-photos/session/${part(sessionId)}", "DELETE") }
    }

    suspend fun downloadGooglePickedMedia(baseUrl: String, type: String): ByteArray? {
        val r = runCatching {
            send("/integrations/google-photos/download", "POST", jobj("baseUrl" to j(baseUrl), "type" to j(type)))
        }.getOrNull() ?: return null
        return if (r.status in 200..299 && r.body.isNotEmpty()) r.body else null
    }

    // Google Calendar & .ics Feed Sync

    suspend fun googleCalendarStatus(): GoogleCalendarStatus = json(GoogleCalendarStatus.serializer(), "/integrations/google-calendar/status")

    suspend fun startGoogleCalendarConnectUrl(): String {
        val r = send("/integrations/google-calendar/connect", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Google Calendar is not configured on this server.")
        return parseJson(r.body.decodeToString())["url"].str ?: throw Exception("Missing Google Calendar connect URL.")
    }

    suspend fun disconnectGoogleCalendar() {
        ok(send("/integrations/google-calendar", "DELETE"))
    }

    suspend fun listGoogleCalendars(): List<GoogleCalendarInfo> {
        val r = send("/integrations/google-calendar/calendars")
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not load Google Calendars.")
        return json.decodeFromString(GoogleCalendarsResponse.serializer(), r.body.decodeToString()).calendars
    }

    suspend fun pullGoogleCalendarEvents(
        calendarId: String,
        daysBack: Int = 30,
        daysAhead: Int = 180,
        timeZone: String? = null,
    ): List<CalendarImport.Event> {
        var body = jobj("calendarId" to j(calendarId), "daysBack" to j(daysBack), "daysAhead" to j(daysAhead))
        if (!timeZone.isNullOrBlank()) body = body.with("timeZone", j(timeZone))
        val r = send("/integrations/google-calendar/pull", "POST", body)
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not pull Google Calendar events.")
        return json.decodeFromString(GoogleCalendarPullResponse.serializer(), r.body.decodeToString()).events
    }

    suspend fun fetchIcsFeed(url: String): String {
        val r = send("/integrations/ics/fetch", "POST", jobj("url" to j(url)))
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not load calendar feed.")
        return parseJson(r.body.decodeToString())["ics"].str ?: throw Exception("Invalid calendar feed response.")
    }

    // Outgoing Calendar Feed & Google Drive Backup

    suspend fun calendarFeedStatus(): CalendarFeedStatus =
        json(CalendarFeedStatus.serializer(), "/export/calendar-feed/status")

    suspend fun enableCalendarFeed(vaultId: String? = null, rotate: Boolean = false): CalendarFeedStatus {
        var body = jobj("rotate" to j(rotate))
        if (!vaultId.isNullOrBlank()) body = body.with("vaultId", j(vaultId))
        val r = send("/export/calendar-feed/enable", "POST", body)
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not enable calendar feed.")
        return withContext(Dispatchers.Default) {
            json.decodeFromString(CalendarFeedStatus.serializer(), r.body.decodeToString())
        }
    }

    suspend fun disableCalendarFeed() {
        ok(send("/export/calendar-feed", "DELETE"))
    }

    suspend fun driveBackupStatus(): DriveBackupStatus =
        json(DriveBackupStatus.serializer(), "/drive/backup/status")

    suspend fun uploadDriveBackup(backupJson: String, filename: String? = null): DriveBackupUploadResult {
        val path = if (filename.isNullOrBlank()) "/drive/backup" else "/drive/backup?filename=${part(filename)}"
        val raw = withContext(Dispatchers.Default) { backupJson.toByteArray(Charsets.UTF_8) }
        val r = send(path, "POST", raw = raw, type = "application/json")
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not upload backup to Google Drive.")
        return withContext(Dispatchers.Default) {
            json.decodeFromString(DriveBackupUploadResult.serializer(), r.body.decodeToString())
        }
    }

    // ── Chat Wave: GIFs, View-Once, and Shareable Space Folders ─────────────

    suspend fun trendingGifs(pos: String? = null, limit: Int = 24): GifSearchResponse {
        val params = buildList {
            add("limit" to limit.toString())
            if (!pos.isNullOrBlank()) add("pos" to pos)
        }
        return json(GifSearchResponse.serializer(), "/gifs/trending${query(params)}")
    }

    suspend fun searchGifs(q: String, pos: String? = null, limit: Int = 24): GifSearchResponse {
        val params = buildList {
            add("q" to q)
            add("limit" to limit.toString())
            if (!pos.isNullOrBlank()) add("pos" to pos)
        }
        return json(GifSearchResponse.serializer(), "/gifs/search${query(params)}")
    }

    suspend fun fetchGifBytes(url: String): Pair<ByteArray, String> {
        val r = send("/gifs/fetch", "POST", jobj("url" to j(url)))
        if (r.status !in 200..299 || r.body.isEmpty()) throw Exception(errorOf(r) ?: "Could not download GIF.")
        val b = r.body
        val ct = when {
            b.size >= 6 && b[0] == 'G'.code.toByte() && b[1] == 'I'.code.toByte() && b[2] == 'F'.code.toByte() && b[3] == '8'.code.toByte() -> "image/gif"
            b.size >= 12 && b[0] == 'R'.code.toByte() && b[1] == 'I'.code.toByte() && b[2] == 'F'.code.toByte() && b[3] == 'F'.code.toByte() &&
                b[8] == 'W'.code.toByte() && b[9] == 'E'.code.toByte() && b[10] == 'B'.code.toByte() && b[11] == 'P'.code.toByte() -> "image/webp"
            b.size >= 8 && b[4] == 'f'.code.toByte() && b[5] == 't'.code.toByte() && b[6] == 'y'.code.toByte() && b[7] == 'p'.code.toByte() -> "video/mp4"
            b.size >= 4 && b[0] == 0x1a.toByte() && b[1] == 0x45.toByte() && b[2] == 0xdf.toByte() && b[3] == 0xa3.toByte() -> "video/webm"
            url.lowercase().contains(".mp4") -> "video/mp4"
            url.lowercase().contains(".webp") -> "image/webp"
            else -> "image/gif"
        }
        return b to ct
    }

    suspend fun viewOnceState(): ViewOnceResponse = json(ViewOnceResponse.serializer(), "/view-once")

    suspend fun markCardViewedOnce(cardId: String): Long {
        val r = send("${card(cardId)}/view-once", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not mark view-once.")
        return parseJson(r.body.decodeToString())["viewedAt"].long ?: System.currentTimeMillis()
    }

    suspend fun folderInviteLinks(): List<FolderInviteLink> =
        json(FolderInviteLinksResponse.serializer(), "/folder-invites").links

    suspend fun createFolderInviteLink(
        name: String,
        vaultIds: List<String>,
        role: String = "editor",
        expiresInDays: Int? = null,
        maxUses: Int? = null,
    ): CreateFolderInviteResponse {
        var body = jobj("name" to j(name), "vaultIds" to jstrings(vaultIds), "role" to j(role))
        if (expiresInDays != null) body = body.with("expiresInDays", j(expiresInDays))
        if (maxUses != null) body = body.with("maxUses", j(maxUses))
        val r = send("/folder-invites", "POST", body)
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not create folder invite link.")
        return json.decodeFromString(CreateFolderInviteResponse.serializer(), r.body.decodeToString())
    }

    suspend fun revokeFolderInviteLink(token: String): List<FolderInviteLink> {
        val r = send("/folder-invites/${part(token)}", "DELETE")
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not revoke folder invite link.")
        return json.decodeFromString(FolderInviteLinksResponse.serializer(), r.body.decodeToString()).links
    }

    suspend fun previewFolderInvite(token: String): FolderInvitePreview {
        val r = send("/join-folder/${part(token)}")
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "This folder link could not be opened.")
        return json.decodeFromString(FolderInvitePreview.serializer(), r.body.decodeToString())
    }

    suspend fun acceptFolderInvite(token: String): JoinFolderResult {
        val r = send("/join-folder/${part(token)}", "POST", jobj())
        if (r.status !in 200..299) throw Exception(errorOf(r) ?: "Could not join this folder.")
        return json.decodeFromString(JoinFolderResult.serializer(), r.body.decodeToString())
    }
}

@Serializable
data class SyncLeaseStatus(
    val isLeader: Boolean,
    val leaderDeviceId: String,
    val leaderPlatform: String,
    val leaderPriority: Int,
    val expiresAt: Long,
    val ttlMs: Long,
)

@Serializable
data class SyncedTelegramLink(
    val chatId: String,
    val peerId: Long,
    val vaultId: String,
    val name: String,
    val mode: String = "all",
    val since: Long = 0L,
    val deleted: Boolean = false,
    val updatedAt: Long = 0L,
)

@Serializable
data class SyncedTelegramLinksResponse(val links: List<SyncedTelegramLink> = emptyList())

@Serializable
data class SyncedIntegrationLink(
    val provider: String,
    val sourceId: String,
    val sourceType: String,
    val title: String,
    val vaultId: String,
    val lastSyncedAt: Long = 0L,
    val meta: JsonObject? = null,
    val deleted: Boolean = false,
    val updatedAt: Long = 0L,
)

@Serializable
data class SyncedIntegrationLinksResponse(val links: List<SyncedIntegrationLink> = emptyList())

@Serializable
data class NotionStatus(val connected: Boolean, val workspaceName: String? = null, val oauthEnabled: Boolean = false)

@Serializable
data class NotionConnectResult(val connected: Boolean, val workspaceName: String)

@Serializable
data class NotionSearchItem(
    val id: String,
    val type: String,
    val title: String,
    val url: String = "",
    val editedAt: Long = 0L,
    val icon: String? = null,
)

@Serializable
data class NotionSearchResponse(val items: List<NotionSearchItem> = emptyList())

@Serializable
data class PulledNotionPage(
    val id: String,
    val title: String,
    val url: String = "",
    val createdAt: Long = 0L,
    val editedAt: Long = 0L,
    val tags: List<String> = emptyList(),
    val blocks: List<JsonObject> = emptyList(),
)

@Serializable
data class NotionPullResponse(
    val pages: List<PulledNotionPage> = emptyList(),
    val hasMore: Boolean = false,
    val nextCursor: String? = null,
)

@Serializable
data class GooglePhotosStatus(val connected: Boolean, val email: String? = null, val configured: Boolean = false)

@Serializable
data class GooglePhotosPickerSession(val id: String, val pickerUri: String, val pollingIntervalMs: Long = 3000L)

@Serializable
data class GooglePickedMediaItem(
    val id: String,
    val baseUrl: String,
    val mimeType: String = "image/jpeg",
    val filename: String = "",
    val createTime: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val type: String = "PHOTO",
)

@Serializable
data class GooglePhotosPollResponse(
    val ready: Boolean = false,
    val items: List<GooglePickedMediaItem> = emptyList(),
    val nextPageToken: String? = null,
)

@Serializable
data class GoogleCalendarStatus(
    val connected: Boolean,
    val email: String? = null,
    val configured: Boolean = false,
    val hasLinks: Boolean = false,
)

@Serializable
data class GoogleCalendarInfo(
    val id: String,
    val summary: String,
    val primary: Boolean = false,
    val backgroundColor: String? = null,
    val timeZone: String? = null,
    val accessRole: String = "reader",
)

@Serializable
data class GoogleCalendarsResponse(val calendars: List<GoogleCalendarInfo> = emptyList())

@Serializable
data class GoogleCalendarPullResponse(val events: List<CalendarImport.Event> = emptyList())

@Serializable
data class CalendarFeedStatus(
    val enabled: Boolean = false,
    val url: String? = null,
    val vaultId: String? = null,
)

@Serializable
data class DriveBackupStatus(
    val driveConnected: Boolean = false,
    val lastBackupAt: Long? = null,
    val filename: String? = null,
    val bytes: Long? = null,
    val fileId: String? = null,
)

@Serializable
data class DriveBackupUploadResult(
    val ok: Boolean = true,
    val fileId: String = "",
    val filename: String = "",
    val bytes: Long = 0L,
    val lastBackupAt: Long = 0L,
)

@Serializable
data class GifItem(
    val id: String,
    val title: String = "GIF",
    val previewUrl: String,
    val url: String,
    val mime: String = "image/gif",
    val width: Int = 320,
    val height: Int = 240,
)

@Serializable
data class GifSearchResponse(
    val configured: Boolean = false,
    val provider: String? = null,
    val next: String? = null,
    val items: List<GifItem> = emptyList(),
)

@Serializable
data class ViewOnceRecord(
    val viewedAt: Long? = null,
    val viewedByOther: Boolean = false,
)

@Serializable
data class ViewOnceResponse(
    val viewed: Map<String, ViewOnceRecord> = emptyMap(),
)

@Serializable
data class FolderInviteLink(
    val token: String,
    val name: String,
    val vaultIds: List<String> = emptyList(),
    val role: String = "editor",
    val createdAt: Long = 0L,
    val expiresAt: Long? = null,
    val maxUses: Int? = null,
    val uses: Int = 0,
)

/** What a folder link's role lets people do, and how much of the link is left, in the web's words. */
object FolderInviteWords {
    fun role(role: String) = if (role == "viewer") "Can view and comment" else "Can edit"

    fun used(link: FolderInviteLink) = "Used ${link.uses}${link.maxUses?.let { "/$it" }.orEmpty()} ${if (link.uses == 1) "time" else "times"}"

    /** "Expires Jan 4, 2027 · 3 uses left"; null for a link without limits. */
    fun limits(preview: FolderInvitePreview, locale: java.util.Locale = java.util.Locale.getDefault(), zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): String? =
        listOfNotNull(
            preview.expiresAt?.let {
                val day = java.time.Instant.ofEpochMilli(it).atZone(zone).toLocalDate()
                "Expires " + java.time.format.DateTimeFormatter.ofLocalizedDate(java.time.format.FormatStyle.MEDIUM).withLocale(locale).format(day)
            },
            preview.remainingUses?.let { "$it ${if (it == 1) "use" else "uses"} left" },
        ).joinToString(" · ").ifEmpty { null }
}

@Serializable
data class FolderInviteLinksResponse(val links: List<FolderInviteLink> = emptyList())

@Serializable
data class CreateFolderInviteResponse(
    val link: FolderInviteLink,
    val links: List<FolderInviteLink> = emptyList(),
)

@Serializable
data class FolderInviteSpace(
    val id: String,
    val name: String,
    val membersCount: Int = 1,
)

@Serializable
data class FolderInvitePreview(
    val name: String,
    val inviterName: String = "Someone",
    val role: String = "editor",
    val spaces: List<FolderInviteSpace> = emptyList(),
    val expiresAt: Long? = null,
    val remainingUses: Int? = null,
)

@Serializable
data class JoinFolderResult(
    val folder: ChatFolder,
    val joinedVaultIds: List<String> = emptyList(),
    val alreadyMemberVaultIds: List<String> = emptyList(),
    val skippedVaultIds: List<String> = emptyList(),
)
