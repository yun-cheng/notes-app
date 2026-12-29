package dev.notesapp.app

import androidx.activity.compose.BackHandler
import android.content.Context
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.setValue
import dev.notesapp.core.AI_ACCESS_LABELS
import dev.notesapp.core.ApiError
import dev.notesapp.core.Account
import dev.notesapp.core.Aliases
import dev.notesapp.core.Board
import dev.notesapp.core.Card
import dev.notesapp.core.CardAuthor
import dev.notesapp.core.CardIndex
import dev.notesapp.core.CardReply
import dev.notesapp.core.CardSearch
import dev.notesapp.core.CardType
import dev.notesapp.core.Doc
import dev.notesapp.core.DateKey
import dev.notesapp.core.Entry
import dev.notesapp.core.FavoriteSticker
import dev.notesapp.core.FeedReadOutbox
import dev.notesapp.core.FeedReads
import dev.notesapp.core.ForwardEntry
import dev.notesapp.core.Repository
import dev.notesapp.core.SaveContext
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SaveResult
import dev.notesapp.core.SeenEntry
import dev.notesapp.core.ServerApi
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.SharedCard
import dev.notesapp.core.SharedInto
import dev.notesapp.core.StickerCollection
import dev.notesapp.core.StickerFile
import dev.notesapp.core.Stickers
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.TelegramMediaOut
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultSeen
import dev.notesapp.core.isWritableTarget
import dev.notesapp.core.aiSession
import dev.notesapp.core.bool
import dev.notesapp.core.complete
import dev.notesapp.core.parseJson
import dev.notesapp.core.reopen
import dev.notesapp.core.save
import dev.notesapp.core.MemoryStore
import dev.notesapp.core.MediaPatch
import dev.notesapp.core.PhotoMeta
import dev.notesapp.core.PhotoVisionRow
import dev.notesapp.core.VisionAnalyzeResult
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.str
import dev.notesapp.core.with

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.UUID

private const val VISION_FLUSH_INTERVAL_NS = 5_000_000_000L

/** How a space or list is laid out, matching the web's `LayoutMenu`. */
enum class SpaceLayout(val label: String, val isHeld: Boolean = false) {
    List("List"),
    Board("Board"),
    Calendar("Calendar"),
    Timeline("Timeline"),
    Map("Map"),
    Photos("Photos", isHeld = true),
    Links("Links", isHeld = true),
    Files("Files", isHeld = true),
}

/** Which secondary place of a space is currently open (ticked in its `⋯` menu). */
enum class SpacePlace { Archive, Trash, History, Settings }

/** What the main column shows. */
sealed class Page {
    data class Journal(val filter: StreamFilter = StreamFilter()) : Page()
    data class Trash(val filter: StreamFilter = StreamFilter(across = true)) : Page()
    data class History(val filter: StreamFilter = StreamFilter(across = true)) : Page()
    data class Calendar(val filter: StreamFilter = StreamFilter(type = StreamFilter.EntryType.todo, across = true)) : Page()
    data class Timeline(val filter: StreamFilter = StreamFilter(type = StreamFilter.EntryType.todo, across = true)) : Page()
    data class Map(val filter: StreamFilter = StreamFilter(across = true)) : Page()
    data class Photos(val filter: StreamFilter = StreamFilter(across = true), val personId: String? = null) : Page()
    data class Links(val filter: StreamFilter = StreamFilter(across = true)) : Page()
    data class Files(val filter: StreamFilter = StreamFilter(across = true)) : Page()
    data class SpaceSettings(val vaultId: String, val initialSection: SpaceSettingsSection? = null) : Page()
    data class FeedPost(val cardId: String, val vaultId: String? = null) : Page()
    data object Tags : Page()
    data object Reminders : Page()
    data object Vaults : Page()
    data object Settings : Page()
    data object Search : Page()

    /** The space ID when this page is scoped to a single space (not across spaces). */
    val scopedVaultId: String?
        get() = when (this) {
            is Journal -> filter.vaultId.takeIf { !filter.across }
            is Trash -> filter.vaultId.takeIf { !filter.across }
            is History -> filter.vaultId.takeIf { !filter.across }
            is Calendar -> filter.vaultId.takeIf { !filter.across }
            is Timeline -> filter.vaultId.takeIf { !filter.across }
            is Map -> filter.vaultId.takeIf { !filter.across }
            is Photos -> filter.vaultId.takeIf { !filter.across }
            is Links -> filter.vaultId.takeIf { !filter.across }
            is Files -> filter.vaultId.takeIf { !filter.across }
            is SpaceSettings -> vaultId
            is FeedPost -> vaultId
            else -> null
        }

    /** Any space ID referenced by this page, including cross-space views filtered to a single space. */
    val referencedVaultId: String?
        get() = when (this) {
            is Journal -> filter.vaultId
            is Trash -> filter.vaultId
            is History -> filter.vaultId
            is Calendar -> filter.vaultId
            is Timeline -> filter.vaultId
            is Map -> filter.vaultId
            is Photos -> filter.vaultId
            is Links -> filter.vaultId
            is Files -> filter.vaultId
            is SpaceSettings -> vaultId
            is FeedPost -> vaultId
            else -> null
        }

    companion object {
        /** The page to open when picking a space: its configured `defaultLayout` when unlocked, else List (newest-first for Feed Spaces). */
        fun forSpace(vault: Vault, locked: Boolean): Page {
            val defaultSort = if (vault.isFeedSpace) StreamFilter.Sort.Newest else StreamFilter.Sort.Written
            if (locked || vault.isFeedSpace) return Journal(StreamFilter(vaultId = vault.id, sort = defaultSort))
            return when (vault.chat?.defaultLayout) {
                "board" -> Journal(StreamFilter(vaultId = vault.id, board = "state"))
                "calendar" -> Calendar(StreamFilter(type = StreamFilter.EntryType.todo, vaultId = vault.id, across = false))
                "timeline" -> Timeline(StreamFilter(type = StreamFilter.EntryType.todo, vaultId = vault.id, across = false))
                "map" -> Map(StreamFilter(vaultId = vault.id, across = false))
                "photos" -> Photos(StreamFilter(vaultId = vault.id, across = false))
                "links" -> Links(StreamFilter(vaultId = vault.id, across = false))
                "files" -> Files(StreamFilter(vaultId = vault.id, across = false))
                else -> Journal(StreamFilter(vaultId = vault.id, sort = defaultSort))
            }
        }
    }
}

/** The list of spaces: no stream mixes every space. */
val Page.isList get() = (this as? Page.Journal)?.filter?.mixesSpaces == true

/**
 * Where the page is, apart from how it's narrowed or ordered: a space (including its layouts),
 * a space's Archive/Trash/History/Settings, the cross-space Archive, a todo status (Today), a tag, a day,
 * or the page itself. Going to another place is a step back; a change in one isn't.
 */
val Page.place: String
    get() = when (this) {
        is Page.Journal -> when {
            filter.vaultId != null && !filter.across -> if (filter.archived) "space-archive:${filter.vaultId}" else "space:${filter.vaultId}"
            filter.archived -> "archive"
            filter.status != null -> "status:${filter.status}"
            filter.tagId != null -> "tag:${filter.tagId}"
            filter.`when` != null -> "when:${filter.`when`}"
            else -> "journal"
        }
        is Page.Calendar -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "calendar"
        is Page.Timeline -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "timeline"
        is Page.Map -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "map"
        is Page.Photos -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "photos"
        is Page.Links -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "links"
        is Page.Files -> if (filter.vaultId != null && !filter.across) "space:${filter.vaultId}" else "files"
        is Page.Trash -> if (filter.vaultId != null && !filter.across) "space-trash:${filter.vaultId}" else "trash"
        is Page.History -> if (filter.vaultId != null && !filter.across) "space-history:${filter.vaultId}" else "history"
        is Page.SpaceSettings -> "space-settings:$vaultId"
        is Page.FeedPost -> "feed-post:$cardId"
        else -> this::class.simpleName ?: "page"
    }

/**
 * The pages under the one shown, after going from `old` to `new`, matching Web PR #130 space-scoped Back isolation:
 * - Staying inside the same Space pushes sub-pages (`FeedPost`, `SpaceSettings`, space `Archive`/`Trash`/`History`,
 *   quoted-post chains) onto the Back stack.
 * - Switching to another Space (or entering any Space root from outside) resets `trail` so Back never jumps across
 *   Spaces (keeping Phone Back from a Space root -> `SpacesHome` intact).
 * - Jumping from a Space into a cross-space `#tag` view preserves `old` so Back returns to the Space.
 */
internal fun trailAfter(trail: List<Page>, old: Page, new: Page): List<Page> {
    if (new.isList || old.isList) return emptyList()
    val oldVault = old.scopedVaultId
    val newVault = new.scopedVaultId
    // Navigating to any Space root (whether switching spaces or returning from a sub-page via
    // sidebar tap / TopBar fallback) starts a clean Space-scoped trail so Back never loops into a sub-page.
    if (newVault != null && new.place == "space:$newVault") return emptyList()
    if (oldVault != newVault) {
        if (oldVault != null && newVault != null) return emptyList()
        val jumpingToTag = new is Page.Journal && new.filter.tagId != null
        if (oldVault != null && !jumpingToTag) return emptyList()
    }
    if (old.place == new.place) return trail
    return (trail + old).takeLast(20)
}

/** A panel an entry's menu opened: its tags, due date, vaults, sharing or history. */
sealed class EntryPanel(open val id: String) {
    data class Tags(override val id: String) : EntryPanel(id)
    data class Due(override val id: String) : EntryPanel(id)
    data class Place(override val id: String) : EntryPanel(id)
    data class Vaults(override val id: String) : EntryPanel(id)
    data class Share(override val id: String) : EntryPanel(id)
    data class History(override val id: String) : EntryPanel(id)
    /** [reminder] is the one to change, where an entry has two; else the person's own. */
    data class Remind(override val id: String, val reminder: String? = null) : EntryPanel(id)
    data class ScheduleExisting(override val id: String) : EntryPanel(id)
}

/** An entry being replied to in the journal box, optionally quoting a highlighted excerpt from it. */
data class ReplyTarget(val card: Card, val quote: String? = null)

data class Toast(
    val message: String,
    val undo: Boolean,
    val id: String = UUID.randomUUID().toString(),
    /** Offers Your data in Settings, where Google Drive is connected. */
    val settings: Boolean = false,
    /** Something else it offers: its name, and what it does. */
    val action: Pair<String, () -> Unit>? = null,
    /** What it asks: it stays until one is picked or it's dismissed, as the web's sticky ones. */
    val choices: List<Pair<String, () -> Unit>> = emptyList(),
    /** Optional custom handler invoked instead of plain `model.undo()` when `undo` is tapped. */
    val onUndo: (() -> Unit)? = null,
)

/** Where the upload queue stands, as the web's `PhotoState`. */
data class UploadState(
    /** Photos and files added here that the server doesn't have yet. */
    val waiting: Int = 0,
    /** Why they wait, if they're stuck. */
    val problem: Problem? = null,
    /** The spaces with some waiting because their owner's Google Drive isn't connected. */
    val noDrive: Set<String> = emptySet(),
) {
    enum class Problem { needsDrive, notConfigured, offline, signedOut, failed }
}

/** How many of the newest entries the journal shows at launch while every card is read (`AppModel.preview`). */
private const val PREVIEW_SIZE = 300

/** How long the cards stay as they are before search is made ready for them unasked. */
private const val SEARCH_SETTLE_MS = 1_500L

/** Everything the app's screens read: the account, its vaults and cards, and sync. As the web app's `CardsContext`. */
class AppModel(internal val context: Context, val site: String) {
    enum class Phase { loading, signedOut, signedIn }

    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /**
     * For what a person asked for on a page, a sheet or an entry: it's finished though that closes or scrolls away
     * (`rememberCoroutineScope` would drop it), but not once the account changes.
     */
    val accountScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val tokens = Tokens(context)

    var phase by mutableStateOf(Phase.loading); private set
    var account by mutableStateOf<Account?>(null); private set
    /** Resolved developer + user feature flags for the active account, cached per account for offline startup. */
    var features by mutableStateOf(dev.notesapp.core.FeatureFlags.defaultState()); private set
    private var featuresVersion = 0

    fun isFeatureEnabled(key: String): Boolean = features.isEnabled(key)

    private var featuresAskedAt = 0L

    /**
     * Whether a feature is on, asking the server again when its last answer is over five minutes old: for what can't be
     * taken back, such as writing to Telegram, so switching it off in /admin stops apps already open within minutes.
     * Offline, the last answer holds.
     */
    suspend fun stillAllowed(key: String): Boolean = withContext(Dispatchers.Main) {
        val accId = account?.id
        val now = System.currentTimeMillis()
        if (accId != null && now - featuresAskedAt > 5 * 60_000L) {
            featuresAskedAt = now
            val version = featuresVersion
            // Not held up by a server that doesn't answer.
            val remote = kotlinx.coroutines.withTimeoutOrNull(5_000) { runCatching { withContext(Dispatchers.IO) { api.features() } }.getOrNull() }
            if (remote != null && account?.id == accId && featuresVersion == version) {
                features = remote
                Settings.saveFeaturesCache(accId, remote)
            }
        }
        isFeatureEnabled(key)
    }

    fun updateFeatures(overrides: Map<String, Boolean>? = null, goals: List<String>? = null) {
        val accId = account?.id ?: return
        val prev = features
        val reqVersion = ++featuresVersion
        val optimistic = dev.notesapp.core.FeatureFlags.applyOptimistic(prev, overrides, goals)
        features = optimistic
        Settings.saveFeaturesCache(accId, optimistic)
        scope.launch {
            try {
                val saved = withContext(Dispatchers.IO) { api.updateFeatures(overrides = optimistic.overrides, goals = optimistic.goals) }
                if (account?.id == accId && featuresVersion == reqVersion) {
                    features = saved
                    Settings.saveFeaturesCache(accId, saved)
                }
            } catch (_: Exception) {
                if (account?.id == accId && featuresVersion == reqVersion) {
                    features = prev
                    Settings.saveFeaturesCache(accId, prev)
                    say("Couldn’t save feature settings. Check your connection.")
                }
            }
        }
    }
    /** Privacy-first product analytics & crash reporting (first-party + optional PostHog/Sentry). */
    val telemetry: dev.notesapp.core.TelemetryClient = dev.notesapp.core.TelemetryClient(
        appVersion = BuildConfig.VERSION_NAME,
        enabled = { Settings.telemetryEnabled },
        sendEvents = { p, evs -> if (account != null) api.sendTelemetryEvents(p, evs) },
        sendError = { p, ver, route, name, msg -> if (account != null) api.sendTelemetryError(p, ver, route, name, msg) },
    )
    private var telemetryConfigured = false
    private var lastSearchTrackedAt = 0L

    fun trackEvent(event: String, route: String? = null) {
        telemetry.track(event, route)
        if (telemetry.pendingCount() >= 10) flushTelemetry()
    }

    fun trackPage(p: Page) {
        val route = when (p) {
            is Page.Journal -> if (p.filter.vaultId != null) "/vault/:id" else "/journal"
            is Page.Trash -> "/trash"
            is Page.History -> "/history"
            is Page.Calendar -> "/calendar"
            is Page.Timeline -> "/timeline"
            is Page.Map -> "/map"
            is Page.Photos -> "/photos"
            is Page.Links -> "/links"
            is Page.Files -> "/files"
            is Page.SpaceSettings -> "/vault/:id"
            is Page.FeedPost -> "/vault/:id/post"
            Page.Tags -> "/tags"
            Page.Reminders -> "/reminders"
            Page.Vaults -> "/vaults"
            Page.Settings -> "/settings"
            Page.Search -> "/search"
        }
        trackEvent("page_viewed", route)
    }

    fun flushTelemetry() {
        if (account == null) return
        scope.launch(Dispatchers.IO) { telemetry.flush() }
    }
    /** Last-seen entry watermark + optional manual unread flag per space, synced privately across devices via Drafts. */
    var vaultSeen by mutableStateOf<Map<String, SeenEntry>>(emptyMap()); private set

    private fun saveVaultSeenPref(accountId: String, vaultId: String, entry: SeenEntry) {
        context.getSharedPreferences("vault_seen_$accountId", Context.MODE_PRIVATE)
            .edit()
            .putString(vaultId, entry.json.toString())
            .apply()
    }

    private fun loadVaultSeen(accountId: String) {
        val prefs = context.getSharedPreferences("vault_seen_$accountId", Context.MODE_PRIVATE)
        val map = mutableMapOf<String, SeenEntry>()
        for ((k, v) in prefs.all) {
            val parsed = when (v) {
                is Number -> SeenEntry(at = v.toLong().coerceAtLeast(0L))
                is String -> SeenEntry.parse(parseJson(v))
                else -> null
            }
            if (parsed != null) map[k] = parsed
        }
        // Hydrate any synced `seen` drafts already pulled on this device.
        for ((vid, raw) in Drafts.list("seen")) {
            val remote = SeenEntry.parse(raw) ?: continue
            val merged = VaultSeen.mergeRemote(map[vid], remote)
            if (merged != null) {
                map[vid] = merged
                saveVaultSeenPref(accountId, vid, merged)
            }
        }
        vaultSeen = map
        Drafts.onRemoteChange = { kind, key, value ->
            when (kind) {
                "seen" -> applyRemoteVaultSeen(key, value)
                "stickers" -> applyRemoteStickerMeta(key, value)
                "translate" -> scope.launch(Dispatchers.Main) { Translations.applyRemoteDraft(key, value) }
            }
        }
    }

    private fun applyRemoteVaultSeen(vaultId: String, raw: kotlinx.serialization.json.JsonElement?) {
        val accId = account?.id ?: return
        val remote = SeenEntry.parse(raw) ?: return
        scope.launch(Dispatchers.Main) {
            if (account?.id != accId) return@launch
            val merged = VaultSeen.mergeRemote(vaultSeen[vaultId], remote) ?: return@launch
            vaultSeen = vaultSeen + (vaultId to merged)
            saveVaultSeenPref(accId, vaultId, merged)
        }
    }

    fun isVaultManuallyUnread(vaultId: String): Boolean = vaultSeen[vaultId]?.unread == true

    /** What the space that's open marks as seen. Kept here as opening a post leaves the space's page, and coming back isn't a visit. */
    var spaceVisit = dev.notesapp.core.SpaceVisit()
    /** Goes up each time a feed is refreshed or its sources synced. */
    var feedRefreshes by mutableIntStateOf(0)

    /** When a space already open was clicked again. */
    private var lastRevisit = "" to 0L

    /** A click on the space that's open, which is a visit too. */
    fun revisit(vaultId: String) {
        if (vaultId in lockedVaults) return
        lastRevisit = vaultId to System.currentTimeMillis()
        val newest = newestIn(vaultId)
        markVaultSeen(vaultId, newest.at, newest.feedAt)
    }

    fun revisitedAt(vaultId: String): Long = if (lastRevisit.first == vaultId) lastRevisit.second else 0L

    fun newestIn(vaultId: String): dev.notesapp.core.Newest =
        VaultSeen.newestIn(index, sharedInto, vaultId, encrypted = vault(vaultId)?.isEncrypted == true)

    fun markVaultSeen(vaultId: String, at: Long, feedAt: Long = 0L) {
        val accId = account?.id ?: return
        val entry = VaultSeen.markSeen(vaultSeen[vaultId], at, feedAt) ?: return
        vaultSeen = vaultSeen + (vaultId to entry)
        saveVaultSeenPref(accId, vaultId, entry)
        Drafts.set("seen", vaultId, entry.json)
    }

    fun markVaultUnread(vaultId: String) {
        val accId = account?.id ?: return
        val entry = VaultSeen.markUnread(vaultSeen[vaultId]) ?: return
        vaultSeen = vaultSeen + (vaultId to entry)
        saveVaultSeenPref(accId, vaultId, entry)
        Drafts.set("seen", vaultId, entry.json)
    }

    /** What the sidebar's counts and previews were worked out from: they're worked out again only when it changes. */
    private class SidebarKey(
        val index: CardIndex,
        val sharedInto: SharedInto,
        val seen: Map<String, SeenEntry>,
        val locked: Set<String>,
        val vaults: List<Vault>,
        val translationRev: Int,
        val readFeedIds: Set<String>,
        val topFeedPreviewRev: Int,
    ) {
        fun same(o: SidebarKey?) = o != null &&
            o.index === index &&
            o.sharedInto === sharedInto &&
            o.seen === seen &&
            o.locked == locked &&
            o.vaults == vaults &&
            o.translationRev == translationRev &&
            o.readFeedIds === readFeedIds &&
            o.topFeedPreviewRev == topFeedPreviewRev
    }
    private var unreadMemo: Pair<SidebarKey, Map<String, Int>>? = null
    private var previewsMemo: Pair<SidebarKey, Map<String, VaultPreview>>? = null
    private val sidebarKey get() = SidebarKey(index, sharedInto, vaultSeen, lockedVaults, vaults, Translations.revision, readFeedIds, FeedInteractionsStore.topPreviewVersion)

    /**
     * How many entries other members wrote in each shared or visited Telegram chat space this device can read since
     * it was last seen, and how many feed posts reached each feed since it was last visited, plus any space manually marked unread (showing at least 1).
     */
    fun unreadCounts(): Map<String, Int> {
        val key = sidebarKey
        unreadMemo?.let { (k, counts) -> if (key.same(k)) return counts }
        val counts = VaultSeen.unreadBySpace(key.index, key.sharedInto, key.vaults, key.locked, accountId, key.seen, key.readFeedIds)
        unreadMemo = key to counts
        return counts
    }

    fun unreadCount(vault: Vault): Int = unreadCounts()[vault.id] ?: 0
    var accounts by mutableStateOf<List<Account>>(emptyList()); private set
    /** Cross-device synced sticker favorites, collections, search labels, and Telegram sticker scope. */
    var favoriteStickers by mutableStateOf<List<FavoriteSticker>>(emptyList()); private set
    var stickerCollections by mutableStateOf<List<StickerCollection>>(emptyList()); private set
    var stickerLabels by mutableStateOf<Map<String, String>>(emptyMap()); private set
    var tgStickersEverywhere by mutableStateOf(false); private set
    /** Voice, video, and group call controller (shared spaces, Telegram invite calls, and `/call/:token` guest links). */
    val calls = CallController(this, context)
    /** Server-backed Telegram-style entry reminders & scheduled messages. */
    val entryReminders = EntryRemindersState(this)
    /** Shared vault IDs where at least one other member is currently online (for sidebar green dots). */
    var onlineSpaces by mutableStateOf<Set<String>>(emptySet()); private set
    private var onlinePollJob: Job? = null
    var vaults by mutableStateOf<List<Vault>>(emptyList()); private set
    var chatFolders by mutableStateOf<List<dev.notesapp.core.ChatFolder>>(emptyList()); private set
    var notifyDefault by mutableStateOf("all"); private set
    var shared by mutableStateOf<List<SharedCard>>(emptyList()); private set
    /** Where the Map is to open, from Show on map, until it has. */
    var mapFocus by mutableStateOf<MapFocus?>(null)
    /** Decoded private photo/video locations (`photo_places`), keyed by photo/video ID. */
    var photoPlaces by mutableStateOf<Map<String, dev.notesapp.core.KnownPhotoPlace>>(emptyMap()); private set
    /** What was taken out of each of this account's photos' and videos' files before they were sealed, by attachment ID. */
    var placePatches: Map<String, dev.notesapp.core.PlacePatch> = emptyMap(); private set
    private var rawPhotoPlaces: List<dev.notesapp.core.PhotoPlaceRow> = emptyList()
    /** The places read now, each as it was read: one that hasn't changed isn't opened again. A locked space's aren't kept. */
    private var placeRecords: Map<String, Pair<String, dev.notesapp.core.PlaceRecord>> = emptyMap()

    /** Workers AI recognized summary/labels/OCR/embedding for non-encrypted photos (`photo_vision`), keyed by photo/video ID. */
    var photoVision by mutableStateOf<Map<String, PhotoVisionRow>>(emptyMap()); private set
    private var photoVisionVectors: Map<String, ByteArray> = emptyMap()
    /** What photos taken moments apart look like, for stacking a shot retaken. */
    val looks = PhotoLooks()
    private val visionQueryCache = LinkedHashMap<String, ByteArray?>()
    private var visionStopRequested = false

    data class VisionScanProgress(
        val running: Boolean = false,
        val done: Int = 0,
        val total: Int = 0,
        val limited: Boolean = false,
        val unavailable: Boolean = false,
    )
    var visionProgress by mutableStateOf(VisionScanProgress()); private set
    /** When a recognized label chip is tapped in Photo Details, PhotosPage consumes this to open search for that label. */
    var pendingPhotosQuery by mutableStateOf<String?>(null)

    @kotlinx.serialization.Serializable
    private data class PendingPhotoPlace(
        val photoId: String,
        val vaultId: String,
        val data: String? = null,
        val deleted: Boolean = false,
    )

    fun saveChatFolders(folders: List<dev.notesapp.core.ChatFolder>) {
        scope.launch {
            try {
                repo.setChatFoldersLocal(folders)
                sync?.schedule(scope, 0)
            } catch (_: Exception) {
                say("Couldn't save folders.")
            }
        }
    }

    /** Updates this account's default notification mode for shared spaces. */
    fun saveNotifyDefault(mode: String) {
        val was = notifyDefault
        notifyDefault = mode
        scope.launch {
            runCatching { repo.putNotifyDefault(mode) }
            try {
                api.updateNotifyDefault(mode)
            } catch (_: Exception) {
                notifyDefault = was
                runCatching { repo.putNotifyDefault(was) }
                say("Connect to the internet to change the default.")
            }
        }
    }

    data class VaultPreview(val lastAt: Long, val preview: String, val timeLabel: String)

    private var otherAuthorsIndex: CardIndex? = null
    private var otherAuthorsByVault: Map<String, Int> = emptyMap()

    private fun otherAuthorCount(vaultId: String): Int {
        val idx = index
        if (idx !== otherAuthorsIndex) {
            val sets = HashMap<String, HashSet<String>>()
            for (c in idx.live) {
                val aid = c.author?.id ?: continue
                if (aid == accountId) continue
                val s = sets.getOrPut(c.vaultId) { HashSet(2) }
                if (s.size < 2) s.add(aid)
            }
            otherAuthorsByVault = sets.mapValues { it.value.size }
            otherAuthorsIndex = idx
        }
        return otherAuthorsByVault[vaultId] ?: 0
    }

    /** Whether a vault is a 1-on-1 chat (no sender names over entries, pinned bar, or chat list). */
    fun isOneOnOne(vault: Vault): Boolean {
        if (!vault.isChatSpace || vault.isSavedMessages) return false
        if (vault.chat?.telegram?.personal != null || vault.chat?.whatsapp?.personal != null) return vault.isOneOnOne(0)
        return vault.isOneOnOne(otherAuthorCount(vault.id))
    }

    /** Cached server events for shared spaces so re-opening shows them immediately. */
    val spaceEventsCache = androidx.compose.runtime.mutableStateMapOf<String, List<dev.notesapp.core.SpaceEvent>>()

    fun loadSpaceEvents(vaultId: String) {
        val expectedAccount = account?.id ?: return
        val apiClient = api
        scope.launch {
            val got = try {
                apiClient.spaceEvents(vaultId)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return@launch
            }
            if (account?.id == expectedAccount) {
                spaceEventsCache[vaultId] = got
            }
        }
    }

    fun authorFor(vaultId: String?): CardAuthor? {
        val base = account?.let { CardAuthor(it.id, it.name, it.picture) }
        return Aliases.authorForVault(base, vaultId?.let(::vault))
    }

    /** Pins or unpins an entry; in a shared space, pinning writes a centered "You pinned “…”" line in the same undo group. */
    fun togglePin(card: Card, pin: Boolean) {
        val group = repo.action()
        val at = if (pin) System.currentTimeMillis() else null
        val isSharedSpace = (vault(card.vaultId)?.members ?: 1) > 1
        val author = authorFor(card.vaultId)
        perform { r ->
            r.update(card.id, group = group) { it.withPinnedAt(at) }
            if (pin && isSharedSpace) {
                val reply = dev.notesapp.core.CardReply(
                    id = card.id,
                    authorName = card.author?.name,
                    preview = card.displayTitle.take(120),
                )
                val extra = buildMap<String, kotlinx.serialization.json.JsonElement> {
                    put("service", j("pinned"))
                    put("replyTo", reply.json)
                    author?.let { put("author", it.json) }
                }
                r.createNote(vaultId = card.vaultId, extra = kotlinx.serialization.json.JsonObject(extra), group = group)
            }
        }
        say(if (pin) "Pinned" else "Unpinned", undoable = true)
    }

    /** Each space's last message and its time, worked out again only when the cards or spaces change. */
    fun vaultPreviews(): Map<String, VaultPreview> {
        val key = sidebarKey
        previewsMemo?.let { (k, previews) -> if (key.same(k)) return previews }
        return computeVaultPreviews().also { previewsMemo = key to it }
    }

    private fun computeVaultPreviews(): Map<String, VaultPreview> {
        // The newest entry in each vault, its own or shared into it, plus non-self author counts and Feed Space candidates in one pass.
        val latestByVault = mutableMapOf<String, Card>()
        val feedCardsByVault = HashMap<String, MutableList<Card>>()
        val authorSets = HashMap<String, HashSet<String>>()
        val vaultById = vaults.associateBy { it.id }
        val feedSpaceIds = vaults.filter { it.isFeedSpace }.mapTo(HashSet<String>()) { it.id }
        val nowCheck = System.currentTimeMillis()
        for (card in index.live) {
            val aid = card.author?.id
            if (aid != null && aid != accountId) {
                val s = authorSets.getOrPut(card.vaultId) { HashSet(2) }
                if (s.size < 2) s.add(aid)
            }
            if (!card.isEntry || card.archived || card.template) continue
            if (card.isExpired(vaultById[card.vaultId]?.chat, nowCheck)) continue
            val homeFeedSettings = vaultById[card.vaultId]?.chat?.feed
            val homeSensitive = card.feed != null && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(card.feed, homeFeedSettings)
            if (!homeSensitive && card.createdAt > (latestByVault[card.vaultId]?.createdAt ?: Long.MIN_VALUE)) latestByVault[card.vaultId] = card
            if (card.vaultId in feedSpaceIds) {
                feedCardsByVault.getOrPut(card.vaultId) { ArrayList<Card>() }.add(card)
            }
            val extra = sharedInto[card.id]
            if (extra != null) {
                for (vid in extra) {
                    if (card.isExpired(vaultById[vid]?.chat, nowCheck)) continue
                    val targetSensitive = homeSensitive ||
                        (card.feed != null && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(card.feed, vaultById[vid]?.chat?.feed))
                    if (!targetSensitive && card.createdAt > (latestByVault[vid]?.createdAt ?: Long.MIN_VALUE)) latestByVault[vid] = card
                    if (vid in feedSpaceIds && vid != card.vaultId) {
                        feedCardsByVault.getOrPut(vid) { ArrayList<Card>() }.add(card)
                    }
                }
            }
        }
        otherAuthorsIndex = index
        otherAuthorsByVault = authorSets.mapValues { it.value.size }
        val nowMs = System.currentTimeMillis()
        val zone = java.time.ZoneId.systemDefault()
        val nowZdt = java.time.Instant.ofEpochMilli(nowMs).atZone(zone)
        val todayDate = nowZdt.toLocalDate()
        val yesterdayDate = todayDate.minusDays(1)
        val timeFmt = dev.notesapp.core.ClockTime.formatter()
        val dayFmt = java.time.format.DateTimeFormatter.ofPattern("EEE", java.util.Locale.getDefault())
        val dateFmt = java.time.format.DateTimeFormatter.ofPattern("MMM d", java.util.Locale.getDefault())

        fun formatTime(ms: Long): String {
            if (ms <= 0L) return ""
            val diff = nowMs - ms
            if (diff in 0 until 60_000L) return "now"
            if (diff in 0 until 60 * 60_000L) return "${diff / 60_000L}m"
            val zdt = java.time.Instant.ofEpochMilli(ms).atZone(zone)
            val d = zdt.toLocalDate()
            return when {
                d == todayDate -> zdt.format(timeFmt)
                d == yesterdayDate -> "Yesterday"
                diff in 0 until 6 * 24 * 60 * 60_000L -> zdt.format(dayFmt)
                else -> zdt.format(dateFmt)
            }
        }

        val out = mutableMapOf<String, VaultPreview>()
        for (v in vaults) {
            out[v.id] = when {
                v.isWithheld -> VaultPreview(0L, if (v.isEncrypted) "Waiting to be let in" else "Set a PIN to view", "")
                v.id in lockedVaults -> {
                    val display = v.resolveLockedDisplay(true)
                    val lastAt = index.lockedLastAt[v.id] ?: 0L
                    VaultPreview(lastAt, display.preview, if (lastAt > 0L) formatTime(lastAt) else "")
                }
                v.isFeedSpace -> {
                    val pick = dev.notesapp.core.FeedDigest.pickTopFeedCard(
                        cards = feedCardsByVault[v.id].orEmpty(),
                        vault = v,
                        readFeedIds = readFeedIds,
                        rememberedTopCardId = FeedInteractionsStore.rememberedTopFeedCard(accountId, v.id),
                        vaultById = vaultById,
                        now = nowMs,
                    )
                    val lastAt = pick.newestLiveAt
                    val top = pick.card
                    when {
                        top != null -> {
                            val text = Translations.translatedSnippetForCard(top, this)
                                ?: dev.notesapp.core.FeedDisplay.parseFeedTitle(top.feed, top.title).second.ifBlank { top.displayTitle }
                            val displayAt = if (lastAt > 0L) lastAt else top.createdAt
                            VaultPreview(displayAt, text, formatTime(top.createdAt))
                        }
                        pick.allSensitiveHidden -> VaultPreview(
                            lastAt,
                            "Sensitive posts hidden",
                            if (lastAt > 0L) formatTime(lastAt) else "",
                        )
                        else -> VaultPreview(0L, v.chat?.description?.ifBlank { null } ?: "No posts yet", "")
                    }
                }
                else -> {
                    val last = latestByVault[v.id]
                    if (last == null) VaultPreview(0L, v.chat?.description?.ifBlank { null } ?: "No messages yet", "")
                    else {
                        val own = dev.notesapp.core.SpacePresence.isOwnAuthor(last.author?.id, accountId, v)
                        val text = when {
                            last.viewOnce -> last.displayTitle
                            own && last.type == CardType.note && last.service == "pinned" -> dev.notesapp.core.SpaceEvents.pinLine("You", last.replyTo?.preview)
                            else -> Translations.translatedSnippetForCard(last, this) ?: last.displayTitle
                        }
                        val showAuthorPrefix = v.isChatSpace && !v.isSavedMessages && !isOneOnOne(v)
                        val author = last.author
                        val preview = if (showAuthorPrefix && !last.isService && author != null) {
                            "${if (own) "You" else author.name}: $text"
                        } else text
                        VaultPreview(last.createdAt, preview, formatTime(last.createdAt))
                    }
                }
            }
        }
        return out
    }
    /** Every card on the device, sealed ones too: `index` keeps locked ones out of every list. */
    // Set only when a card changed (see refresh), so a plain reference check is enough, not comparing every card.
    var cards by mutableStateOf<List<Card>>(emptyList(), referentialEqualityPolicy()); private set
    /** Search over `index`, built off the main thread when first asked for after `index` changes so searching thousands of cards never freezes the UI. */
    var readySearch by mutableStateOf<CardSearch?>(null); private set
    private var readySearchIndex: CardIndex? = null
    private var searchedIndex: CardIndex? = null
    private var searchJob: Job? = null
    /** Whether `searchJob` is still waiting for the cards to settle. */
    private var searchSettling = false

    /**
     * Makes search ready for `forIndex`. One is made at a time, as each holds every entry's words: while a sync brings
     * thousands of cards, page after page, making one for each ran phones out of memory. `settle` waits for a pause in
     * the changes; a search someone types doesn't.
     */
    fun warmSearch(forIndex: CardIndex = index, settle: Boolean = false) {
        if (searchedIndex === forIndex && (settle || !searchSettling)) return
        searchedIndex = forIndex
        val before = searchJob
        before?.cancel()
        searchSettling = settle
        searchJob = scope.launch {
            before?.join()
            if (settle) delay(SEARCH_SETTLE_MS)
            searchSettling = false
            val built = withContext(Dispatchers.Default) { CardSearch.build(forIndex) }
            if (index === forIndex) {
                readySearch = built
                readySearchIndex = forIndex
            }
        }
    }

    fun textSearchFor(query: String): List<CardSearch.Hit> {
        if (query.isBlank()) return emptyList()
        warmSearch(index)
        val now = System.currentTimeMillis()
        val vaultById = vaults.associateBy { it.id }
        return (readySearch?.search(query) ?: emptyList()).filter { hit ->
            val c = hit.card
            !c.viewOnce &&
                !c.isExpired(vaultById[c.vaultId]?.chat, now) &&
                !(c.feed != null && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, vaultById[c.vaultId]?.chat?.feed))
        }
    }

    /** What AI read in photos, to search: made off the main thread, as `readySearch`, when asked for after either changes. */
    var readyPhotoText by mutableStateOf<dev.notesapp.core.PhotoTextSearch?>(null, referentialEqualityPolicy()); private set
    private var photoTextFor: Pair<CardIndex, Map<String, PhotoVisionRow>>? = null
    private var photoTextJob: Job? = null
    private var photoWords: Pair<Map<String, PhotoVisionRow>, dev.notesapp.core.PhotoWords>? = null

    /** The photos with every word of `query` in what AI read in them. */
    fun photoTextMatches(query: String): Set<String> {
        val vision = photoVision
        val of = index
        if (query.isBlank() || vision.isEmpty()) return emptySet()
        if (photoTextFor?.let { it.first === of && it.second === vision } != true) {
            val target = of to vision
            photoTextFor = target
            val known = photoWords?.takeIf { it.first === vision }?.second
            photoTextJob?.cancel()
            photoTextJob = scope.launch {
                val built = withContext(Dispatchers.Default) {
                    dev.notesapp.core.PhotoTextSearch(of, vision, known ?: dev.notesapp.core.PhotoWords(vision))
                }
                if (photoTextFor !== target) return@launch
                photoWords = vision to built.words
                readyPhotoText = built
            }
        }
        return readyPhotoText?.words?.matching(query) ?: emptySet()
    }

    private fun forgetPhotoText() {
        photoTextJob?.cancel()
        photoTextFor = null
        photoWords = null
        readyPhotoText = null
    }

    /** All unlocked, non-sticker photos eligible for local on-device People scanning (works in unlocked encrypted spaces too). */
    fun scannablePeoplePhotos(): List<PhotoPeopleStore.ScannablePhoto> {
        val now = System.currentTimeMillis()
        val unlocked = vaults.filter { it.id !in lockedVaults && !it.isWithheld }.map { it.id }.toSet()
        val seen = HashSet<String>()
        val out = mutableListOf<PhotoPeopleStore.ScannablePhoto>()
        for (card in index.live) {
            val v = vault(card.vaultId)
            if (!card.isEntry || card.archived || card.viewOnce || card.isExpired(v?.chat, now) || card.vaultId !in unlocked) continue
            if (card.feed != null && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(card.feed, v?.chat?.feed)) continue
            for (page in listOf(card.content) + card.morePages) {
                for (m in Doc.media(page)) {
                    if (m !is Doc.Media.Photo || m.look == "sticker" || !seen.add(m.id)) continue
                    val displayId = PhotoMeta.displayPhotoId(m.id, PhotoMeta.mediaFactsIn(card, m.id))
                    out.add(PhotoPeopleStore.ScannablePhoto(m.id, displayId, card.vaultId))
                }
            }
        }
        return out
    }

    fun unlockedVaultIds(): Set<String> =
        vaults.filter { it.id !in lockedVaults && !it.isWithheld }.map { it.id }.toSet()

    private fun filterAndCombineSearchHits(
        query: String,
        searchEngine: CardSearch?,
        photoText: dev.notesapp.core.PhotoTextSearch?,
        vision: Map<String, PhotoVisionRow>,
        currentIndex: CardIndex,
        vaultById: Map<String, Vault>,
        unlocked: Set<String>,
        people: dev.notesapp.core.PeopleData,
        now: Long,
        includeSensitiveFeed: Boolean = false,
    ): List<CardSearch.Hit> {
        if (query.isBlank()) return emptyList()
        fun allowed(c: Card): Boolean {
            if (c.viewOnce || c.isExpired(vaultById[c.vaultId]?.chat, now)) return false
            if (!includeSensitiveFeed && c.feed != null &&
                dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(c.feed, vaultById[c.vaultId]?.chat?.feed)
            ) {
                return false
            }
            return true
        }
        val base = (searchEngine?.search(query) ?: emptyList()).filter { allowed(it.card) }
        val photos = photoText?.words?.matching(query) ?: emptySet()
        val personPhotos = dev.notesapp.core.PhotoPeople.photosMatchingPersonQuery(people, unlocked, query)
        if (photos.isEmpty() && personPhotos.isEmpty()) return base
        val seen = base.mapTo(HashSet()) { it.card.id }
        val extra = mutableListOf<CardSearch.Hit>()
        if (photos.isNotEmpty()) {
            for ((card, ids) in photoText?.holders.orEmpty()) {
                if (card.id in seen || !allowed(card)) continue
                val row = ids.firstOrNull { it in photos }?.let { vision[it] } ?: continue
                seen.add(card.id)
                extra.add(CardSearch.Hit(card, dev.notesapp.core.PhotoVision.snippet(row), CardSearch.contentKindMask(card)))
            }
        }
        if (personPhotos.isNotEmpty()) {
            for (card in currentIndex.live) {
                if (!card.isEntry || card.id in seen || !allowed(card)) continue
                val hasMatch = (listOf(card.content) + card.morePages).any { p -> Doc.media(p).any { it.id in personPhotos } }
                if (hasMatch) {
                    seen.add(card.id)
                    extra.add(CardSearch.Hit(card, "Person in photo", CardSearch.contentKindMask(card)))
                }
            }
        }
        return base + extra
    }

    private fun recordSearchTelemetryAndWarm(query: String, now: Long) {
        if (query.isBlank()) return
        if (now - lastSearchTrackedAt >= 5_000L) {
            lastSearchTrackedAt = now
            trackEvent("search_used")
        }
        warmSearch(index)
        if (photoVision.isNotEmpty()) photoTextMatches(query)
    }

    fun searchFor(query: String): List<CardSearch.Hit> {
        val now = System.currentTimeMillis()
        recordSearchTelemetryAndWarm(query, now)
        return filterAndCombineSearchHits(
            query = query,
            searchEngine = readySearch,
            photoText = readyPhotoText,
            vision = photoVision,
            currentIndex = index,
            vaultById = vaults.associateBy { it.id },
            unlocked = unlockedVaultIds(),
            people = PhotoPeopleStore.data,
            now = now,
        )
    }

    /** Executes full-corpus text + photo OCR + People search on `Dispatchers.Default` without blocking Compose. */
    suspend fun searchAsync(query: String, includeSensitiveFeed: Boolean = false): List<CardSearch.Hit> {
        if (query.isBlank()) return emptyList()
        val now = System.currentTimeMillis()
        recordSearchTelemetryAndWarm(query, now)
        if (readySearch == null || readySearchIndex !== index) {
            searchJob?.join()
        }
        val searchEngine = readySearch
        val photoText = readyPhotoText
        val vision = photoVision
        val currentIndex = index
        val vaultById = vaults.associateBy { it.id }
        val unlocked = unlockedVaultIds()
        val people = PhotoPeopleStore.data
        return withContext(Dispatchers.Default) {
            filterAndCombineSearchHits(
                query,
                searchEngine,
                photoText,
                vision,
                currentIndex,
                vaultById,
                unlocked,
                people,
                now,
                includeSensitiveFeed = includeSensitiveFeed,
            )
        }
    }

    /** Goes up each time `cards` changes: a cheap key for an effect to watch instead of every card. */
    var cardsVersion by mutableIntStateOf(0); private set
    var index by mutableStateOf(CardIndex()); private set
    /** The cards have been read once: until then the journal is empty because it hasn't been read, not because it is. */
    var loaded by mutableStateOf(false); private set
    /**
     * The newest entries and every tag, read first at launch (`refresh`), so the journal shows them in a moment while
     * every card is read, which takes seconds with thousands. Only for drawing the journal and its bubbles
     * (`shown`): everything else, and above all what changes cards or acts on all of them (the Trash's sweep,
     * reminders, tag edits), waits for `index`, as it did before.
     */
    var preview by mutableStateOf<CardIndex?>(null); private set
    /** What the journal and its bubbles draw from: every card once read, the preview until then. */
    val shown: CardIndex get() = if (loaded) index else preview ?: index
    private var reactionAuthorsIndex: CardIndex? = null
    private var reactionAuthorsCache: Map<String, String> = emptyMap()
    /** Cached author-id -> display name map for reaction attribution, computed once per `shown` index. */
    val reactionAuthors: Map<String, String>
        get() {
            val s = shown
            if (s !== reactionAuthorsIndex) {
                reactionAuthorsCache = dev.notesapp.core.ReactionAttribution.authorNames(s)
                reactionAuthorsIndex = s
            }
            return reactionAuthorsCache
        }
    /** The vaults each card is shared into besides its own. */
    var sharedInto by mutableStateOf<SharedInto>(emptyMap()); private set
    var commentCounts by mutableStateOf<Map<String, Int>>(emptyMap()); private set
    /** Entries changed here that the server doesn't have yet, as the web marks them. */
    var unsynced by mutableStateOf<Set<String>>(emptySet()); private set
    /** Private vaults opened with their PIN on this device, until the app locks them again. */
    var openVaults by mutableStateOf<Set<String>>(emptySet()); private set
    /** Locking open vaults by themselves and slowing PIN guesses, as the web's `VaultLocks` (`VaultGuard.kt`). */
    internal var idleLock: Job? = null
    internal var pinFailures = 0
    internal var pinBlockedUntil = 0L
    var sync by mutableStateOf<SyncEngine?>(null); private set
    private var live: dev.notesapp.core.LiveSync? = null
    private var liveActiveState by mutableStateOf(true)
    val isLiveActive: Boolean get() = liveActiveState

    fun setLiveActive(active: Boolean) {
        if (active && !liveActiveState) activeSince = System.currentTimeMillis()
        if (!active && feedReadOutbox.pending.isNotEmpty()) scope.launch { syncFeedReads() }
        liveActiveState = active
        if (active) live?.start() else live?.stop()
        entryReminders.setActive(active)
    }
    var syncStatus by mutableStateOf(SyncEngine.Status()); private set
    var toast by mutableStateOf<Toast?>(null)
    var copyOffer by mutableStateOf<CopyOffer?>(null)
    var commandPaletteOpen by mutableStateOf(false)
    var shortcutsOpen by mutableStateOf(false)
    var uploads by mutableStateOf(UploadState())

    /** Settings is to open at Your data. */
    var openYourData by mutableStateOf(false)
    var settingsRoute by mutableStateOf<SettingsRoute?>(null)
    private var shownPage by mutableStateOf<Page>(Page.Journal())
    var page: Page
        get() = shownPage
        set(next) {
            val old = shownPage
            shownPage = next
            evictFeedSessionSnapshotsOutside(next)
            // The space open, for the journal to open at next time (`homeSpace`). Never persist a hidden space.
            (next as? Page.Journal)?.filter?.vaultId?.let { id ->
                if (vault(id)?.hidden != true) account?.let { Settings.lastSpaceAs(it.id, id) }
            }
            if (!goingBack) trail = trailAfter(trail, old, next)
            if (openVaults.isNotEmpty()) {
                when (val decision = spaceFocusLockDecision(old, next, VaultGuard.lockOnSpaceLeave)) {
                    FocusLockDecision.None -> {}
                    FocusLockDecision.LockAll -> lockAll()
                    is FocusLockDecision.LockExcept -> lockExcept(decision.keepVaultId)
                }
            }
        }
    /** The pages a phone's page was opened from, under it, as back goes to each in turn before the list of spaces. */
    var trail by mutableStateOf<List<Page>>(emptyList()); private set
    private var goingBack = false

    /** Back on a phone: to the page this one was opened from, or the list of spaces. */
    fun back() {
        goingBack = true
        try {
            val under = trail.lastOrNull()
            if (under != null) { trail = trail.dropLast(1); page = under }
            else page = Page.Journal(StreamFilter(sort = (page as? Page.Journal)?.filter?.sort ?: StreamFilter.Sort.Written))
        } finally { goingBack = false }
    }
    private var shownOpenEntry by mutableStateOf<String?>(null)
    var openNewSpace by mutableStateOf(false)
    var openEntry: String?
        get() = shownOpenEntry
        set(next) {
            val old = shownOpenEntry
            shownOpenEntry = next
            if (old != null && old != next && VaultGuard.lockOnSpaceLeave && openVaults.isNotEmpty()) {
                val oldVault = card(old)?.vaultId ?: index.lockedCards[old]
                val nextVault = next?.let { card(it)?.vaultId ?: index.lockedCards[it] }
                if (oldVault != null && oldVault != shownPage.scopedVaultId && oldVault != nextVault) {
                    lock(oldVault)
                }
            }
        }
    /** Stacks opened in the journal stream, kept while the app stays open, as the web's `openStacks`. */
    var openStacks by mutableStateOf<Set<String>>(emptySet())

    /** Per-card read tracking for Feed Spaces (persisted per account in `Settings`, hydrated on account open). */
    private var readFeedIdsAccount by mutableStateOf("")
    private var readFeedIdsCache by mutableStateOf<Set<String>>(emptySet())
    /** When each post was read. Not observed: it changes with `readFeedIds`, which is. */
    var feedReadTimes: Map<String, Long> = emptyMap()
        private set
    /** What's read or marked unread here and still to be sent to the account's other devices. */
    private var feedReadOutbox = FeedReadOutbox()
    private var feedReadSend: Job? = null
    private var feedReadSync: kotlinx.coroutines.Deferred<Boolean>? = null
    private var feedReadSyncAgain = false
    /** When the app was opened or last come back to. */
    private var activeSince = System.currentTimeMillis()
    /** Whether the feed that's open is at its top, for what another device read to leave it as the app is come back to. */
    var feedAtTop = true
    val readFeedIds: Set<String>
        get() = readFeedIdsCache
    /** Per-scope session read snapshots surviving FeedPost navigation so opening a post never yanks it on Back. */
    private val feedSessionReadSnapshots = HashMap<String, Set<String>>()
    var feedSessionReadVersion by mutableIntStateOf(0); private set

    private fun hydrateReadFeedIds(acc: String) {
        readFeedIdsAccount = acc
        feedReadSend?.cancel()
        feedReadTimes = Settings.feedReadTimes(acc)
        feedReadOutbox = if (acc.isBlank()) FeedReadOutbox() else Settings.feedReadOutbox(acc)
        readFeedIdsCache = feedReadTimes.keys
        feedSessionReadSnapshots.clear()
        feedSessionReadVersion++
    }

    fun feedSessionReadSnapshot(scopeKey: String): Set<String> {
        val acc = accountId
        if (acc.isBlank()) return emptySet()
        // Never mutate Compose mutableStateOf properties during composition when called from `remember(...)`.
        val currentRead = if (acc == readFeedIdsAccount) readFeedIdsCache else Settings.feedReadTimes(acc).keys
        val fullKey = "$acc:$scopeKey"
        return feedSessionReadSnapshots.getOrPut(fullKey) { currentRead.toSet() }
    }

    fun refreshFeedSessionReadSnapshot(scopeKey: String): Set<String> {
        val acc = accountId
        if (acc.isBlank()) return emptySet()
        if (acc != readFeedIdsAccount) hydrateReadFeedIds(acc)
        val snap = readFeedIdsCache.toSet()
        feedSessionReadSnapshots["$acc:$scopeKey"] = snap
        feedSessionReadVersion++
        return snap
    }

    private fun feedScopeKeyForPage(p: Page): String? {
        val f = (p as? Page.Journal)?.filter ?: return null
        if (f.archived || f.template || f.reminder) return null
        if (f.feeds) return "all-feeds"
        val vid = f.vaultId ?: return null
        return if (vault(vid)?.isFeedSpace == true) vid else null
    }

    private fun evictFeedSessionSnapshotsOutside(next: Page) {
        val visiting = spaceVisit.vaultId
        // A post, or the space's settings, is still a part of the visit.
        if (visiting.isNotEmpty() && next.scopedVaultId != visiting && next !is Page.FeedPost) spaceVisit = dev.notesapp.core.SpaceVisit()
        val acc = accountId
        if (acc.isBlank() || feedSessionReadSnapshots.isEmpty()) return
        val prefix = "$acc:"
        val nextFeedScope = feedScopeKeyForPage(next)
        var removedAny = false
        val iter = feedSessionReadSnapshots.keys.iterator()
        while (iter.hasNext()) {
            val fullKey = iter.next()
            if (!fullKey.startsWith(prefix)) continue
            val scopeKey = fullKey.removePrefix(prefix)
            val keep = scopeKey == nextFeedScope ||
                (next is Page.FeedPost && (scopeKey == "all-feeds" || next.vaultId == scopeKey)) ||
                (next is Page.SpaceSettings && next.vaultId == scopeKey)
            if (!keep) {
                iter.remove()
                removedAny = true
            }
        }
        if (removedAny) feedSessionReadVersion++
    }

    private fun evictFeedSessionSnapshotsForVaults(vaultIds: Set<String>) {
        val acc = accountId
        if (acc.isBlank() || vaultIds.isEmpty() || feedSessionReadSnapshots.isEmpty()) return
        var removedAny = false
        for (vid in vaultIds) {
            if (feedSessionReadSnapshots.remove("$acc:$vid") != null) removedAny = true
        }
        if (feedSessionReadSnapshots.remove("$acc:all-feeds") != null) removedAny = true
        if (removedAny) feedSessionReadVersion++
    }

    fun markFeedCardRead(cardId: String) {
        val acc = accountId
        if (acc.isBlank() || cardId.isBlank()) return
        if (acc != readFeedIdsAccount) hydrateReadFeedIds(acc)
        takeFeedMark(acc, FeedReads.markRead(feedReadTimes, cardId, System.currentTimeMillis()))
    }

    fun markFeedCardUnread(cardId: String) {
        val acc = accountId
        if (acc.isBlank()) return
        if (acc != readFeedIdsAccount) hydrateReadFeedIds(acc)
        takeFeedMark(acc, FeedReads.markUnread(feedReadTimes, cardId, System.currentTimeMillis()))
    }

    /** Kept until the server has it, and sent a moment after the last change. */
    private fun takeFeedMark(acc: String, marked: FeedReads.Marked?) {
        if (marked == null) return
        takeFeedReadTimes(acc, marked.times)
        feedReadOutbox = feedReadOutbox.queue(marked.change)
        Settings.saveFeedReadOutbox(acc, feedReadOutbox)
        feedReadSend?.cancel()
        feedReadSend = scope.launch {
            delay(1_000L)
            // Its own job: the next change cancels this one, which shouldn't stop what's already being sent.
            scope.launch { syncFeedReads() }
        }
    }

    private fun takeFeedReadTimes(acc: String, times: Map<String, Long>) {
        feedReadTimes = times
        // The same posts keep the same set, so a post read again doesn't have the list and the counts worked out again.
        if (times.keys != readFeedIdsCache) readFeedIdsCache = times.keys
        Settings.saveFeedReadTimes(acc, times)
    }

    /** Sends what's waiting, then takes in what other devices read. Asked while it runs, it runs once more after. Says if it worked. */
    suspend fun syncFeedReads(): Boolean = withContext(Dispatchers.Main.immediate) {
        feedReadSync?.let {
            feedReadSyncAgain = true
            return@withContext it.await()
        }
        val running = scope.async(Dispatchers.Main, start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var worked: Boolean
            do {
                feedReadSyncAgain = false
                worked = syncFeedReadsOnce()
            } while (feedReadSyncAgain)
            feedReadSync = null
            worked
        }
        feedReadSync = running
        running.await()
    }

    private suspend fun syncFeedReadsOnce(): Boolean {
        val acc = account?.id ?: return true
        if (acc != readFeedIdsAccount) return true
        val sessionApi = api
        // The account can change while a request is on its way.
        fun current() = account?.id == acc && readFeedIdsAccount == acc
        return try {
            feedReadOutbox = feedReadOutbox.startIfNeeded(feedReadTimes, System.currentTimeMillis())
            for (batch in feedReadOutbox.waiting.chunked(FeedReadOutbox.BATCH_SIZE)) {
                withContext(Dispatchers.IO) { sessionApi.sendFeedReads(batch, System.currentTimeMillis()) }
                if (!current()) return false
                feedReadOutbox = feedReadOutbox.sent(batch)
                Settings.saveFeedReadOutbox(acc, feedReadOutbox)
            }
            val since = feedReadOutbox.since
            val (reads, at) = withContext(Dispatchers.IO) { sessionApi.feedReads(since) }
            if (!current()) return false
            FeedReads.applyRemote(feedReadTimes, reads, feedReadOutbox.pending.keys)?.let { change ->
                takeFeedReadTimes(acc, change.times)
                // Read elsewhere, they leave Unread as the app is opened or come back to, while nothing is being read yet.
                // After that they're only marked, and go at the next refresh, as those read here do.
                if (feedAtTop && page !is Page.FeedPost && System.currentTimeMillis() - activeSince < dev.notesapp.core.SpaceVisit.SETTLES_MS) {
                    feedSessionReadSnapshots.replaceAll { _, was -> was + change.read - change.unread }
                    feedSessionReadVersion++
                }
            }
            feedReadOutbox = feedReadOutbox.received(at)
            Settings.saveFeedReadOutbox(acc, feedReadOutbox)
            true
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            false
        }
    }

    fun clearReadFeedIds() {
        val acc = accountId
        readFeedIdsAccount = acc
        feedReadTimes = emptyMap()
        feedReadOutbox = FeedReadOutbox()
        readFeedIdsCache = emptySet()
        feedSessionReadSnapshots.clear()
        feedSessionReadVersion++
        if (acc.isNotBlank()) {
            Settings.saveFeedReadTimes(acc, emptyMap())
            Settings.saveFeedReadOutbox(acc, feedReadOutbox)
        }
    }

    /** Live-refreshed comment counts for feed posts (populated when opening a PTT post). */
    var liveFeedCommentCounts by mutableStateOf<Map<String, Int>>(emptyMap())

    fun recordLiveFeedCommentCount(cardId: String, count: Int) {
        if (count < 0) return
        val prev = liveFeedCommentCounts[cardId]
        if (prev == null || count > prev) {
            liveFeedCommentCounts = liveFeedCommentCounts + (cardId to count)
        }
    }

    /** Pending quick filter cue (`source`, `category`, or `topic`) set when tapping a breadcrumb/#topic from a Feed Post Detail page. */
    var feedQuickFilter by mutableStateOf<FeedQuickFilter?>(null)

    /** Comment summaries made while the app is open, dropped as their space locks. */
    val commentSummaries = FeedCommentSummaries()

    /** PTT comments fetched while the app is open, dropped with them. */
    val pttComments = FeedPttComments()

    /** Each feed's filters and sort, forgotten when any private space locks. */
    val feedFilters = KeptFeedFilters()

    /** The post being opened at its comments, until its page has gone to them. */
    var feedPostAtComments: String? = null

    fun openFeedPost(card: Card, atComments: Boolean = false) {
        feedPostAtComments = card.id.takeIf { atComments }
        markFeedCardRead(card.id)
        // The page first: with its space not being looked at, closing the entry would lock it.
        page = Page.FeedPost(card.id, card.vaultId)
        openEntry = null
    }

    fun toggleStack(id: String) {
        openStacks = if (id in openStacks) openStacks - id else openStacks + id
    }

    fun reorderStack(stack: Card, moving: String, to: Int) {
        if (!canEdit(stack)) return
        val list = stack.stack.orEmpty()
        val visibleEntryIds = index.stackEntries(stack).map { it.id }
        val next = dev.notesapp.core.moveInStack(list, visibleEntryIds, moving, to)
        if (next == list) return
        update(stack.id) { it.withStack(next) }
    }
    var panel by mutableStateOf<EntryPanel?>(null)
    /** The entry the journal box saved last, to scroll to. */
    var lastSaved by mutableStateOf<String?>(null)
    var focusBox by mutableIntStateOf(0)
    /** Entry currently being replied to in the journal box (optionally with a quoted excerpt). */
    var replyingTo by mutableStateOf<ReplyTarget?>(null)

    fun startReply(card: Card, quote: String? = null) {
        replyingTo = ReplyTarget(card, CardReply.normalizeQuote(quote))
        focusBox++
    }
    /** Entry to scroll to and briefly highlight in the journal stream (e.g., tapping a quoted reply). */
    var jumpToEntry by mutableStateOf<Pair<String, Int>?>(null)

    fun jump(id: String) {
        jumpToEntry = id to ((jumpToEntry?.second ?: 0) + 1)
    }
    /** View only, for reading without changing anything by mistake. */
    var viewOnly by mutableStateOf(false)
    var today by mutableStateOf(DateKey.today()); private set
    /** Shows the sign-in to add another account. */
    var addingAccount by mutableStateOf(false)
    /** Text shared into the app from another, for the journal box. */
    var sharedText by mutableStateOf<String?>(null)
    var pendingCaptureVault by mutableStateOf<String?>(null)
    /** Cold-start deep-link / notification navigation targets consumed once `loaded` (never wiped by `resetSessionState`). */
    var pendingOpenEntry by mutableStateOf<String?>(null)
    var pendingOpenVault by mutableStateOf<String?>(null)
    var pendingGuestCallToken by mutableStateOf<String?>(null)

    /** Matches a visible, unlocked, writable non-Feed space for external capture deep links (never probes hidden spaces). */
    fun findCaptureVault(query: String): Vault? =
        vaults.firstOrNull {
            !it.hidden && it.isWritableTarget(lockedVaults) &&
                (it.id == query || it.name.equals(query, ignoreCase = true))
        }
    /** Photos, videos, or files shared into the app via ACTION_SEND / ACTION_SEND_MULTIPLE. */
    var sharedUris by mutableStateOf<List<android.net.Uri>>(emptyList())
    /** Invite link token opened via deep link or "Join via invite link", showing the join preview dialog. */
    var pendingJoinToken by mutableStateOf<String?>(null)
    /** Folder invite link token opened via `/join-folder/:token` deep link. */
    var pendingJoinFolderToken by mutableStateOf<String?>(null)
    /** Goes up when the browser comes back from connecting Google Drive, so Settings asks again. */
    var driveReturned by mutableIntStateOf(0)

    /** The signed-in account's own database on this device; each account has one. */
    var repo: Repository = Repository(MemoryStore()); private set
    private var store: SqliteStore? = null
    private var accountTransitionJob: Job? = null
    private var device: Pair<String, String>? = null
    /** A refresh is running for local changes, and whether another change came after it started. */
    private val refreshing = kotlinx.coroutines.flow.MutableStateFlow(false)
    private var refreshAgain = false
    private var watching: Job? = null

    init {
        launchAccountTransition { start() }
        // Moves `today` on at midnight, as the web's `useToday`, so "Yesterday" and what's due stay right in an app
        // left open overnight.
        scope.launch {
            while (true) {
                val now = java.time.LocalDateTime.now()
                val next = now.toLocalDate().plusDays(1).atStartOfDay().plusSeconds(1)
                delay(java.time.Duration.between(now, next).toMillis().coerceAtLeast(1_000L))
                newDay()
            }
        }
    }

    /** The day as it is now; also called as the app comes back to the front. */
    fun newDay() { DateKey.today().let { if (it != today) today = it } }

    private fun saveAccounts(list: List<Account>) { accounts = list; tokens.accounts = list }

    fun updateProfilePicture(picture: String?) {
        val cur = account ?: return
        val updated = cur.copy(picture = picture)
        account = updated
        saveAccounts(accounts.map { if (it.id == cur.id) updated else it })
    }

    private suspend fun loadStickerMeta() {
        val localFavs = Stickers.parseFavorites(repo.metaString(Stickers.FAVORITES_KEY)?.let(::parseJson))
        val localCols = Stickers.parseCollections(repo.metaString(Stickers.COLLECTIONS_KEY)?.let(::parseJson))
        val localLabels = Stickers.parseLabels(repo.metaString(Stickers.LABELS_KEY)?.let(::parseJson))
        val localTgAll = repo.metaString(Stickers.TG_EVERYWHERE_KEY) == "true"

        val remote = Drafts.list("stickers")
        val favs = remote["favorites"]?.let(Stickers::parseFavorites) ?: localFavs
        val cols = remote["collections"]?.let(Stickers::parseCollections) ?: localCols
        val labels = remote["labels"]?.let(Stickers::parseLabels) ?: localLabels
        val tgAll = remote["tgEverywhere"]?.let { it.bool == true } ?: localTgAll

        favoriteStickers = favs
        stickerCollections = cols
        stickerLabels = labels
        tgStickersEverywhere = tgAll

        // Only seed remote sync after at least one server fetch so cold-start local state never clobbers newer remote stickers.
        if (Drafts.hasFetched()) {
            if ("favorites" !in remote && favs.isNotEmpty()) Drafts.set("stickers", "favorites", json.encodeToJsonElement(Stickers.favoritesSer, favs))
            if ("collections" !in remote && cols.isNotEmpty()) Drafts.set("stickers", "collections", json.encodeToJsonElement(Stickers.collectionsSer, cols))
            if ("labels" !in remote && labels.isNotEmpty()) Drafts.set("stickers", "labels", json.encodeToJsonElement(Stickers.labelsSer, labels))
            if ("tgEverywhere" !in remote && tgAll) Drafts.set("stickers", "tgEverywhere", j(true))
        }
    }

    private fun applyRemoteStickerMeta(key: String, raw: JsonElement?) {
        if (raw == null) return
        scope.launch {
            when (key) {
                "favorites" -> {
                    val next = Stickers.parseFavorites(raw)
                    favoriteStickers = next
                    repo.setMetaString(Stickers.FAVORITES_KEY, json.encodeToString(Stickers.favoritesSer, next))
                }
                "collections" -> {
                    val next = Stickers.parseCollections(raw)
                    stickerCollections = next
                    repo.setMetaString(Stickers.COLLECTIONS_KEY, json.encodeToString(Stickers.collectionsSer, next))
                }
                "labels" -> {
                    val next = Stickers.parseLabels(raw)
                    stickerLabels = next
                    repo.setMetaString(Stickers.LABELS_KEY, json.encodeToString(Stickers.labelsSer, next))
                }
                "tgEverywhere" -> {
                    val next = raw.bool == true
                    tgStickersEverywhere = next
                    repo.setMetaString(Stickers.TG_EVERYWHERE_KEY, if (next) "true" else "false")
                }
            }
        }
    }

    fun saveFavoriteStickers(list: List<FavoriteSticker>) {
        favoriteStickers = list
        val el = json.encodeToJsonElement(Stickers.favoritesSer, list)
        Drafts.set("stickers", "favorites", el)
        scope.launch { repo.setMetaString(Stickers.FAVORITES_KEY, el.toString()) }
    }

    fun saveStickerCollections(list: List<StickerCollection>) {
        stickerCollections = list
        val el = json.encodeToJsonElement(Stickers.collectionsSer, list)
        Drafts.set("stickers", "collections", el)
        scope.launch { repo.setMetaString(Stickers.COLLECTIONS_KEY, el.toString()) }
    }

    fun saveStickerLabels(labels: Map<String, String>) {
        stickerLabels = labels
        val el = json.encodeToJsonElement(Stickers.labelsSer, labels)
        Drafts.set("stickers", "labels", el)
        scope.launch { repo.setMetaString(Stickers.LABELS_KEY, el.toString()) }
    }

    fun saveTgStickersEverywhere(enabled: Boolean) {
        tgStickersEverywhere = enabled
        Drafts.set("stickers", "tgEverywhere", j(enabled))
        scope.launch { repo.setMetaString(Stickers.TG_EVERYWHERE_KEY, if (enabled) "true" else "false") }
    }

    /** Sends a saved/recent sticker as a pure sticker entry into `filter`'s target space. */
    fun sendSticker(
        sticker: FavoriteSticker,
        filter: StreamFilter,
        replyTo: CardReply? = null,
        onDone: () -> Unit = {},
    ) {
        val targetVaultId = filter.vaultId ?: quickNotesVault?.id ?: return
        val allowTelegram = vault(targetVaultId)?.chat?.telegram != null || tgStickersEverywhere
        scope.launch {
            try {
                val raw = Attachments.data(sticker.id, this@AppModel)
                if (raw == null) {
                    val tgDoc = if (allowTelegram) TelegramLiveService.findStickerDoc(sticker) else null
                    if (tgDoc != null) {
                        sendTelegramSticker(tgDoc, filter, replyTo, onDone)
                        return@launch
                    }
                    say(
                        if (!allowTelegram && (!sticker.tgPackId.isNullOrBlank() || sticker.sourceId?.startsWith("tg:") == true))
                            "Telegram stickers are only allowed in linked Telegram chats (enable in Settings → Stickers)."
                        else "That sticker isn’t available offline yet."
                    )
                    return@launch
                }
                val isVid = sticker.isVideo == true
                val node: JsonElement = if (isVid) {
                    val videoId = java.util.UUID.randomUUID().toString().lowercase()
                    var extra = jobj("look" to j("sticker"))
                    sticker.emoji?.let { extra = extra.with("emoji", j(it)) }
                    sticker.sourceId?.let { extra = extra.with("stickerKey", j(it)) }
                    sticker.poster?.let { pId ->
                        runCatching {
                            val pBytes = Attachments.data(pId, this@AppModel) ?: return@runCatching
                            val posterNode = Attachments.addPhoto(pBytes, targetVaultId, this@AppModel, given = Doc.posterId(videoId), keepOriginal = false)
                            ((posterNode as? JsonObject)?.get("attrs") as? JsonObject)?.get("id")?.str?.let {
                                extra = extra.with("poster", j(it))
                            }
                        }
                    }
                    Attachments.addFile(raw, "sticker.webm", "video/webm", targetVaultId, this@AppModel, extra = extra, given = videoId)
                } else {
                    val motionBytes = sticker.motionId?.let { Attachments.data(it, this@AppModel) }
                    val base = Attachments.addPhoto(
                        raw, targetVaultId, this@AppModel,
                        keepOriginal = false,
                        motionVideo = motionBytes?.let { it to StickerFile.MIME },
                    )
                    val obj = base as JsonObject
                    var attrs = obj["attrs"] as JsonObject
                    attrs = attrs.with("look", j("sticker"))
                    sticker.emoji?.let { attrs = attrs.with("emoji", j(it)) }
                    (sticker.sourceId ?: sticker.id).let { attrs = attrs.with("stickerKey", j(it)) }
                    obj.with("attrs", attrs)
                }
                val ids = savePureMedia(
                    items = listOf(Triple(if (isVid) "video" else "photo", node, "")),
                    vaultId = filter.vaultId,
                    tags = listOfNotNull(filter.tagId),
                    replyTo = replyTo,
                    toastPrefix = "Sent",
                )
                if (ids.isNotEmpty()) {
                    trackEvent("sticker_sent")
                    onDone()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Attachments.AddError) {
                say(e.message ?: "Couldn’t send that sticker.")
            } catch (_: Exception) {
                say("Couldn’t send that sticker.")
            }
        }
    }

    private val inFlightStickerBackups = java.util.Collections.synchronizedSet(HashSet<String>())

    private fun reusableStickerVaultId(): String? {
        quickNotesVault?.takeIf { !it.isEncrypted && !it.isPrivate && it.isWritableTarget(lockedVaults) }?.let { return it.id }
        vaults.firstOrNull { !it.isEncrypted && !it.isPrivate && it.isWritableTarget(lockedVaults) }?.let { return it.id }
        return vaults.firstOrNull { it.isWritableTarget(lockedVaults) }?.id
    }

    /**
     * Backs up a starred/collected Telegram sticker once as a Google Drive attachment in the user's reusable vault,
     * then upgrades matching Favorites & Collections entries in-place so devices without Telegram can display and send it.
     */
    fun backupTelegramStickerToDrive(doc: dev.notesapp.core.TelegramMtProtoClient.TelegramStickerDoc) {
        val acct = accountId
        if (acct.isBlank()) return
        val sourceId = "tg:${doc.id}"
        // Reuse an existing Drive-backed copy from Favorites or Collections before uploading again.
        val existingBacked = favoriteStickers.firstOrNull { it.driveBacked == true && Stickers.matchesId(it, sourceId, sourceId) }
            ?: stickerCollections.asSequence().flatMap { it.stickers.asSequence() }
                .firstOrNull { it.driveBacked == true && Stickers.matchesId(it, sourceId, sourceId) }
        if (existingBacked != null) {
            val (upFavs, favChanged) = Stickers.upgradeBackedInFavorites(favoriteStickers, sourceId, existingBacked)
            if (favChanged) saveFavoriteStickers(upFavs)
            val (upCols, colChanged) = Stickers.upgradeBackedInCollections(stickerCollections, sourceId, existingBacked)
            if (colChanged) saveStickerCollections(upCols)
            return
        }
        val dedupKey = "$acct:$sourceId"
        val targetVaultId = reusableStickerVaultId() ?: return
        if (!inFlightStickerBackups.add(dedupKey)) return
        scope.launch {
            try {
                val full = TelegramLiveService.downloadStickerFull(this@AppModel, doc, throttled = true) ?: return@launch
                val backed: FavoriteSticker = when {
                    doc.isVideo -> {
                        val videoId = java.util.UUID.randomUUID().toString().lowercase()
                        var posterId: String? = null
                        val thumb = TelegramLiveService.downloadStickerThumb(this@AppModel, doc)
                        if (thumb != null) {
                            runCatching {
                                val posterNode = Attachments.addPhoto(thumb, targetVaultId, this@AppModel, given = Doc.posterId(videoId), keepOriginal = false)
                                posterId = ((posterNode as? JsonObject)?.get("attrs") as? JsonObject)?.get("id")?.str
                            }
                        }
                        val ext = if (doc.mimeType.contains("mp4")) "mp4" else "webm"
                        val fileNode = Attachments.addFile(full, "sticker.$ext", doc.mimeType, targetVaultId, this@AppModel, given = videoId)
                        val savedId = ((fileNode as? JsonObject)?.get("attrs") as? JsonObject)?.get("id")?.str ?: return@launch
                        FavoriteSticker(id = savedId, sourceId = sourceId, isVideo = true, poster = posterId, driveBacked = true)
                    }
                    doc.isAnimated -> {
                        val thumb = TelegramLiveService.downloadStickerThumb(this@AppModel, doc)
                            ?: StickerFile.readSticker(full)?.let { TelegramStorage.renderLottieStill(it) }
                            ?: return@launch
                        val base = Attachments.addPhoto(thumb, targetVaultId, this@AppModel, keepOriginal = false, motionVideo = full to StickerFile.MIME)
                        val attrs = (base as? JsonObject)?.get("attrs") as? JsonObject ?: return@launch
                        val savedId = attrs["id"]?.str ?: return@launch
                        val motionId = dev.notesapp.core.PhotoMeta.photoFacts(attrs).motion?.id
                        FavoriteSticker(id = savedId, sourceId = sourceId, motionId = motionId, driveBacked = true)
                    }
                    else -> {
                        val base = Attachments.addPhoto(full, targetVaultId, this@AppModel, keepOriginal = false)
                        val savedId = ((base as? JsonObject)?.get("attrs") as? JsonObject)?.get("id")?.str ?: return@launch
                        FavoriteSticker(id = savedId, sourceId = sourceId, driveBacked = true)
                    }
                }
                if (accountId != acct) return@launch
                val (upFavs, favChanged) = Stickers.upgradeBackedInFavorites(favoriteStickers, sourceId, backed)
                if (favChanged) saveFavoriteStickers(upFavs)
                val (upCols, colChanged) = Stickers.upgradeBackedInCollections(stickerCollections, sourceId, backed)
                if (colChanged) saveStickerCollections(upCols)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort background backup; sticker still works via live Telegram until backed up.
            } finally {
                inFlightStickerBackups.remove(dedupKey)
            }
        }
    }

    /** Downloads and sends a Telegram sticker pack / favorite sticker as a pure sticker entry. */
    fun sendTelegramSticker(
        doc: dev.notesapp.core.TelegramMtProtoClient.TelegramStickerDoc,
        filter: StreamFilter,
        replyTo: CardReply? = null,
        onDone: () -> Unit = {},
    ) {
        val targetVaultId = filter.vaultId ?: quickNotesVault?.id ?: return
        val allowTelegram = vault(targetVaultId)?.chat?.telegram != null || tgStickersEverywhere
        if (!allowTelegram) {
            say("Telegram stickers are only allowed in linked Telegram chats (enable in Settings → Stickers).")
            return
        }
        scope.launch {
            try {
                val full = TelegramLiveService.downloadStickerFull(this@AppModel, doc)
                if (full == null) {
                    say("Couldn’t download that Telegram sticker.")
                    return@launch
                }
                val stickerKey = "tg:${doc.id}"
                val node: JsonElement = when {
                    doc.isVideo -> {
                        val videoId = java.util.UUID.randomUUID().toString().lowercase()
                        var extra = jobj(
                            "look" to j("sticker"),
                            "stickerKey" to j(stickerKey),
                            "width" to j(doc.width),
                            "height" to j(doc.height),
                        )
                        if (doc.emoji.isNotEmpty()) extra = extra.with("emoji", j(doc.emoji))
                        val thumb = TelegramLiveService.downloadStickerThumb(this@AppModel, doc)
                        if (thumb != null) {
                            try {
                                val posterNode = Attachments.addPhoto(
                                    thumb,
                                    targetVaultId,
                                    this@AppModel,
                                    given = Doc.posterId(videoId),
                                    keepOriginal = false,
                                )
                                ((posterNode as? JsonObject)?.get("attrs") as? JsonObject)?.get("id")?.str?.let {
                                    extra = extra.with("poster", j(it))
                                }
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                // Best-effort poster: still send the video sticker even if thumbnail encoding fails.
                            }
                        }
                        val ext = if (doc.mimeType.contains("mp4")) "mp4" else "webm"
                        Attachments.addFile(full, "sticker.$ext", doc.mimeType, targetVaultId, this@AppModel, extra = extra, given = videoId)
                    }
                    doc.isAnimated -> {
                        val thumb = TelegramLiveService.downloadStickerThumb(this@AppModel, doc)
                            ?: StickerFile.readSticker(full)?.let { TelegramStorage.renderLottieStill(it) }
                        if (thumb == null) {
                            say("Couldn’t load preview for that animated sticker.")
                            return@launch
                        }
                        val base = Attachments.addPhoto(
                            thumb,
                            targetVaultId,
                            this@AppModel,
                            keepOriginal = false,
                            motionVideo = full to StickerFile.MIME,
                        )
                        val obj = base as JsonObject
                        var attrs = obj["attrs"] as JsonObject
                        attrs = attrs.with("look", j("sticker")).with("stickerKey", j(stickerKey))
                        if (doc.emoji.isNotEmpty()) attrs = attrs.with("emoji", j(doc.emoji))
                        obj.with("attrs", attrs)
                    }
                    else -> {
                        val base = Attachments.addPhoto(full, targetVaultId, this@AppModel, keepOriginal = false)
                        val obj = base as JsonObject
                        var attrs = obj["attrs"] as JsonObject
                        attrs = attrs.with("look", j("sticker")).with("stickerKey", j(stickerKey))
                        if (doc.emoji.isNotEmpty()) attrs = attrs.with("emoji", j(doc.emoji))
                        obj.with("attrs", attrs)
                    }
                }
                val ids = savePureMedia(
                    items = listOf(Triple(if (doc.isVideo) "video" else "photo", node, "")),
                    vaultId = filter.vaultId,
                    tags = listOfNotNull(filter.tagId),
                    replyTo = replyTo,
                    toastPrefix = "Sent",
                )
                if (ids.isNotEmpty()) {
                    trackEvent("sticker_sent")
                    onDone()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Attachments.AddError) {
                say(e.message ?: "Couldn’t send that sticker.")
            } catch (_: Exception) {
                say("Couldn’t send that sticker.")
            }
        }
    }

    fun reportVaultRead(vaultId: String, at: Long) {
        if (at <= 0L || api.token == null) return
        scope.launch { runCatching { api.reportVaultRead(vaultId, at) } }
    }

    fun sendVaultTyping(vaultId: String, typing: Boolean) {
        if (api.token == null) return
        scope.launch { runCatching { api.sendVaultTyping(vaultId, typing) } }
    }

    private fun startOnlinePolling() {
        onlinePollJob?.cancel()
        onlinePollJob = scope.launch {
            while (isActive) {
                if (liveActiveState && phase == Phase.signedIn && api.token != null && vaults.any { (it.members ?: 1) > 1 }) {
                    // GET /api/presence/online updates last_seen_at on the server, so no separate /presence/ping is needed.
                    runCatching { api.onlineSpaces() }.onSuccess { res ->
                        onlineSpaces = res.onlineVaultIds.toSet()
                    }
                }
                delay(90_000L)
            }
        }
    }

    private suspend fun start() {
        val (savedAccounts, account, token) = withContext(Dispatchers.IO) {
            val list = tokens.accounts
            val current = tokens.current
            val acc = list.firstOrNull { it.id == current } ?: list.firstOrNull()
            val tok = acc?.let { tokens.token(it.id) }
            Triple(list, acc, tok)
        }
        accounts = savedAccounts
        if (account != null && token != null) open(account, token) else phase = Phase.signedOut
    }

    private suspend fun openRepo(id: String): Repository = withContext(Dispatchers.IO) {
        store?.close()
        val s = SqliteStore(context, "notes-$id.sqlite")
        store = s
        Repository(s)
    }

    /** Stops live services, clears per-account caches, and resets in-memory session state. */
    private fun resetSessionState(preservePendingShare: Boolean = false) {
        live?.stop()
        live = null
        TelegramLiveService.stop()
        VoicePlayback.reset()
        Transcriber.clear()
        photoPlacesJob?.cancel()
        photoPlacesJob = null
        feedWarmupJob?.cancel()
        feedWarmupJob = null
        lastPrunedFeedDiskScopes = null
        photoPlacesGen++
        photoPlaceOpGen.clear()
        pendingPutPhotoPlaces.clear()
        Attachments.cancelUploads()
        Attachments.clearOpenCacheAsync(scope)
        Attachments.evictBitmaps()
        WebImages.clear()
        LinkPreviews.clear()
        clearStickerCache()
        FeedRemoteImages.clearCache()
        FeedAutoSummarizeCache.clear()
        commentSummaries.clear()
        pttComments.clear()
        feedFilters.clear()
        FeedInteractionsStore.clear()
        PhotoPeopleStore.detach()
        liveFeedCommentCounts = emptyMap()
        feedQuickFilter = null
        readFeedIdsAccount = ""
        feedReadSend?.cancel()
        feedReadTimes = emptyMap()
        feedReadOutbox = FeedReadOutbox()
        readFeedIdsCache = emptySet()
        spaceVisit = dev.notesapp.core.SpaceVisit()
        feedSessionReadSnapshots.clear()
        feedSessionReadVersion++
        PhotoShapes.clear()
        AttachmentKeeper.trash.value = emptyList()
        spaceEventsCache.clear()
        featuresVersion++
        featuresAskedAt = 0L
        features = dev.notesapp.core.FeatureFlags.defaultState()
        loaded = false
        preview = null
        indexed = null
        vaults = emptyList()
        chatFolders = emptyList()
        shared = emptyList()
        sharedInto = emptyMap()
        commentCounts = emptyMap()
        unsynced = emptySet()
        uploads = UploadState()
        notifyDefault = "all"
        toast = null
        idleLock?.cancel()
        idleLock = null
        cards = emptyList()
        index = CardIndex()
        openEntry = null
        panel = null
        replyingTo = null
        lastSaved = null
        if (!preservePendingShare) {
            sharedText = null
            sharedUris = emptyList()
            pendingCaptureVault = null
            pendingOpenEntry = null
            pendingOpenVault = null
            pendingGuestCallToken = null
        }
        copyOffer = null
        commandPaletteOpen = false
        shortcutsOpen = false
        openNewSpace = false
        trail = emptyList()
        Drafts.onRemoteChange = null
        Drafts.detach()
        Translations.detachAccount()
        ViewOnceState.clear()
        LiveLocationManager.stopAll(this)
        entryReminders.reset()
        accountScope.coroutineContext.cancelChildren()
        vaultSeen = emptyMap()
        favoriteStickers = emptyList()
        stickerCollections = emptyList()
        stickerLabels = emptyMap()
        tgStickersEverywhere = false
        onlinePollJob?.cancel()
        onlinePollJob = null
        onlineSpaces = emptySet()
        calls.cleanup()
        knownCardIds.clear()
        knownCardsSeeded = false
        lastChatNotifiedAt.clear()
        openVaults = emptySet()
        openStacks = emptySet()
        rawPhotoPlaces = emptyList()
        photoPlaces = emptyMap()
        placePatches = emptyMap()
        photoVision = emptyMap()
        photoVisionVectors = emptyMap()
        looks.forget()
        placeRecords = emptyMap()
        forgetPhotoText()
        visionQueryCache.clear()
        visionStopRequested = true
        visionProgress = VisionScanProgress()
        searchJob?.cancel()
        searchedIndex = null
        readySearch = null
        page = Page.Journal()
    }

    /** Opens an account's database and starts syncing it. */
    private suspend fun open(
        account: Account,
        token: String,
        initialVaults: List<Vault>? = null,
        clearAddingAccount: Boolean = false,
    ) {
        val oldSync = sync
        sync = null
        // Wipe previous account's decrypted AES keys synchronously before suspending on network/sync teardown.
        repo.keyring.forgetAll()
        // Cold-launch ACTION_SEND / capture / notification intents arrive in onCreate before open() finishes.
        val isColdStart = this.account == null
        if (!isColdStart) Reminders.cancelAll(context)
        resetSessionState(preservePendingShare = isColdStart)
        oldSync?.stop()
        repo.onChange = null
        repo = openRepo(account.id)
        if (initialVaults != null) repo.applyAccess(initialVaults, emptyList())
        repo.onChange = { scope.launch { changed(); TelegramLiveService.notifyCardsChanged() } }
        tokens.current = account.id
        begin(account, token, clearAddingAccount = clearAddingAccount)
    }

    private fun launchAccountTransition(block: suspend () -> Unit) {
        val prev = accountTransitionJob
        accountTransitionJob = scope.launch {
            prev?.cancelAndJoin()
            block()
        }
    }

    fun switchTo(a: Account) {
        if (a.id == account?.id) return
        val token = tokens.token(a.id) ?: return
        launchAccountTransition { open(a, token) }
    }

    private suspend fun begin(account: Account, token: String, clearAddingAccount: Boolean = false) {
        this.account = account
        Settings.bindAccount(account.id)
        LinkPreviews.switchAccount(account.id)
        hydrateReadFeedIds(account.id)
        PhotoPeopleStore.switchAccount(account.id, this)
        ViewOnceState.switchAccount(account.id)
        TelegramLiveService.bindAccount(this)
        askedQuickNotes = false
        autoArchiving = false
        Drafts.start(this, account.id)
        loadVaultSeen(account.id)
        val persistedVaults = runCatching { repo.vaults() }.getOrDefault(emptyList())
        val persistedVaultById = persistedVaults.associateBy { it.id }
        val persistedCardVaults = runCatching { repo.allCards() }.getOrDefault(emptyList()).associate { it.id to it.vaultId }
        Translations.bindAccount(store, account.id) { cardId ->
            val v = persistedCardVaults[cardId]?.let { persistedVaultById[it] }
            v == null || !v.allowsCloudTranslate || v.isPrivate || v.isEncrypted
        }
        scope.launch { loadStickerMeta() }
        repo.setMainVault("vault-${account.id}")
        device = repo.deviceId() to deviceName
        // Seed `cachedApi` directly from the decrypted `token` we already have so the first `api` read skips Keystore IPC on Main.
        val initialApi = ServerApi(site, token, device)
        cachedApi = initialApi
        cachedApiKey = Triple(account.id, device, tokenVersion)
        val engine = SyncEngine(repo, initialApi)
        sync = engine
        live?.stop()
        val repoRef = repo
        val liveClient = dev.notesapp.core.LiveSync(
            site = site,
            token = token,
            scope = scope,
            getCursor = { repoRef.cursor() },
            onSync = { news ->
                calls.refreshActive()
                entryReminders.refresh()
                // This device's own save wakes it too: once the sync that pushed it has pulled up to the server's
                // newest, there's nothing more to fetch, so it doesn't sync all over again.
                engine.settled()
                if (!news.comments && !news.changed && engine.status.value.state == SyncEngine.State.idle && repoRef.cursor() >= news.seq) {
                    true
                } else {
                    engine.sync()
                    engine.status.value.state == SyncEngine.State.idle
                }
            },
            // Which posts are read, and how far each space was seen.
            onReads = {
                Drafts.sync()
                syncFeedReads()
            },
        )
        live = liveClient
        watching?.cancel()
        watching = scope.launch {
            var prevSyncState: SyncEngine.State? = null
            engine.status.collectLatest { status ->
                syncStatus = status
                if (status.state == SyncEngine.State.idle && prevSyncState != null && prevSyncState != SyncEngine.State.idle) {
                    Translations.upgradeDeviceFallbacksIfNeeded(this@AppModel)
                }
                prevSyncState = status.state
                status.problem?.let { problem ->
                    android.util.Log.w("Notes", "Sync: $problem")
                    dev.notesapp.core.Trail.note("error", "Sync: ${dev.notesapp.core.Trail.plainWords(problem)}")
                }
            }
        }
        phase = Phase.signedIn
        BackgroundSync.plan(context)
        refresh()
        loadPhotoPlacesCache()
        loadPhotoVisionCache()
        engine.sync()
        // Dismiss add-account UI once the new account's cards & initial sync are ready, before trailing refreshes
        // that could otherwise outlive a subsequent account switch or "Add another account" tap.
        if (clearAddingAccount) addingAccount = false
        entryReminders.refresh()
        syncStatus = engine.status.value
        ensureQuickNotes()
        autoArchiveIfDue()
        pruneExpiredDisappearingIfDue()
        val warmupApi = initialApi
        scope.launch {
            ViewOnceState.refresh(warmupApi)
            syncPhotoPlaces()
            syncPhotoVision()
            Translations.syncFromServer(this@AppModel)
            Translations.refreshUsage(this@AppModel)
            Translations.upgradeDeviceFallbacksIfNeeded(this@AppModel)
        }
        feedWarmupJob?.cancel()
        feedWarmupJob = null
        // A session that ended keeps everything here, as on the web: `SessionBanner` asks to sign in again.
        if (engine.status.value.state != SyncEngine.State.signedOut && liveActiveState) liveClient.start()
        startOnlinePolling()
        calls.startPolling()
        val targetAccountId = account.id
        val fetchVersion = ++featuresVersion
        features = Settings.loadFeaturesCache(targetAccountId)
        scope.launch(Dispatchers.IO) {
            runCatching { api.features() }.onSuccess { remote ->
                withContext(Dispatchers.Main) {
                    if (this@AppModel.account?.id == targetAccountId && featuresVersion == fetchVersion) {
                        features = remote
                        Settings.saveFeaturesCache(targetAccountId, remote)
                    }
                }
            }
            if (!telemetryConfigured) {
                runCatching { api.telemetryConfig() }.onSuccess { cfg ->
                    telemetry.configure(cfg)
                    telemetryConfigured = true
                }
            }
            Feedback.consumeCrashForTelemetry()?.let { crashed ->
                val lastRoute = dev.notesapp.core.TelemetryScrubber.routeFromTrailLabel(
                    crashed.trail.lastOrNull { it.kind == "page" }?.what,
                )
                telemetry.reportSavedCrash(crashed.error, crashed.version, lastRoute)
            }
        }
    }

    /**
     * Signed in, on its own or as another account: it goes first in the list, and is opened. The opening runs in the
     * app's own scope: the sign-in screen that calls this goes as soon as it's done, and with it any work in its scope,
     * which once left a newly added account open but never synced.
     */
    fun signedIn(info: SessionInfo, token: String) {
        tokens.save(token, info.user.id)
        tokenVersion++
        info.features?.let { Settings.saveFeaturesCache(info.user.id, it) }
        saveAccounts(listOf(info.user) + accounts.filter { it.id != info.user.id })
        launchAccountTransition {
            open(info.user, token, initialVaults = info.vaults, clearAddingAccount = true)
        }
    }

    /**
     * Signs this account out of this device: its database, token and drafts go, unless changes or photos aren't on the
     * server yet, as on the web: those stay, to sync at its next sign-in here. Another account signed in here is
     * opened instead, if there is one.
     */
    fun signOut() = leave(keepingUnsent = true)

    /** Signs out of an account just deleted: all of it goes. */
    fun forgetAccount() = leave(keepingUnsent = false)

    private fun leave(keepingUnsent: Boolean) {
        val leaving = account ?: return
        LiveLocationManager.stopAll(this)
        ViewOnceState.clear()
        val token = tokens.token(leaving.id)
        // Capture any active member call before clearing the token/account so we can leave the call cleanly
        // BEFORE revoking the server session token.
        val pendingMemberCallLeave = calls.cleanup(sendRemoteLeave = false, leavingToken = token)
        tokens.clear(leaving.id)
        tokenVersion++
        saveAccounts(accounts.filter { it.id != leaving.id })
        val old = repo
        // Wipe decrypted AES keys synchronously before any async teardown/network stop can suspend.
        old.keyring.forgetAll()
        // A refresh still reading the old one would show its cards again.
        repo = Repository(MemoryStore())
        refreshes++
        val engine = sync
        // Snapshot cards before clearing session state; compute held attachment IDs off the main thread during teardown.
        val leavingCards = cards
        sync = null
        account = null
        vaults = emptyList()
        resetSessionState()
        Settings.bindAccount("")
        entryReminders.reset()
        Reminders.cancelAll(context)
        if (accounts.isEmpty()) BackgroundSync.cancel(context)
        DeviceUnlock.clearAccount(context, leaving.id)
        scope.launch(Dispatchers.IO) { WebmStickerRenderer.clearCache(context) }
        // Best-effort remote call leave + session revoke outside serialized local teardown so network latency cannot delay wipe.
        if (token != null) {
            scope.launch(Dispatchers.IO) {
                val leavingApi = ServerApi(site, token)
                if (pendingMemberCallLeave != null) {
                    runCatching { leavingApi.leaveCall(pendingMemberCallLeave.first, pendingMemberCallLeave.second) }
                }
                runCatching { leavingApi.signOut() }
            }
        }
        launchAccountTransition {
            // Keep local teardown non-cancellable so signing out/deleting an account always wipes local state before
            // a subsequent sign-in or switch can run.
            withContext(NonCancellable) {
                // A sync still running, or one about to start, would open the database again after it's deleted.
                engine?.stop()
                old.onChange = null
                // Always wipe cached server Feed AI summaries/votes/bookmarks on sign-out (zero unsent user data).
                FeedInteractionsStore.clear(leaving.id, forgetDisk = true)
                val keep = keepingUnsent && (runCatching { old.hasUnsent() }.getOrDefault(true) || Attachments.pending.any { it.account == leaving.id })
                if (keep) {
                    old.keyring.forgetAll()
                } else {
                    val held = withContext(Dispatchers.Default) {
                        leavingCards.flatMap { c ->
                            (listOf(c.content) + c.morePages).flatMap { p ->
                                Doc.photoIds(p) + Doc.files(p).flatMap { f -> listOfNotNull(f.id, f.poster) }
                            }
                        }.toSet()
                    }
                    Drafts.forgetAccount(leaving.id)
                    ViewOnceState.forgetAccount(leaving.id)
                    LinkPreviews.clear(forgetAccountId = leaving.id)
                    runCatching { old.clear() }
                    Attachments.forgetMemory()
                    PhotoPeopleStore.forgetAccount(leaving.id)
                    Feedback.forget(context, leaving.id)
                    withContext(Dispatchers.IO) {
                        Attachments.forgetDisk(leaving.id, held)
                        TelegramLiveService.clearStickerDiskCache(leaving.id)
                        runCatching { context.deleteSharedPreferences("vault_seen_${leaving.id}") }
                    }
                    Settings.clearAccount(leaving.id)
                }
                store?.close()
                store = null
                if (!keep) context.deleteDatabase("notes-${leaving.id}.sqlite")
            }
            val next = accounts.firstOrNull()
            val t = next?.let { tokens.token(it.id) }
            if (next != null && t != null) open(next, t) else phase = Phase.signedOut
        }
    }

    /**
     * The server, as the open account. Kept once made, so the token is read from the Keystore only when the account,
     * its token or this device's ID changes, not on every use.
     */
    val api: ServerApi get() {
        val key = Triple(account?.id, device, tokenVersion)
        cachedApi?.let { if (cachedApiKey == key) return it }
        return ServerApi(site, account?.let { tokens.token(it.id) }, device).also { cachedApi = it; cachedApiKey = key }
    }
    private var cachedApi: ServerApi? = null
    private var cachedApiKey: Triple<String?, Pair<String, String>?, Int>? = null
    private var tokenVersion = 0
    val accountId get() = account?.id ?: ""

    companion object {
        /** What this device calls itself in the history its account sees. */
        val deviceName: String get() = "Notes app on ${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".replace("  ", " ")
    }

    // Cards

    /** Local changes refresh the screens at once and sync shortly after. */
    private suspend fun changed() {
        sync?.schedule(scope)
        // A change made while a refresh runs may come after it read the cards, so one more runs after it.
        if (refreshing.value) { refreshAgain = true; return }
        refreshing.value = true
        try {
            do {
                refreshAgain = false
                refresh()
            } while (refreshAgain)
        } finally {
            refreshing.value = false
        }
    }

    /** Waits until the screens show the changes made so far, without reading everything again itself. */
    suspend fun caughtUp() {
        // The repository's change note reaches the main thread as a coroutine of its own: let it start first.
        kotlinx.coroutines.yield()
        refreshing.first { !it }
    }

    /** One refresh at a time: one asked for while another runs waits for it (reading every card twice took seconds). */
    private val refreshLock = kotlinx.coroutines.sync.Mutex()

    /**
     * Reads the cards and vaults again. Each state is set to an equal value when nothing changed, which redraws
     * nothing, and the index is built off the main thread only when a card or what's locked changed. An older refresh
     * never overwrites a newer one.
     */
    suspend fun refresh() = refreshLock.withLock { refreshNow() }

    private suspend fun refreshNow() {
        val run = ++refreshes
        // What the cards are shown with, quick to read, first: the preview's bubbles name their vaults with them.
        val vs = repo.vaults()
        val sharedNow = repo.sharedCards()
        val into = mutableMapOf<String, MutableList<String>>()
        for (s in repo.vaultShares()) into.getOrPut(s.card_id) { mutableListOf() }.add(s.vault_id)
        val counts = repo.commentCounts()
        val folders = repo.chatFolders()
        val notifyDef = repo.notifyDefault()
        val waiting = repo.unsyncedIds()
        if (run != refreshes) return
        today = DateKey.today()
        val prevVaults = vaults
        vaults = vs.sortedWith(compareBy({ it.created_at }, { it.id }))
        pttComments.keepVaults { id -> vault(id)?.let { !it.isEncrypted && !it.isWithheld } == true }
        val closedCloudAiVaults = HashSet<String>()
        val prevOpen = prevVaults.filter(::mayUseFeedAi).mapTo(HashSet()) { it.id }
        val prevKnown = prevVaults.mapTo(HashSet()) { it.id }
        val currentVaultIds = vaults.mapTo(HashSet()) { it.id }
        var reopenedCloudAi = false
        for (v in vaults) {
            if (!mayUseFeedAi(v) && v.id in prevOpen) closedCloudAiVaults.add(v.id)
            if (mayUseFeedAi(v) && v.id in prevKnown && v.id !in prevOpen) reopenedCloudAi = true
        }
        // One given a PIN, or hidden, on any device: a briefing kept from before may be about it.
        if (prevVaults.any { it.isOpenToFeedAi && vault(it.id)?.isOpenToFeedAi != true }) {
            FeedInteractionsStore.forgetMorningBriefing(accountId)
        }
        PhotoPeopleStore.reconcileVaults(this)
        for (id in prevOpen) {
            if (id !in currentVaultIds) closedCloudAiVaults.add(id)
        }
        if (closedCloudAiVaults.isNotEmpty()) {
            FeedAutoSummarizeCache.evictVaults(accountId, closedCloudAiVaults)
            commentSummaries.dropVaults(closedCloudAiVaults)
            FeedInteractionsStore.evictVaults(accountId, closedCloudAiVaults) { cid ->
                index.byId[cid]?.vaultId ?: index.lockedCards[cid]
            }
        } else if (reopenedCloudAi) {
            FeedInteractionsStore.invalidateHydration(accountId)
        }
        if (vaults.isNotEmpty() && account != null) {
            val targetAccId = accountId
            val openAllowedIds = vaults.filter { it.isOpenToFeedAi }.mapTo(HashSet()) { it.id }
            val pruneKey = targetAccId to openAllowedIds
            if (lastPrunedFeedDiskScopes != pruneKey) {
                lastPrunedFeedDiskScopes = pruneKey
                scope.launch(Dispatchers.IO) {
                    FeedInteractionsStore.prunePersistedScopes(targetAccId, openAllowedIds)
                }
            }
        }
        chatFolders = folders
        notifyDefault = notifyDef
        ensureQuickNotes()
        shared = sharedNow
        sharedInto = into
        commentCounts = counts
        if (unsynced != waiting) unsynced = waiting
        if (!loaded && preview == null) {
            val first = runCatching { repo.recentCards(PREVIEW_SIZE) }.getOrNull()
            if (!first.isNullOrEmpty() && !loaded) {
                val locked = lockedVaults
                preview = withContext(Dispatchers.Default) { CardIndex(first, locked, partial = true) }
            }
        }
        val all = runCatching { repo.allCards() }.getOrNull() ?: return
        if (run != refreshes) return
        val marks = all.map { CardMark(it.id, it.vaultId, it.updatedAt, it.seq, it.deleted, it.sealed) }
        val locked = lockedVaults
        val reminderScope = vaults.map { Triple(it.id, it.isPrivate || it.isEncrypted, it.hidden) } to java.time.ZoneId.systemDefault().id
        val reminderScopeChanged = reminderScope != lastReminderScope
        if (marks == indexed?.first && locked == indexed?.second && !reminderScopeChanged) { loaded = true; preview = null; autoArchiveIfDue(); return }
        val prevIndex = index
        val sameLock = loaded && indexed?.second == locked
        val next = withContext(Dispatchers.Default) {
            if (sameLock) prevIndex.updating(all, locked) else CardIndex(all, locked)
        }
        if (run != refreshes) return
        indexed = marks to locked
        lastReminderScope = reminderScope
        cards = all
        cardsVersion++
        index = next
        Translations.purgeDisallowedVaults(vaults) { id -> next.byId[id]?.vaultId ?: next.lockedCards[id] }
        if (!sameLock || next.tags != prevIndex.tags) {
            runCatching { repo.keepTagIds(next.live.filter { it.type == dev.notesapp.core.CardType.tag }.map { it.id }) }
        }
        loaded = true
        preview = null
        if (!knownCardsSeeded) {
            knownCardIds = all.map { it.id }.toMutableSet()
            knownCardsSeeded = true
        } else {
            val arrived = all.filter { it.id !in knownCardIds }
            for (c in all) knownCardIds.add(c.id)
            if (arrived.isNotEmpty() && Reminders.on(context)) {
                notifyNewMessages(arrived, vaults, next, waiting)
            }
        }
        warmSearch(next, settle = true)
        if (!sameLock || reminderScopeChanged || next.todos != prevIndex.todos) {
            Reminders.reschedule(context, next, vaults, lockedVaults)
        }
        entryReminders.pruneDeletedCards(next.byId)
        Transcriber.apply(this)
        autoArchiveIfDue()
        pruneExpiredDisappearingIfDue()
    }

    private var knownCardIds = mutableSetOf<String>()
    /**
     * Whether `knownCardIds` holds the open account's cards yet: its first refresh fills it without notifying, so
     * opening an account, or switching to one, never notifies of what was already there.
     */
    private var knownCardsSeeded = false
    private val lastChatNotifiedAt = mutableMapOf<String, Long>()

    private fun notifyNewMessages(arrived: List<Card>, currentVaults: List<Vault>, nextIndex: CardIndex, unsyncedIds: Set<String>) {
        val nowMs = System.currentTimeMillis()
        val vaultById = currentVaults.associateBy { it.id }
        val activeVaultId = if (liveActiveState) (page as? Page.Journal)?.filter?.vaultId?.takeUnless { it in lockedVaults } else null
        fun privateMessageBody(vault: Vault, count: Int = 1): String {
            val d = vault.resolveLockedDisplay(true)
            return when {
                vault.hidden || d.style == "discreet" -> if (count > 1) "$count new messages" else "New message"
                d.style == "disguise" -> d.preview.ifBlank { if (count > 1) "$count new messages" else "New message" }
                else -> if (count > 1) {
                    if (vault.isEncrypted) "$count new encrypted messages" else "$count new private messages"
                } else {
                    if (vault.isEncrypted) "New encrypted message" else "New private message"
                }
            }
        }
        data class Item(val sender: String?, val body: String, val isReplyToMe: Boolean)
        val byVault = mutableMapOf<String, MutableList<Item>>()
        for (card in arrived) {
            if (card.deleted || card.id in unsyncedIds) continue
            val vault = vaultById[card.vaultId] ?: continue
            if (vault.hidden && vault.id in lockedVaults) continue
            if (vault.isArchived) continue
            if ((vault.members ?: 1) <= 1) continue
            if (vault.id == activeVaultId) continue
            if (card.sealed) {
                if (!card.silent && nowMs - card.updatedAt <= 10 * 60_000L) {
                    // Replies/mentions live inside ciphertext, so mark isReplyToMe=true to avoid dropping under "replies" mode.
                    byVault.getOrPut(vault.id) { mutableListOf() }.add(Item(null, privateMessageBody(vault), true))
                }
                continue
            }
            if (card.silent) continue
            if (!card.isEntry || card.archived || card.template) continue
            if (card.isExpired(vault.chat, nowMs)) continue
            if (card.feed != null && dev.notesapp.core.SpaceFeedSettings.isFeedCardSensitive(card.feed, vault.chat?.feed)) continue
            if (nowMs - card.createdAt > 10 * 60_000L) continue
            val author = card.author ?: continue
            if (dev.notesapp.core.SpacePresence.isOwnAuthor(author.id, accountId, vault)) continue
            val isReplyToMe = card.replyTo?.let { r ->
                val targetAuthor = nextIndex.byId[r.id]?.author?.id
                targetAuthor != null && dev.notesapp.core.SpacePresence.isOwnAuthor(targetAuthor, accountId, vault)
            } ?: false
            if (vault.isPrivate || vault.isEncrypted) {
                byVault.getOrPut(vault.id) { mutableListOf() }.add(Item(null, privateMessageBody(vault), isReplyToMe))
                continue
            }
            val snippet = if (card.viewOnce) {
                card.displayTitle
            } else {
                val trimmedTitle = card.title.trim()
                val plain = Doc.plainText(card.content).trim()
                when {
                    trimmedTitle.isNotEmpty() -> trimmedTitle
                    plain.isNotEmpty() -> plain
                    card.type == dev.notesapp.core.CardType.todo -> "New todo"
                    else -> "New message"
                }
            }
            val body = if (snippet.length > 120) snippet.take(120) + "…" else snippet
            byVault.getOrPut(vault.id) { mutableListOf() }.add(Item(author.name, body, isReplyToMe))
        }
        for ((vaultId, items) in byVault) {
            val vault = vaultById[vaultId] ?: continue
            if (items.isEmpty()) continue
            val anyReply = items.any { it.isReplyToMe }
            val allowed = (vault.notify ?: dev.notesapp.core.VaultNotify()).shouldNotify(isReplyToMe = anyReply, lastNotifiedAt = lastChatNotifiedAt[vaultId], nowMs = nowMs, defaultMode = notifyDefault)
            if (!allowed) continue
            val chosen = items.lastOrNull { it.isReplyToMe } ?: items.last()
            val isPrivate = vault.isPrivate || vault.isEncrypted
            val text = if (isPrivate) privateMessageBody(vault, items.size)
            else if (items.size > 1) "${items.size} new messages" else chosen.body
            Reminders.notifyMessage(context, vault, if (items.size > 1 || isPrivate) null else chosen.sender, text, !isPrivate && anyReply)
            lastChatNotifiedAt[vaultId] = nowMs
        }
    }

    /** What tells one version of a card from another without comparing its whole body. */
    private data class CardMark(val id: String, val vaultId: String, val updatedAt: Long, val seq: Long, val deleted: Boolean, val sealed: Boolean)
    private var indexed: Pair<List<CardMark>, Set<String>>? = null
    private var lastReminderScope: Pair<List<Triple<String, Boolean, Boolean>>, String>? = null
    private var refreshes = 0

    /** Opens a private vault on this device: its cards show until the app locks again. */
    suspend fun openVault(vaultId: String) {
        openVaults = openVaults + vaultId
        touchVaults()
        // Its summaries left memory as it locked, and one over all feeds was asked for without it.
        if (vault(vaultId)?.allowsFeedAi == true) FeedInteractionsStore.askAgain(accountId)
        PhotoPeopleStore.onVaultUnlocked(vaultId, this)
        runCatching { repo.drainPendingConflicts(vaultId) }
        sync?.schedule(scope, 200)
        refresh()
        decodePhotoPlaces()
    }

    private fun leaveHiddenPageIfLocked(lockedIds: Set<String>) {
        fun isHiddenLocked(p: Page): Boolean {
            val vid = p.referencedVaultId ?: return false
            return vid in lockedIds && vault(vid)?.hidden == true
        }
        trail = trail.filterNot(::isHiddenLocked)
        if (isHiddenLocked(page)) {
            val home = homeSpace
            val hv = home?.let { vault(it) }
            shownPage = if (hv != null) Page.forSpace(hv, hv.id in lockedVaults) else Page.Journal(StreamFilter(vaultId = home))
        }
    }

    private fun clearPrivateUiState(lockedIds: Set<String>) {
        if (lockedIds.isEmpty()) return
        evictFeedSessionSnapshotsForVaults(lockedIds)
        LiveLocationManager.stopForVaults(lockedIds, this)
        searchJob?.cancel()
        searchedIndex = null
        readySearch = null
        forgetPhotoText()
        Attachments.clearOpenCacheAsync(scope)
        Attachments.evictBitmaps()
        WebImages.clear()
        LinkPreviews.clear()
        FeedRemoteImages.clearCache()
        FeedAutoSummarizeCache.evictVaults(accountId, lockedIds)
        commentSummaries.dropVaults(lockedIds)
        pttComments.dropVaults(lockedIds)
        feedFilters.clear()
        FeedInteractionsStore.evictVaults(accountId, lockedIds) { cid ->
            index.byId[cid]?.vaultId ?: index.lockedCards[cid]
        }
        PhotoPeopleStore.onVaultsLocked(lockedIds)
        if (feedQuickFilter?.vaultId in lockedIds) feedQuickFilter = null
        if (liveFeedCommentCounts.isNotEmpty()) {
            liveFeedCommentCounts = liveFeedCommentCounts.filterKeys { cid ->
                val vid = index.byId[cid]?.vaultId ?: index.lockedCards[cid]
                vid == null || vid !in lockedIds
            }
        }
        scope.launch(Dispatchers.IO) { WebmStickerRenderer.clearCache(context) }
        if (VoicePlayback.item?.vaultId in lockedIds) VoicePlayback.stop()
        if (replyingTo?.card?.vaultId in lockedIds) replyingTo = null
        copyOffer = null
        Drafts.clearMemory()
        Translations.forget { id ->
            val vid = index.byId[id]?.vaultId ?: index.lockedCards[id]
            vid != null && vid in lockedIds
        }
        if (openEntry?.let { (card(it)?.vaultId ?: index.lockedCards[it]) in lockedIds } == true) openEntry = null
        if (panel?.let { (card(it.id)?.vaultId ?: index.lockedCards[it.id]) in lockedIds } == true) panel = null
        leaveHiddenPageIfLocked(lockedIds)
    }

    fun clearDeviceUnlock(vaultId: String) {
        if (accountId.isNotEmpty()) DeviceUnlock.turnOff(context, accountId, vaultId)
    }

    private val beforeLockFlushers = java.util.Collections.synchronizedSet(LinkedHashSet<() -> Unit>())
    private val pendingMutations = java.util.Collections.synchronizedSet(LinkedHashSet<Job>())

    /** Registers a synchronous flush callback run before locking any vault (e.g., open EntrySheet title/body edits). */
    fun registerBeforeLockFlusher(flush: () -> Unit): () -> Unit {
        beforeLockFlushers.add(flush)
        return { beforeLockFlushers.remove(flush) }
    }

    /** Flushes any unsaved open editor state synchronously (e.g., before Undo/Redo or locking). */
    fun flushOpenEditors() {
        val snapshot = synchronized(beforeLockFlushers) { beforeLockFlushers.toList() }
        snapshot.forEach { runCatching { it() } }
    }

    /** Flushes open editors and awaits all resulting repository mutations so follow-up reads/undo see the saved state. */
    suspend fun flushOpenEditorsAndAwait() {
        flushOpenEditors()
        val inFlight = synchronized(pendingMutations) { pendingMutations.filter { it.isActive } }
        if (inFlight.isNotEmpty()) {
            kotlinx.coroutines.withTimeoutOrNull(2_000L) { inFlight.forEach { it.join() } }
            refresh()
        }
    }

    private fun lockSet(toLock: Set<String>) {
        if (toLock.isEmpty()) return
        val r = repo
        flushOpenEditors()
        val inFlight = synchronized(pendingMutations) { pendingMutations.filter { it.isActive } }
        openVaults = openVaults - toLock
        if (inFlight.isEmpty()) {
            for (id in toLock) r.keyring.forget(id)
            clearPrivateUiState(toLock)
            decodePhotoPlaces()
            scope.launch { refresh() }
        } else {
            clearPrivateUiState(toLock)
            decodePhotoPlaces()
            scope.launch {
                kotlinx.coroutines.withTimeoutOrNull(2_000L) { inFlight.forEach { it.join() } }
                for (id in toLock) {
                    if (repo !== r || id !in openVaults) r.keyring.forget(id)
                }
                if (repo === r) refresh()
            }
        }
    }

    fun lock(vaultId: String) {
        if (vaultId !in openVaults && repo.keyring.key(vaultId) == null) return
        lockSet(setOf(vaultId))
    }

    /** Locks every open private vault other than `keepVaultId` (or all when `keepVaultId` is null). */
    fun lockExcept(keepVaultId: String?) {
        if (keepVaultId == null) {
            lockAll()
            return
        }
        lockSet(openVaults.filterTo(mutableSetOf()) { it != keepVaultId })
    }

    /** Applies a change to `Settings.lockAfter`, immediately locking unfocused spaces when set to "Leaving the space". */
    fun onLockAfterChanged() {
        touchVaults()
        if (VaultGuard.lockOnSpaceLeave) {
            lockExcept(shownPage.scopedVaultId)
        }
    }

    fun lockAll() {
        idleLock?.cancel()
        idleLock = null
        val r = repo
        val hadOpen = openVaults
        if (hadOpen.isNotEmpty()) flushOpenEditors()
        val inFlight = synchronized(pendingMutations) { pendingMutations.filter { it.isActive } }
        openVaults = emptySet()
        if (inFlight.isEmpty()) {
            r.keyring.forgetAll()
            if (hadOpen.isEmpty()) return
            clearPrivateUiState(hadOpen)
            decodePhotoPlaces()
            scope.launch { refresh() }
        } else {
            if (hadOpen.isNotEmpty()) {
                clearPrivateUiState(hadOpen)
                decodePhotoPlaces()
            }
            scope.launch {
                kotlinx.coroutines.withTimeoutOrNull(2_000L) { inFlight.forEach { it.join() } }
                if (repo !== r || openVaults.isEmpty()) {
                    r.keyring.forgetAll()
                } else {
                    for (id in hadOpen) {
                        if (id !in openVaults) r.keyring.forget(id)
                    }
                }
                if (repo === r) refresh()
            }
        }
    }

    /** The vaults the app shows: a hidden one stays out until its PIN is entered. */
    val shownVaults: List<Vault> get() = vaults.filter { !it.hidden || it.id in openVaults }

    /** Vaults with a PIN that this device hasn't opened. Their cards never reach a screen. */
    val lockedVaults: Set<String> get() = vaults.filter { it.isPrivate && it.id !in openVaults }.map { it.id }.toSet()

    /** Whether what AI makes from a space's feed may be asked for and shown now: only while the space is unlocked. */
    fun mayUseFeedAi(vaultId: String): Boolean = vault(vaultId)?.let(::mayUseFeedAi) == true
    private fun mayUseFeedAi(v: Vault): Boolean = v.allowsFeedAi && (!v.isPrivate || v.id in openVaults)

    /** Whether a feed's summaries, votes and saves may be written to the device, where they'd stay while it's locked. */
    fun mayKeepFeedAi(vaultId: String): Boolean = vault(vaultId)?.isOpenToFeedAi == true

    val unlockedPrivateFeeds: List<String> get() = dev.notesapp.core.unlockedPrivateFeeds(vaults, lockedVaults)

    /**
     * Opens a timed AI session on an owned space (`access`), adds `minutes` to the running one (`extend`), or ends it
     * (null `access`), and says how it went. Whether it went through.
     */
    suspend fun setAiSession(vaultId: String, access: String?, minutes: Int = 5, extend: Boolean = false): Boolean {
        val server = try {
            if (access == null) api.revokeAiSession(vaultId) else api.startAiSession(vaultId, access, minutes, extend)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            say(if (e is ApiError.Offline) "Connect to the internet to change this." else "Couldn’t change temporary AI access.")
            return false
        }
        keepAiSession(server)
        say(
            when {
                access == null -> "Temporary AI access revoked"
                extend -> "Added $minutes min to temporary AI access"
                else -> "Temporary AI access (${AI_ACCESS_LABELS[access]}) opened for $minutes min"
            },
        )
        return true
    }

    /**
     * Keeps only the timed AI session from the server's answer, on disk and on screen, then syncs. Under the refresh
     * lock, so a refresh that read the vaults before can't put the old session back.
     */
    private suspend fun keepAiSession(server: Vault) {
        repo.setAiSessionLocal(server)
        refreshLock.withLock {
            vaults = vaults.map { if (it.id == server.id) it.copy(ai_temp_access = server.ai_temp_access, ai_access_until = server.ai_access_until) else it }
        }
        sync?.schedule(scope, 0)
    }

    /** Locks a space by hand ("Lock now"), also ending its owner's timed AI session, best effort. */
    fun lockNow(vaultId: String) {
        if (vault(vaultId)?.aiSession() != null) {
            scope.launch { runCatching { api.revokeAiSession(vaultId) }.onSuccess { keepAiSession(it) } }
        }
        lock(vaultId)
    }

    // While every card is read, an entry the journal shows from the preview still opens.
    fun card(id: String) = index.byId[id] ?: if (!loaded) preview?.byId?.get(id) else null
    fun vault(id: String) = vaults.firstOrNull { it.id == id }
    val mainVault get() = vaults.firstOrNull { it.isDefault(accountId) } ?: vaults.firstOrNull()
    val diaryVault get() = vaults.firstOrNull { it.isDiary(accountId) }
    /** The account's Quick notes, whatever it's called now, or its main space until it has one: where New note and what's written outside any space go. */
    val quickNotesVault get() = vaults.firstOrNull { it.isQuickNotes(accountId) } ?: mainVault

    /** Where the journal opens on a wide screen, as no stream mixes every space: the space last open here, or Quick notes. */
    val homeSpace: String?
        get() {
            val last = Settings.lastSpace(accountId)
            val locked = lockedVaults
            return vaults.firstOrNull { it.id == last && !(it.hidden && it.id in locked) }?.id ?: quickNotesVault?.id
        }

    /** New note: the writing box of the writable space being looked at, else of Quick notes, with the cursor in it. */
    fun newNote() {
        val currentVault = (page as? Page.Journal)?.filter?.vaultId?.let { vault(it) }
        val targetId = currentVault?.takeIf { it.isWritableTarget(lockedVaults) }?.id
            ?: quickNotesVault?.takeIf { it.isWritableTarget(lockedVaults) }?.id
            ?: vaults.firstOrNull { it.isWritableTarget(lockedVaults) }?.id
        page = Page.Journal(StreamFilter(vaultId = targetId))
        focusBox++
    }

    val folderTabs get() = dev.notesapp.core.FolderTab.tabs(shownVaults.filterNot { it.isArchived }, chatFolders)
    /** The folder picked, while it's still one there is (another device may have deleted it), else All. */
    val pickedFolder: dev.notesapp.core.FolderTab get() = folderTabs.let { tabs -> tabs.firstOrNull { it.id == Settings.chatFolder } ?: tabs[0] }
    /** The folder picked and its spaces, or null for All: what a view across spaces keeps to. */
    val folderScope: Pair<dev.notesapp.core.FolderTab, Set<String>>?
        get() {
            val folder = pickedFolder
            if (folder.id == dev.notesapp.core.FolderTab.ALL) return null
            return folder to dev.notesapp.core.FolderTab.spaces(folder.id, shownVaults, chatFolders).map { it.id }.toSet()
        }
    /** A view across spaces kept to the folder picked; one space picked stays as it is, and Feeds is every Feed Space's. */
    fun scoped(f: StreamFilter): StreamFilter = folderScope?.takeIf { f.vaultId == null && !f.feeds }?.let { f.copy(vaultIds = it.second) } ?: f
    /** Whether a card is in the folder picked: in one of its spaces, or shared into one. Every card is, with All. */
    fun inFolder(card: Card): Boolean {
        val ids = folderScope?.second ?: return true
        return card.vaultId in ids || sharedInto[card.id].orEmpty().any { it in ids }
    }

    private var askedQuickNotes = false
    private var autoArchiving = false
    /**
     * Makes the account's Quick notes when it hasn't one, as the web's `useQuickNotes`: the server makes it at sign-in,
     * and for an account from before it, here once a sync has said which spaces it has. Its ID comes from the account,
     * so the server or another device making it too makes the same one; Quick notes can't be deleted, so it's made once.
     */
    private fun ensureQuickNotes() {
        val engine = sync ?: return
        if (askedQuickNotes || syncStatus.lastSyncedAt == null || vaults.isEmpty() || vaults.any { it.isQuickNotes(accountId) }) return
        askedQuickNotes = true
        val owner = accountId
        scope.launch {
            runCatching { repo.createVaultLocal(owner, dev.notesapp.core.VaultChanges(id = Vault.quickNotesId(owner), name = "Quick notes")) }
            engine.schedule(scope, 0)
        }
    }

    /**
     * Archives done todos left unchanged as long as their space's `archiveDoneDays` setting says, as one undoable
     * action marked "Archived automatically" in History. Runs only after the first sync so remote edits arrive first.
     */
    private var pruningExpired = false
    private val inFlightExpired = mutableSetOf<String>()

    /** Scrubs plaintext/attachments/location on a disappearing or view-once card before deleting so it cannot be restored from Trash or History. */
    fun scrubAndDeleteCard(cardId: String) {
        LiveLocationManager.stop(cardId, this)
        scope.launch {
            runCatching {
                repo.update(cardId, auto = true, undoable = false) { c ->
                    c.withTitle("")
                        .withContent(Doc.empty)
                        .with("pages", null)
                        .with("location", null)
                        .with("liveLocation", null)
                        .with("preview", null)
                        .with("media", null)
                        .with("replyTo", null)
                        .with("sentTranslation", null)
                        .with("back", null)
                        .with("stack", null)
                        .copy(deleted = true)
                }
                repo.purgeChanges(setOf(cardId))
                refresh()
                sync?.schedule(scope, 200)
            }
        }
    }

    /** Scrubs and soft-deletes expired disappearing entries (both per-entry `expiresAt` and vault `autoDeleteSeconds`). */
    fun pruneExpiredDisappearingIfDue() {
        if (pruningExpired || !loaded) return
        val now = System.currentTimeMillis()
        val locked = lockedVaults
        val vaultById = vaults.associateBy { it.id }
        val due = index.live.filter { c ->
            c.id !in inFlightExpired &&
                c.vaultId !in locked &&
                c.isEntry &&
                !c.deleted &&
                c.isExpired(vaultById[c.vaultId]?.chat, now) &&
                canManage(c)
        }
        if (due.isEmpty()) return
        pruningExpired = true
        val ids = due.map { it.id }
        inFlightExpired.addAll(ids)
        val r = repo
        scope.launch {
            try {
                for (id in ids) {
                    runCatching {
                        r.update(id, auto = true, undoable = false) { c ->
                            c.withTitle("")
                                .withContent(Doc.empty)
                                .with("pages", null)
                                .with("location", null)
                                .with("liveLocation", null)
                                .with("preview", null)
                                .with("media", null)
                                .with("replyTo", null)
                                .with("sentTranslation", null)
                                .with("back", null)
                                .with("stack", null)
                                .copy(deleted = true)
                        }
                    }
                }
                runCatching { r.purgeChanges(ids.toSet()) }
                refresh()
                sync?.schedule(scope, 400)
            } finally {
                inFlightExpired.removeAll(ids.toSet())
                pruningExpired = false
            }
        }
    }

    private fun autoArchiveIfDue() {
        if (autoArchiving || !loaded || syncStatus.lastSyncedAt == null) return
        val due = dev.notesapp.core.AutoArchive.doneTodosToArchive(index.todos, vaults, lockedVaults, System.currentTimeMillis())
        if (due.isEmpty()) return
        autoArchiving = true
        val ids = due.map { it.id }
        val r = repo
        val group = r.action()
        scope.launch {
            try {
                var archived = 0
                for (id in ids) {
                    if (runCatching { r.update(id, group = group, auto = true) { it.withArchived(true) } }.getOrNull() != null) archived++
                }
                if (archived > 0) {
                    say(if (archived == 1) "Archived 1 done todo" else "Archived $archived done todos", undoable = true)
                }
            } finally {
                autoArchiving = false
            }
        }
    }

    /** Whether this account may change the card: its role in the card's vault, or the share that reached it, and not view only. */
    fun canEdit(card: Card) = !viewOnly && !card.viewOnly && !card.isService && canWrite(card)

    /** Whether this account could change it, view only aside. */
    fun canWrite(card: Card): Boolean {
        vault(card.vaultId)?.let { return it.canPost }
        return shared.firstOrNull { it.card_id == card.id }?.role == "edit"
    }

    /** Whether this account may pin or unpin the entry inside its vault. */
    fun canPin(card: Card): Boolean {
        if (viewOnly || card.viewOnly || card.isService) return false
        return vault(card.vaultId)?.canPin == true
    }

    /** Whether this account may comment on the card, as the web's `useCanComment`: once it's on the server, in a vault with other people in it, or shared with this account to comment or edit. */
    fun canComment(card: Card): Boolean {
        if (card.seq <= 0) return false
        vault(card.vaultId)?.let { return (it.members ?: 1) > 1 }
        val share = shared.firstOrNull { it.card_id == card.id } ?: return false
        return share.role != "view"
    }

    /** Trash it or move it to another vault: members of its vault only. */
    fun canManage(card: Card): Boolean {
        if (viewOnly || card.viewOnly) return false
        val v = vault(card.vaultId) ?: return false
        return v.role != "viewer"
    }

    /** The names of the vaults an entry is in: its own, then those it's shared into, respecting locks/disguises. */
    fun vaultNames(card: Card) = (listOf(card.vaultId) + sharedInto[card.id].orEmpty())
        .mapNotNull { vault(it) }
        .filterNot { it.hidden && it.id in lockedVaults }
        .map { it.resolveLockedDisplay(it.id in lockedVaults).name }

    val saveContext get() = SaveContext(accountId, vaults, lockedVaults, index, sharedInto)

    // Changes

    fun perform(work: suspend (Repository) -> Unit) {
        val r = repo
        val job = scope.launch {
            try {
                work(r)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                android.util.Log.w("Notes", "Change failed", e)
                dev.notesapp.core.Trail.note("error", "A change failed: ${dev.notesapp.core.Trail.plainError(e)}")
                toast = Toast(
                    "Something couldn't be saved. Try again, and download a backup if it keeps happening.",
                    undo = false,
                    action = "Report" to { Feedback.here(this@AppModel) },
                )
            }
        }
        pendingMutations.add(job)
        job.invokeOnCompletion { pendingMutations.remove(job) }
    }

    /** Shows a toast, with Undo when `undoable`, which takes back the last action. */
    fun say(message: String, undoable: Boolean = false) {
        copyOffer = null
        toast = Toast(message, undoable)
    }

    fun showToast(t: Toast) {
        copyOffer = null
        toast = t
    }

    fun undo() = perform { if (it.undo(lockedVaults) == 0) say("Nothing to undo") }
    fun redo() = perform { if (it.redo(lockedVaults) == 0) say("Nothing to redo") }

    /**
     * Ticks a todo or opens it again, saying when a repeating one is due next. On a board by a group with a Done tag,
     * it moves into Done, or out of it, as dragging it there does.
     */
    fun setDone(card: Card, done: Boolean) {
        val currentDay = today
        val groups = index.tagGroups.groups
        perform { repo ->
            val at = System.currentTimeMillis()
            val updated = repo.update(card.id) { c ->
                if (done) {
                    val next = c.complete(currentDay, at)
                    if (c.repeat == null) next.withTags(Board.tagsForStatus(next.tags, groups, true)) else next
                } else {
                    val next = c.reopen()
                    next.withTags(Board.tagsForStatus(next.tags, groups, false))
                }
            }
            if (done && updated != null) trackEvent("todo_completed")
            if (done && updated?.repeat != null) updated.due?.let { say("Next due ${DateKey.relativeDayInSentence(it, currentDay)}", undoable = true) }
        }
    }

    /** Changes one card, as an action of its own; `typed` folds it into the typing just before, as typing is logged. */
    fun update(id: String, typed: Boolean = false, change: (Card) -> Card) = perform { it.update(id, typed = typed, change = change) }

    /**
     * Does `change` to each entry as one action to undo (it's given the repository, the entry and the action), then
     * says `done` with an Undo.
     */
    fun performEach(ids: List<String>, done: String, change: suspend (Repository, String, String) -> Unit) {
        val group = repo.action()
        perform { repo -> for (id in ids) change(repo, id, group) }
        say(done, undoable = true)
    }

    fun archive(ids: List<String>, on: Boolean) {
        val done = when {
            !on -> "Unarchived"
            ids.size == 1 -> "Archived"
            else -> "Archived ${ids.size} entries"
        }
        performEach(ids, done) { repo, id, group -> repo.update(id, group) { it.withArchived(on) } }
    }

    fun trash(ids: List<String>, keepInTelegram: Boolean = false) {
        if (ids.isEmpty()) return
        val job = scope.launch { trashNow(ids, keepInTelegram) }
        pendingMutations.add(job)
        job.invokeOnCompletion { pendingMutations.remove(job) }
    }

    /** Moves `ids` to Trash and suspends until local state is refreshed and the Undo toast is posted. */
    suspend fun trashAndAwait(ids: List<String>, keepInTelegram: Boolean = false) {
        if (ids.isEmpty()) return
        val job = scope.launch { trashNow(ids, keepInTelegram) }
        pendingMutations.add(job)
        job.invokeOnCompletion { pendingMutations.remove(job) }
        job.join()
    }

    private suspend fun trashNow(ids: List<String>, keepInTelegram: Boolean = false) {
        if (ids.isEmpty()) return
        val targets = ids.mapNotNull { card(it) }
        val ephemeralIds = targets.filter { it.viewOnce || it.effectiveExpiresAt(vault(it.vaultId)?.chat) != null }.map { it.id }.toSet()
        val allEphemeral = ephemeralIds.size == ids.size
        for (id in ids) LiveLocationManager.stop(id, this)
        val group = repo.action()
        val base = if (ids.size == 1) "Moved to Trash" else "Moved ${ids.size} entries to Trash"
        try {
            for (id in ids) {
                if (id in ephemeralIds) {
                    repo.update(id, auto = true, undoable = false) { c ->
                        c.withTitle("")
                            .withContent(Doc.empty)
                            .with("pages", null)
                            .with("location", null)
                            .with("liveLocation", null)
                            .with("preview", null)
                            .with("media", null)
                            .with("replyTo", null)
                            .with("sentTranslation", null)
                            .with("back", null)
                            .with("stack", null)
                            .copy(deleted = true)
                    }
                } else {
                    repo.setDeleted(id, true, group)
                }
            }
            if (ephemeralIds.isNotEmpty()) repo.purgeChanges(ephemeralIds)
            refresh()
            if (allEphemeral) {
                say("Deleted")
                return
            }
            val tgItems = if (!keepInTelegram && TelegramLiveService.currentUser != null) {
                targets.mapNotNull { c ->
                    val tg = c.telegram ?: return@mapNotNull null
                    if (TelegramMediaOut.canDeleteInTelegram(c, vault(c.vaultId), accountId)) c.id to tg.chat else null
                }
            } else emptyList()
            val tgQueued = if (tgItems.isNotEmpty()) TelegramLiveService.askToDeleteInTelegram(this@AppModel, tgItems) else emptyList()
            if (tgQueued.isNotEmpty()) {
                toast = Toast(
                    message = "$base · Deleting in Telegram…",
                    undo = true,
                    action = "Keep in Telegram" to {
                        scope.launch {
                            TelegramLiveService.cancelDeleteInTelegram(this@AppModel, tgQueued)
                            say("Kept in Telegram")
                        }
                    },
                    onUndo = {
                        scope.launch { TelegramLiveService.cancelDeleteInTelegram(this@AppModel, tgQueued) }
                        undo()
                    },
                )
            } else {
                say(base, undoable = true)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            say("Couldn't move to Trash.")
        }
    }

    /**
     * Forwards one or more entries into `dest` as copies carrying `forwardedFrom` attribution, re-copying all
     * attachments under fresh IDs (sealed/stripped to match `dest`), with Open + Undo toast actions.
     */
    fun forwardEntries(cards: List<Card>, dest: Vault) {
        if (!dest.isWritableTarget(lockedVaults)) return
        val targets = cards.filter { !it.deleted && !it.isService && !it.viewOnce }.sortedBy { it.createdAt }
        if (targets.isEmpty()) return
        scope.launch {
            try {
                val vaultNames = vaults.associate { it.id to it.name }
                val held = linkedMapOf<String, Doc.FileInfo?>()
                val photoFactsById = linkedMapOf<String, dev.notesapp.core.PhotoFacts>()
                for (card in targets) {
                    for (page in listOf(card.content) + card.morePages) {
                        for (id in Doc.photoIds(page)) if (id !in held) held[id] = null
                        for ((id, f) in PhotoMeta.mediaFacts(page)) {
                            if (id !in photoFactsById) photoFactsById[id] = f
                            f.edited?.let { ed -> if (ed !in held) held[ed] = null }
                        }
                        for (f in Doc.files(page)) if (held[f.id] == null) held[f.id] = f
                    }
                }
                val renamed = mutableMapOf<String, String?>()
                var failed = 0
                val seal = dest.isEncrypted
                val hides = Attachments.hidesPlaces(dest.id, this@AppModel, seal)
                for ((id, file) in held) {
                    val data = Attachments.data(id, this@AppModel)
                    if (data == null) {
                        failed++
                        continue
                    }
                    val by = UUID.randomUUID().toString().lowercase()
                    val copiedOk = runCatching {
                        if (file != null) {
                            val cleanData = if (file.mime?.startsWith("video/") == true) Attachments.withoutPlace(data, hides).data else data
                            Attachments.addFile(cleanData, file.name, file.mime ?: "application/octet-stream", dest.id, this@AppModel, file.duration, given = by, seal = seal)
                        } else {
                            Attachments.addPhoto(data, dest.id, this@AppModel, given = by, seal = seal, keepOriginal = false)
                        }
                    }.isSuccess
                    if (!copiedOk) {
                        failed++
                        continue
                    }
                    renamed[id] = by
                    val facts = if (file == null) photoFactsById[id] else null
                    facts?.original?.let { orig ->
                        val origBytes = Attachments.data(orig.id, this@AppModel)
                        val clean = origBytes?.let { b ->
                            if (hides) withContext(Dispatchers.Default) { dev.notesapp.core.PlaceStrip.photo(b, strict = true) }
                            else dev.notesapp.core.PlaceStrip.Clean(b, emptyList())
                        }
                        val origBy = PhotoMeta.originalId(by)
                        val ok = clean != null && runCatching {
                            Attachments.keepRawAttachment(clean.data, origBy, orig.name, orig.mime, dest.id, this@AppModel, seal, dropAfterUpload = true)
                        }.isSuccess
                        renamed[orig.id] = if (ok) origBy else null
                    }
                    facts?.motion?.let { mot ->
                        val motBytes = Attachments.data(mot.id, this@AppModel)
                        val motBy = PhotoMeta.motionId(by)
                        val ok = motBytes != null && runCatching {
                            val clean = Attachments.withoutPlace(motBytes, hides)
                            Attachments.keepRawAttachment(clean.data, motBy, "motion.mp4", mot.mime, dest.id, this@AppModel, seal, dropAfterUpload = true)
                        }.isSuccess
                        renamed[mot.id] = if (ok) motBy else null
                    }
                    file?.poster?.let { posterId ->
                        val posterBytes = Attachments.data(posterId, this@AppModel)
                        val postBy = Doc.posterId(by)
                        val ok = posterBytes != null && runCatching {
                            Attachments.addPhoto(posterBytes, dest.id, this@AppModel, given = postBy, seal = seal, keepOriginal = false)
                        }.isSuccess
                        renamed[posterId] = if (ok) postBy else null
                    }
                }

                val stripTg = dest.chat?.telegram == null
                val batches = mutableMapOf<String, String>()
                fun batchFor(old: String?): String? {
                    if (old.isNullOrBlank()) return null
                    return batches.getOrPut(old) { UUID.randomUUID().toString().lowercase() }
                }
                val author = authorFor(dest.id)
                val group = repo.action()
                val forwardExcluded = setOf(
                    "type", "title", "content", "pages", "back", "tags", "createdAt", "editedAt",
                    "status", "due", "dueTime", "start", "repeat", "waiting", "completedAt",
                    "pinnedAt", "reactions", "replyTo", "telegram", "viewOnce", "expiresAt",
                    "liveLocation", "silent", "archived", "template", "viewOnly", "position", "stack",
                    "batch", "media", "author", "forwardedFrom",
                )
                for (card in targets) {
                    val content = ForwardEntry.prepareDoc(card.content, renamed, stripTg)
                    val pages = card.morePages.map { ForwardEntry.prepareDoc(it, renamed, stripTg) }
                    val forwardedFrom = ForwardEntry.attribution(card, vaultNames[card.vaultId])
                    val extra = buildMap<String, kotlinx.serialization.json.JsonElement> {
                        // Preserve sentTranslation, feed (PTT/Dcard/RSS), call, color, preview, location, and unknown future fields.
                        for ((k, v) in card.payload) {
                            if (k !in forwardExcluded) put(k, v)
                        }
                        author?.let { put("author", it.json) }
                        forwardedFrom?.let { put("forwardedFrom", j(it)) }
                        if (card.type == CardType.note) {
                            card.media?.let { put("media", j(it)) }
                            batchFor(card.batch)?.let { put("batch", j(it)) }
                        }
                    }
                    if (card.type == CardType.todo) {
                        repo.createTodo(
                            title = card.title,
                            due = card.due,
                            dueTime = card.dueTime,
                            start = card.start,
                            repeat = card.repeat,
                            content = content,
                            pages = pages,
                            vaultId = dest.id,
                            done = card.isDone,
                            waiting = card.waiting,
                            extra = kotlinx.serialization.json.JsonObject(extra),
                            group = group,
                        )
                    } else {
                        repo.createNote(
                            title = card.title,
                            content = content,
                            pages = pages,
                            vaultId = dest.id,
                            extra = kotlinx.serialization.json.JsonObject(extra),
                            group = group,
                        )
                    }
                }
                val summary = if (targets.size == 1) {
                    "Forwarded to “${dest.name}”"
                } else {
                    "Forwarded ${targets.size} entries to “${dest.name}”"
                }
                val msg = if (failed > 0) {
                    "$summary ($failed attachment${if (failed == 1) "" else "s"} not available offline)"
                } else summary
                toast = Toast(
                    message = msg,
                    undo = true,
                    action = "Open" to { page = Page.forSpace(dest, dest.id in lockedVaults) },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                say("Couldn't forward.")
            }
        }
    }

    fun toggleMediaFavorite(cardId: String, mediaId: String, on: Boolean) {
        val c = card(cardId) ?: return
        if (!canEdit(c)) return
        update(cardId) { card ->
            MediaPatch.apply(card, mediaId, mapOf("favorite" to if (on) j(true) else null)) ?: card
        }
        say(if (on) "Added to favorites" else "Removed from favorites", undoable = true)
    }

    fun setMediaFavorites(pairs: List<Pair<String, String>>, on: Boolean) {
        val grouped = LinkedHashMap<String, MutableList<String>>()
        for ((cardId, mediaId) in pairs) {
            val c = card(cardId) ?: continue
            if (!canEdit(c)) continue
            grouped.getOrPut(cardId) { mutableListOf() }.add(mediaId)
        }
        if (grouped.isEmpty()) return
        val total = grouped.values.sumOf { it.size }
        val label = if (on) {
            if (total == 1) "Added to favorites" else "Added $total to favorites"
        } else {
            if (total == 1) "Removed from favorites" else "Removed $total from favorites"
        }
        val group = repo.action()
        perform { r ->
            for ((cardId, mediaIds) in grouped) {
                r.update(cardId, group) { card ->
                    var cur = card
                    for (mid in mediaIds) {
                        cur = MediaPatch.apply(cur, mid, mapOf("favorite" to if (on) j(true) else null)) ?: cur
                    }
                    cur
                }
            }
        }
        say(label, undoable = true)
    }

    fun saveMediaCaption(cardId: String, mediaId: String, caption: String) {
        val c = card(cardId) ?: return
        if (!canEdit(c)) return
        val next = caption.trim()
        if (next == dev.notesapp.core.MediaEntry.photoCaptionIn(c, mediaId)) return
        if (dev.notesapp.core.MediaEntry.isPureMedia(c)) {
            val content = dev.notesapp.core.MediaEntry.withMediaCaption(c, next) ?: return
            update(cardId) { it.withContent(content) }
        } else {
            update(cardId) { card ->
                MediaPatch.apply(card, mediaId, mapOf("alt" to if (next.isEmpty()) null else j(next))) ?: card
            }
        }
        say(if (next.isEmpty()) "Caption removed" else "Caption saved", undoable = true)
    }

    fun saveMediaTaken(cardId: String, mediaId: String, taken: String?) {
        val c = card(cardId) ?: return
        if (!canEdit(c)) return
        update(cardId) { card ->
            MediaPatch.apply(card, mediaId, mapOf("taken" to taken?.let { j(it) })) ?: card
        }
        say(if (taken == null) "Date removed" else "Date saved", undoable = true)
    }

    suspend fun savePhotoEdit(cardId: String, mediaId: String, edit: dev.notesapp.core.PhotoEdit, renderedData: ByteArray, width: Double, height: Double) {
        val c = card(cardId) ?: return
        if (!canEdit(c)) return
        val editJson = edit.json
        if (editJson == null) {
            revertPhotoEdit(cardId, mediaId)
            return
        }
        val editedId = UUID.randomUUID().toString().lowercase()
        runCatching {
            Attachments.keepRawAttachment(renderedData, editedId, null, "image/jpeg", c.vaultId, this, seal = null)
        }.onFailure {
            say(it.message ?: "Couldn't save edit.")
            return
        }
        val base = baseSize(c, mediaId)
        update(cardId) { card ->
            MediaPatch.apply(
                card, mediaId,
                mapOf(
                    "edit" to editJson,
                    "edited" to j(editedId),
                    "width" to j(width),
                    "height" to j(height),
                ) + (base?.let { (w, h) -> mapOf("baseWidth" to j(w), "baseHeight" to j(h)) } ?: emptyMap()),
            ) ?: card
        }
        say("Edit saved", undoable = true)
    }

    /** A photo's size before any edit: what was kept as it was edited, its own while it isn't, or its original's. */
    private fun baseSize(card: Card, mediaId: String): Pair<Int, Int>? {
        val facts = PhotoMeta.mediaFactsIn(card, mediaId) ?: return null
        fun size(w: Int?, h: Int?) = if (w != null && h != null) w to h else null
        return size(facts.baseWidth, facts.baseHeight) ?: (if (facts.edited == null) size(facts.width, facts.height) else null) ?: size(facts.original?.width, facts.original?.height)
    }

    fun revertPhotoEdit(cardId: String, mediaId: String) {
        val c = card(cardId) ?: return
        if (!canEdit(c)) return
        // Not known for a photo edited here before its size was kept: without one, it's laid out by the photo itself.
        val base = baseSize(c, mediaId)
        val patch = mapOf<String, kotlinx.serialization.json.JsonElement?>(
            "edit" to null, "edited" to null, "baseWidth" to null, "baseHeight" to null,
            "width" to base?.let { j(it.first) }, "height" to base?.let { j(it.second) },
        )
        update(cardId) { card ->
            MediaPatch.apply(card, mediaId, patch) ?: card
        }
        say("Reverted to original", undoable = true)
    }

    /** Saves one or more pure media items (photo, video, audio, file) as independent pure media entries sharing a `batch` ID when multiple visual items are sent together. */
    suspend fun savePureMedia(
        items: List<Triple<String, kotlinx.serialization.json.JsonElement, String>>,
        vaultId: String?,
        tags: List<String> = emptyList(),
        replyTo: dev.notesapp.core.CardReply? = null,
        location: dev.notesapp.core.CardLocation? = null,
        toastPrefix: String = "Added",
        silent: Boolean = false,
        expiresAt: Long? = null,
        viewOnce: Boolean = false,
    ): List<String> {
        if (viewOnly) {
            say("View only is on. Turn it off to change anything.")
            return emptyList()
        }
        if (items.isEmpty()) return emptyList()
        val targetVaultId = vaultId ?: quickNotesVault?.id
        val vault = targetVaultId?.let(::vault)
        val autoDel = vault?.chat?.autoDeleteSeconds?.takeIf { it > 0 }?.let { System.currentTimeMillis() + it * 1000L }
        val finalExp = when {
            expiresAt != null && autoDel != null -> minOf(expiresAt, autoDel)
            expiresAt != null -> expiresAt
            else -> autoDel
        }
        val visualCount = items.count { it.first == "photo" || it.first == "video" }
        val batchId = if (visualCount > 1 && !viewOnce) UUID.randomUUID().toString().lowercase() else null
        val group = repo.action()
        val ids = mutableListOf<String>()
        var photos = 0
        var videos = 0
        try {
            items.forEachIndexed { index, (kind, node, caption) ->
                val blocks = mutableListOf(node)
                dev.notesapp.core.MediaEntry.captionParagraph(caption)?.let(blocks::add)
                val extra = mutableMapOf<String, kotlinx.serialization.json.JsonElement>("media" to j(kind))
                if (batchId != null && (kind == "photo" || kind == "video")) extra["batch"] = j(batchId)
                authorFor(targetVaultId)?.let { a -> extra["author"] = a.json }
                if (index == 0 && replyTo != null) extra["replyTo"] = replyTo.json
                if (location != null) extra["location"] = location.json
                if (silent) extra["silent"] = j(true)
                if (finalExp != null) extra["expiresAt"] = j(finalExp)
                if (viewOnce) extra["viewOnce"] = j(true)
                val card = repo.createNote(
                    title = "",
                    content = Doc.of(blocks),
                    tags = tags,
                    vaultId = targetVaultId,
                    extra = kotlinx.serialization.json.JsonObject(extra),
                    group = group,
                    undoable = !viewOnce,
                )
                ids.add(card.id)
                when (kind) {
                    "photo" -> photos++
                    "video" -> videos++
                }
            }
        } catch (e: Exception) {
            say("Couldn't save: ${e.message}")
        }
        if (ids.isNotEmpty()) {
            val label = when {
                viewOnce -> "$toastPrefix view-once media"
                photos == ids.size -> "$toastPrefix ${if (ids.size == 1) "1 photo" else "${ids.size} photos"}"
                videos == ids.size -> "$toastPrefix ${if (ids.size == 1) "1 video" else "${ids.size} videos"}"
                photos + videos == ids.size -> "$toastPrefix ${if (ids.size == 1) "1 item" else "${ids.size} items"}"
                else -> "$toastPrefix ${if (ids.size == 1) "1 file" else "${ids.size} files"}"
            }
            say(label, undoable = !viewOnce)
            caughtUp()
            lastSaved = ids.last()
        }
        return ids
    }

    /** Downloads a GIF via the server proxy, attaches it with `look = "gif"`, and saves it as a media entry. */
    fun sendGif(
        gif: dev.notesapp.core.GifItem,
        filter: StreamFilter,
        replyTo: dev.notesapp.core.CardReply? = null,
        silent: Boolean = false,
        expiresAt: Long? = null,
        viewOnce: Boolean = false,
        onDone: () -> Unit = {},
    ) {
        if (viewOnly) {
            say("View only is on.")
            return
        }
        val targetVaultId = filter.vaultId ?: quickNotesVault?.id ?: return
        if (targetVaultId in lockedVaults) {
            say("Unlock the space first.")
            return
        }
        scope.launch {
            try {
                val (bytes, mime) = withContext(Dispatchers.IO) { api.fetchGifBytes(gif.url) }
                val isVideo = mime.startsWith("video/")
                val ext = when {
                    mime == "video/mp4" -> "mp4"
                    mime == "video/webm" -> "webm"
                    mime == "image/webp" -> "webp"
                    else -> "gif"
                }
                val rawNode = if (isVideo) {
                    Attachments.addVideo(
                        data = bytes,
                        name = "${gif.title.ifBlank { "gif" }}.$ext",
                        mime = mime,
                        vaultId = targetVaultId,
                        model = this@AppModel,
                        skipVision = viewOnce,
                    )
                } else {
                    Attachments.addPhoto(
                        raw = bytes,
                        vaultId = targetVaultId,
                        model = this@AppModel,
                        fileName = "${gif.title.ifBlank { "gif" }}.$ext",
                        skipVision = viewOnce,
                    )
                }
                val nodeObj = rawNode as? kotlinx.serialization.json.JsonObject
                val node: kotlinx.serialization.json.JsonElement = if (nodeObj != null) {
                    val attrs = (nodeObj["attrs"] as? kotlinx.serialization.json.JsonObject ?: dev.notesapp.core.jobj()).with("look", j("gif"))
                    nodeObj.with("attrs", attrs)
                } else rawNode
                val ids = savePureMedia(
                    items = listOf(Triple(if (isVideo) "video" else "photo", node, "")),
                    vaultId = targetVaultId,
                    tags = listOfNotNull(filter.tagId),
                    replyTo = replyTo,
                    toastPrefix = "Sent",
                    silent = silent,
                    expiresAt = expiresAt,
                    viewOnce = viewOnce,
                )
                if (ids.isNotEmpty()) {
                    Attachments.tellKept(listOf(node), targetVaultId, this@AppModel, sent = true)
                    onDone()
                }
            } catch (e: Exception) {
                say(e.message ?: "Could not send GIF.")
            }
        }
    }

    /** Saves typed text as entries. Answers Unlock when a vault they need is locked, leaving the text to keep. */
    suspend fun save(entries: List<Entry>, opts: SaveOptions): SaveResult {
        if (viewOnly) {
            say("View only is on. Turn it off to change anything.")
            return SaveResult.Nothing
        }
        var stamped = if (opts.author == null) {
            account?.let { opts.copy(author = dev.notesapp.core.CardAuthor(it.id, it.name, it.picture)) } ?: opts
        } else opts
        val targetVaultId = stamped.vaultId ?: quickNotesVault?.id
        val hasText = entries.any { e -> e.title.isNotBlank() || Doc.plainText(e.content).isNotBlank() }
        if (stamped.location == null && hasText && Settings.shouldAddPlace(targetVaultId) && hasLocationPermission(context)) {
            runCatching { readCurrentLocation(context) }.getOrNull()?.let { loc -> stamped = stamped.copy(location = loc) }
        }
        return try {
            val res = repo.save(entries, stamped, saveContext)
            if (res is SaveResult.Saved && entries.isNotEmpty()) trackEvent("entry_created")
            res
        } catch (e: Exception) {
            say("Couldn't save: ${e.message}")
            SaveResult.Nothing
        }
    }

    // Photo places

    private val placeRowsSer = kotlinx.serialization.builtins.ListSerializer(dev.notesapp.core.PhotoPlaceRow.serializer())
    private val pendingPlacesSer = kotlinx.serialization.builtins.ListSerializer(PendingPhotoPlace.serializer())
    private val photoPlacesLock = kotlinx.coroutines.sync.Mutex()
    private var photoPlacesGen = 0
    /** Counts places put and removed here, as each starts and once it's sent, so that an older copy never undoes one. */
    private var photoPlaceEdits = 0
    private var photoPlacesSending = 0
    private var photoPlacesJob: Job? = null
    private var feedWarmupJob: Job? = null
    private var lastPrunedFeedDiskScopes: Pair<String, Set<String>>? = null
    private val photoPlaceOpGen = HashMap<String, Long>()
    private data class PendingPhotoPlaceWrite(
        val vaultId: String,
        val place: dev.notesapp.core.PhotoPlace?,
        val patches: Map<String, dev.notesapp.core.PlacePatch>,
    )
    private val pendingPutPhotoPlaces = HashMap<String, PendingPhotoPlaceWrite>()

    private suspend fun loadPhotoPlacesCache() {
        val repoRef = repo
        val raw = runCatching { repoRef.metaString("photoPlaces") }.getOrNull()
        val parsed = raw?.let {
            withContext(Dispatchers.Default) { runCatching { json.decodeFromString(placeRowsSer, it) }.getOrNull() }
        } ?: emptyList()
        if (repo !== repoRef) return
        rawPhotoPlaces = parsed
        decodePhotoPlacesAsync()
    }

    /** Synchronously strips any locked/withheld photo places, records, and EXIF patches from UI state, then decrypts remaining rows off Main. */
    fun decodePhotoPlaces() {
        val locked = lockedVaults
        val withheldIds = vaults.filter { it.isWithheld }.mapTo(HashSet()) { it.id }
        val scrubIds = locked + withheldIds
        if (scrubIds.isNotEmpty()) {
            val removedPhotos = HashSet<String>()
            for ((photoId, known) in photoPlaces) {
                if (known.vaultId in scrubIds) removedPhotos.add(photoId)
            }
            for (row in rawPhotoPlaces) {
                if (row.vault_id in scrubIds) removedPhotos.add(row.photo_id)
            }
            for ((photoId, pending) in pendingPutPhotoPlaces) {
                if (pending.vaultId in scrubIds) removedPhotos.add(photoId)
            }
            if (removedPhotos.isNotEmpty()) {
                photoPlaces = photoPlaces - removedPhotos
                placeRecords = placeRecords - removedPhotos
                val removedFiles = removedPhotos.flatMap(::placeFiles).toSet()
                placePatches = placePatches - removedFiles
            }
        }
        photoPlacesJob?.cancel()
        photoPlacesJob = scope.launch { decodePhotoPlacesAsync() }
    }

    internal suspend fun decodePhotoPlacesAsync() {
        val gen = ++photoPlacesGen
        val edits = photoPlaceEdits
        val repoRef = repo
        val rows = rawPhotoPlaces
        val locked = lockedVaults
        val withheldIds = vaults.filter { it.isWithheld }.mapTo(HashSet()) { it.id }
        val knownRecords = placeRecords
        val pendingOverlay = pendingPutPhotoPlaces.toMap()
        val keysByVault = rows.asSequence()
            .map { it.vault_id }
            .distinct()
            .filter { it !in locked && it !in withheldIds }
            .mapNotNull { vid -> repoRef.keyring.key(vid)?.let { vid to it } }
            .toMap()
        val (out, patches, records) = withContext(Dispatchers.Default) {
            val decodedOut = mutableMapOf<String, dev.notesapp.core.KnownPhotoPlace>()
            val decodedPatches = mutableMapOf<String, dev.notesapp.core.PlacePatch>()
            val decodedRecords = HashMap<String, Pair<String, dev.notesapp.core.PlaceRecord>>()
            for (row in rows) {
                if (row.vault_id in locked || row.vault_id in withheldIds) continue
                val known = knownRecords[row.photo_id]?.takeIf { it.first == row.data }?.second
                val text = when {
                    known != null -> null
                    dev.notesapp.core.VaultCrypto.isEncrypted(row.data) -> {
                        val key = keysByVault[row.vault_id] ?: continue
                        dev.notesapp.core.VaultCrypto.decryptPayload(key, row.data, row.photo_id, row.vault_id)
                    }
                    else -> row.data
                }
                val record = known ?: text?.let { dev.notesapp.core.PlaceRecord.parse(it) } ?: continue
                decodedRecords[row.photo_id] = row.data to record
                record.place?.let { decodedOut[row.photo_id] = dev.notesapp.core.KnownPhotoPlace(row.vault_id, row.mine, it) }
                if (row.mine) decodedPatches += record.patches
            }
            for ((photoId, pending) in pendingOverlay) {
                if (pending.vaultId in locked || pending.vaultId in withheldIds) continue
                pending.place?.let { decodedOut[photoId] = dev.notesapp.core.KnownPhotoPlace(pending.vaultId, true, it) }
                decodedPatches += pending.patches
            }
            Triple(decodedOut, decodedPatches, decodedRecords)
        }
        if (gen != photoPlacesGen || repo !== repoRef) return
        if (edits != photoPlaceEdits) return decodePhotoPlacesAsync()
        placePatches = patches
        placeRecords = records
        if (out != photoPlaces) photoPlaces = out
    }

    suspend fun syncPhotoPlaces() {
        if (account == null) return
        val apiClient = api
        val repoRef = repo
        val pendingSnapshot = photoPlacesLock.withLock {
            val raw = runCatching { repoRef.metaString("photoPlacesPending") }.getOrNull()
            raw?.let { withContext(Dispatchers.Default) { runCatching { json.decodeFromString(pendingPlacesSer, it) }.getOrNull() } } ?: emptyList()
        }
        val succeeded = mutableSetOf<PendingPhotoPlace>()
        for (item in pendingSnapshot) {
            val ok = runCatching {
                if (item.deleted) apiClient.removePhotoPlace(item.photoId)
                else item.data?.let { apiClient.putPhotoPlace(item.photoId, item.vaultId, it) }
            }.isSuccess
            if (ok) succeeded.add(item)
        }
        val remaining = photoPlacesLock.withLock {
            val latestRaw = runCatching { repoRef.metaString("photoPlacesPending") }.getOrNull()
            val latest = latestRaw?.let { withContext(Dispatchers.Default) { runCatching { json.decodeFromString(pendingPlacesSer, it) }.getOrNull() } } ?: emptyList()
            val next = if (succeeded.isEmpty()) latest else latest.filter { it !in succeeded }
            if (succeeded.isNotEmpty() && repo === repoRef) {
                val encodedNext = withContext(Dispatchers.Default) { json.encodeToString(pendingPlacesSer, next) }
                runCatching { repoRef.setMetaString("photoPlacesPending", encodedNext) }
            }
            next
        }
        val known = runCatching { repoRef.metaString("photoPlacesVersion") }.getOrNull()
        val edits = photoPlaceEdits
        val got = runCatching { apiClient.listPhotoPlaces(known) }.getOrNull()
        val remote = got?.places
        if (remote != null && repo === repoRef) {
            photoPlacesLock.withLock {
                // An answer that may be from before an edit made here is left for the next sync, which asks again.
                if (repo !== repoRef || edits != photoPlaceEdits || photoPlacesSending > 0) return@withLock
                val latestPendingRaw = runCatching { repoRef.metaString("photoPlacesPending") }.getOrNull()
                val latestPending = latestPendingRaw?.let { withContext(Dispatchers.Default) { runCatching { json.decodeFromString(pendingPlacesSer, it) }.getOrNull() } } ?: remaining
                val merged = remote.associateBy { it.photo_id }.toMutableMap()
                for (item in latestPending) {
                    if (item.deleted) merged.remove(item.photoId)
                    else item.data?.let { merged[item.photoId] = dev.notesapp.core.PhotoPlaceRow(item.photoId, item.vaultId, it, true) }
                }
                val list = merged.values.toList()
                rawPhotoPlaces = list
                decodePhotoPlacesAsync()
                // The rows first: a version kept without them would never ask for them.
                runCatching {
                    repoRef.setMetaString("photoPlaces", withContext(Dispatchers.Default) { json.encodeToString(placeRowsSer, list) })
                    repoRef.setMetaString("photoPlacesVersion", got.version ?: "")
                }
            }
        }
    }

    /**
     * Keeps where a photo added here was taken, with what was taken out of its files. Sealed in an encrypted space, or as
     * `seal` says while its encryption goes on or off.
     */
    fun putPhotoPlace(photoId: String, vaultId: String, place: dev.notesapp.core.PhotoPlace?, patches: Map<String, dev.notesapp.core.PlacePatch> = emptyMap(), seal: Boolean? = null) {
        val record = dev.notesapp.core.PlaceRecord(place, patches)
        if (record.isEmpty) return
        val encrypted = seal ?: (vault(vaultId)?.isEncrypted == true)
        val key = if (encrypted) (repo.keyring.key(vaultId) ?: return) else null
        val nonEmptyPatches = patches.filterValues { it.isNotEmpty() }
        val opGen = (photoPlaceOpGen[photoId] ?: 0L) + 1L
        photoPlaceOpGen[photoId] = opGen
        pendingPutPhotoPlaces[photoId] = PendingPhotoPlaceWrite(vaultId, place, nonEmptyPatches)
        if (place != null) photoPlaces = photoPlaces + (photoId to dev.notesapp.core.KnownPhotoPlace(vaultId, true, place))
        placePatches = placePatches + nonEmptyPatches
        val repoRef = repo
        val apiClient = api
        sendPhotoPlace {
            val encoded = withContext(Dispatchers.Default) {
                if (key != null) dev.notesapp.core.VaultCrypto.encryptPayload(key, record.jsonString, photoId, vaultId)
                else record.jsonString
            }
            var shouldUpload = false
            photoPlacesLock.withLock {
                if (repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@withLock
                pendingPutPhotoPlaces.remove(photoId)
                val row = dev.notesapp.core.PhotoPlaceRow(photoId, vaultId, encoded, true)
                rawPhotoPlaces = rawPhotoPlaces.filterNot { it.photo_id == photoId } + row
                val rawCopy = rawPhotoPlaces
                val serialized = withContext(Dispatchers.Default) { json.encodeToString(placeRowsSer, rawCopy) }
                runCatching { repoRef.setMetaString("photoPlaces", serialized) }
                shouldUpload = true
            }
            if (!shouldUpload || repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@sendPhotoPlace
            val ok = runCatching { apiClient.putPhotoPlace(photoId, vaultId, encoded) }.isSuccess
            if (!ok) {
                photoPlacesLock.withLock {
                    if (repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@withLock
                    val curRaw = runCatching { repoRef.metaString("photoPlacesPending") }.getOrNull()
                    val cur = curRaw?.let { withContext(Dispatchers.Default) { runCatching { json.decodeFromString(pendingPlacesSer, it) }.getOrNull() } } ?: emptyList()
                    val next = cur.filterNot { it.photoId == photoId } + PendingPhotoPlace(photoId, vaultId, encoded, false)
                    val encodedNext = withContext(Dispatchers.Default) { json.encodeToString(pendingPlacesSer, next) }
                    runCatching { repoRef.setMetaString("photoPlacesPending", encodedNext) }
                }
            }
        }
    }

    private fun sendPhotoPlace(send: suspend () -> Unit) {
        photoPlaceEdits++
        photoPlacesSending++
        scope.launch {
            try {
                send()
            } finally {
                photoPlacesSending--
                photoPlaceEdits++
            }
        }
    }

    /** A photo's attachments: itself, its original and its clip. */
    private fun placeFiles(id: String) = listOf(id, PhotoMeta.originalId(id), PhotoMeta.motionId(id))

    /**
     * Moves this account's place for a photo or video to its copy under another ID (`reseal`), sealed or not as the copy
     * is, with `patches` for what was taken out of the copy's files now.
     */
    fun movePhotoPlace(id: String, by: String, vaultId: String, patches: Map<String, dev.notesapp.core.PlacePatch>, seal: Boolean) {
        if (rawPhotoPlaces.none { it.photo_id == id && it.mine } && id !in pendingPutPhotoPlaces) return
        val moved = placeFiles(id).zip(placeFiles(by)).mapNotNull { (old, new) -> (patches[new] ?: placePatches[old])?.let { new to it } }.toMap()
        putPhotoPlace(by, vaultId, photoPlaces[id]?.place, moved, seal)
        removePhotoPlace(id, quiet = true)
    }

    fun removePhotoPlace(photoId: String, quiet: Boolean = false) {
        val existing = photoPlaces[photoId]
        val opGen = (photoPlaceOpGen[photoId] ?: 0L) + 1L
        photoPlaceOpGen[photoId] = opGen
        pendingPutPhotoPlaces.remove(photoId)
        placePatches = placePatches - placeFiles(photoId).toSet()
        rawPhotoPlaces = rawPhotoPlaces.filterNot { it.photo_id == photoId }
        photoPlaces = photoPlaces - photoId
        val repoRef = repo
        val apiClient = api
        val vaultId = existing?.vaultId ?: ""
        sendPhotoPlace {
            var shouldUpload = false
            photoPlacesLock.withLock {
                if (repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@withLock
                rawPhotoPlaces = rawPhotoPlaces.filterNot { it.photo_id == photoId }
                val rawCopy = rawPhotoPlaces
                val serialized = withContext(Dispatchers.Default) { json.encodeToString(placeRowsSer, rawCopy) }
                runCatching { repoRef.setMetaString("photoPlaces", serialized) }
                shouldUpload = true
            }
            if (!shouldUpload || repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@sendPhotoPlace
            val ok = runCatching { apiClient.removePhotoPlace(photoId) }.isSuccess
            if (!ok) {
                photoPlacesLock.withLock {
                    if (repo !== repoRef || photoPlaceOpGen[photoId] != opGen) return@withLock
                    val curRaw = runCatching { repoRef.metaString("photoPlacesPending") }.getOrNull()
                    val cur = curRaw?.let { withContext(Dispatchers.Default) { runCatching { json.decodeFromString(pendingPlacesSer, it) }.getOrNull() } } ?: emptyList()
                    val next = cur.filterNot { it.photoId == photoId } + PendingPhotoPlace(photoId, vaultId, null, true)
                    val encodedNext = withContext(Dispatchers.Default) { json.encodeToString(pendingPlacesSer, next) }
                    runCatching { repoRef.setMetaString("photoPlacesPending", encodedNext) }
                }
            }
        }
        if (!quiet) say("Location removed")
    }

    // Photo vision

    private val visionRowsSer = kotlinx.serialization.builtins.ListSerializer(PhotoVisionRow.serializer())

    /** Shows `rows` of spaces that allow photo OCR, each embedding decoded once, off the main thread. The rows kept. */
    private suspend fun applyPhotoVision(rows: Collection<PhotoVisionRow>): List<PhotoVisionRow> {
        val from = repo
        val hidden = vaults.filter { !it.allowsPhotoOcr }.mapTo(HashSet()) { it.id }
        val had = photoVision
        val vectors = photoVisionVectors
        val next = HashMap<String, PhotoVisionRow>()
        val vecs = HashMap<String, ByteArray>()
        withContext(Dispatchers.Default) {
            for (r in rows) {
                if (r.vault_id in hidden) continue
                next[r.photo_id] = r
                val known = if (had[r.photo_id]?.updated_at == r.updated_at) vectors[r.photo_id] else null
                (known ?: dev.notesapp.core.PhotoVision.decodeEmbedding(r.embedding))?.let { vecs[r.photo_id] = it }
            }
        }
        // Another account was opened meanwhile.
        if (repo !== from || account == null) return emptyList()
        if (next != photoVision) photoVision = next
        photoVisionVectors = vecs
        return next.values.toList()
    }

    private suspend fun keepPhotoVision(to: Repository, rows: Collection<PhotoVisionRow>) {
        to.setMetaString("photoVision", withContext(Dispatchers.Default) { json.encodeToString(visionRowsSer, rows.toList()) })
    }

    private suspend fun loadPhotoVisionCache() {
        val raw = runCatching { repo.metaString("photoVision") }.getOrNull()
        val cached = withContext(Dispatchers.Default) { raw?.let { runCatching { json.decodeFromString(visionRowsSer, it) }.getOrNull() } } ?: emptyList()
        applyPhotoVision(cached)
    }

    /**
     * Asks only for what changed, and for everything when that doesn't add up to what the server has: one deleted, or a
     * space joined or left.
     */
    suspend fun syncPhotoVision() {
        // A scan's are kept as it goes, and fetched with the rest once it's done.
        if (account == null || visionProgress.running) return
        val apiClient = api
        val repoRef = repo
        val known = runCatching { repoRef.metaString("photoVisionVersion") }.getOrNull()
        val since = photoVision.values.maxOfOrNull { it.updated_at } ?: 0L
        var got = runCatching { apiClient.listPhotoVision(since, known) }.getOrNull() ?: return
        val items = got.items ?: return
        if (repo !== repoRef) return
        var merged = (if (since > 0) photoVision else emptyMap()) + items.associateBy { it.photo_id }
        if (since > 0 && merged.size != got.count) {
            got = runCatching { apiClient.listPhotoVision() }.getOrNull() ?: return
            merged = (got.items ?: return).associateBy { it.photo_id }
            if (repo !== repoRef) return
        }
        val rows = applyPhotoVision(merged.values)
        if (repo !== repoRef || account == null) return
        // The rows first: a version kept without them would never ask for them.
        runCatching {
            keepPhotoVision(repoRef, rows)
            repoRef.setMetaString("photoVisionVersion", got.version ?: "")
        }
    }

    /**
     * Shows to search, and keeps, what was read in photos: while many are scanned, every few seconds, as each time costs
     * the whole index.
     */
    private suspend fun takeVision(rows: MutableList<PhotoVisionRow>, to: Repository) {
        // Another account was opened meanwhile: these aren't its.
        if (rows.isEmpty() || repo !== to || account == null) return
        photoVision = photoVision + rows.associateBy { it.photo_id }
        photoVisionVectors = photoVisionVectors + rows.mapNotNull { r -> dev.notesapp.core.PhotoVision.decodeEmbedding(r.embedding)?.let { r.photo_id to it } }
        rows.clear()
        runCatching { keepPhotoVision(to, photoVision.values) }
    }

    suspend fun scanPhotoVision(photoId: String, vaultId: String, data: ByteArray, force: Boolean = false): String? {
        val target = vault(vaultId) ?: return "Space not found."
        if (!target.allowsPhotoOcr) {
            return if (target.isEncrypted) "Photos in encrypted spaces aren't scanned." else "Photo search & OCR is turned off for this space."
        }
        if (!force && photoId in photoVision) return null
        val from = repo
        val prepared = withContext(Dispatchers.Default) { Attachments.prepareVision(data) } ?: data
        return when (val res = api.analyzePhotoVision(photoId, vaultId, prepared, "image/jpeg", force)) {
            is VisionAnalyzeResult.Ok -> {
                takeVision(mutableListOf(res.row), from)
                null
            }
            is VisionAnalyzeResult.Limited -> res.message
            is VisionAnalyzeResult.Unavailable -> res.message
            is VisionAnalyzeResult.Encrypted -> res.message
            is VisionAnalyzeResult.Error -> res.message
        }
    }

    fun enqueuePhotoVision(photoId: String, vaultId: String, data: ByteArray) {
        if (!Settings.photoSearch || vault(vaultId)?.allowsPhotoOcr != true || photoId in photoVision) return
        scope.launch { scanPhotoVision(photoId, vaultId, data, force = false) }
    }

    data class EligibleVisionMedia(val id: String, val displayId: String, val vaultId: String)

    fun eligibleVisionMedia(): List<EligibleVisionMedia> {
        val allowed = vaults.filter { it.allowsPhotoOcr && !it.isWithheld && it.canPost }.mapTo(HashSet()) { it.id }
        val seen = HashSet<String>()
        val out = mutableListOf<EligibleVisionMedia>()
        for (card in index.live) {
            if (card.type == dev.notesapp.core.CardType.tag || card.vaultId !in allowed) continue
            for (page in listOf(card.content) + card.morePages) {
                for (m in Doc.media(page)) {
                    if (!seen.add(m.id)) continue
                    val displayId = when (m) {
                        is Doc.Media.Photo -> PhotoMeta.displayPhotoId(m.id, PhotoMeta.mediaFactsIn(card, m.id))
                        is Doc.Media.Video -> m.file.poster ?: ""
                    }
                    if (displayId.isEmpty()) continue
                    out.add(EligibleVisionMedia(m.id, displayId, card.vaultId))
                }
            }
        }
        return out
    }

    fun stopVisionScan() {
        visionStopRequested = true
    }

    fun backfillPhotoVision() {
        if (visionProgress.running) return
        val missing = eligibleVisionMedia().filter { it.id !in photoVision }
        if (missing.isEmpty()) return
        visionStopRequested = false
        visionProgress = VisionScanProgress(running = true, done = 0, total = missing.size)
        scope.launch {
            var done = 0
            val read = mutableListOf<PhotoVisionRow>()
            var lastFlushedNs = System.nanoTime()
            val from = repo
            for (item in missing) {
                if (repo !== from) return@launch
                if (visionStopRequested || account == null) break
                if (item.id in photoVision) {
                    done++
                    visionProgress = visionProgress.copy(done = done)
                    continue
                }
                val raw = Attachments.data(item.displayId, this@AppModel)
                if (raw != null) {
                    val prepared = withContext(Dispatchers.Default) { Attachments.prepareVision(raw) } ?: raw
                    when (val res = api.analyzePhotoVision(item.id, item.vaultId, prepared, "image/jpeg", false)) {
                        is VisionAnalyzeResult.Ok -> {
                            read.add(res.row)
                            if (System.nanoTime() - lastFlushedNs > VISION_FLUSH_INTERVAL_NS) {
                                takeVision(read, from)
                                lastFlushedNs = System.nanoTime()
                            }
                        }
                        is VisionAnalyzeResult.Limited -> {
                            takeVision(read, from)
                            visionProgress = VisionScanProgress(running = false, done = done, total = missing.size, limited = true)
                            return@launch
                        }
                        is VisionAnalyzeResult.Unavailable -> {
                            takeVision(read, from)
                            visionProgress = VisionScanProgress(running = false, done = done, total = missing.size, unavailable = true)
                            return@launch
                        }
                        else -> Unit
                    }
                }
                done++
                visionProgress = visionProgress.copy(done = done)
            }
            takeVision(read, from)
            visionProgress = visionProgress.copy(running = false)
        }
    }

    /**
     * Photos like what's searched for, whose words go to the server: only with Search inside photos on, and never while a
     * space that doesn't allow photo OCR is open among those searched (`vaultId`, or all).
     */
    suspend fun searchSemanticPhotos(query: String, vaultId: String? = null): Set<String> {
        val locked = lockedVaults
        if (!Settings.photoSearch || vaults.any { (vaultId == null || it.id == vaultId) && !it.allowsPhotoOcr && it.id !in locked }) return emptySet()
        val clean = query.trim().lowercase(java.util.Locale.ROOT)
        if (clean.length < 2 || photoVisionVectors.isEmpty()) return emptySet()
        val qVec = if (visionQueryCache.containsKey(clean)) {
            visionQueryCache[clean]
        } else {
            val decoded = dev.notesapp.core.PhotoVision.decodeEmbedding(api.embedPhotoQuery(clean))
            if (visionQueryCache.size >= 80) visionQueryCache.remove(visionQueryCache.keys.first())
            visionQueryCache[clean] = decoded
            decoded
        }
        if (qVec == null) return emptySet()
        return dev.notesapp.core.PhotoVision.semanticMatches(qVec, photoVisionVectors).keys
    }

    /** Periodic fallback sync while the app is foregrounded (live SSE handles real-time updates). */
    fun syncPeriodically() = scope.launch {
        while (isActive) {
            if (account != null && liveActiveState) {
                // Not waited for: a long upload doesn't hold up syncing.
                launch { Attachments.upload(this@AppModel) }
                launch { syncFeedReads() }
                Drafts.sync()
                AttachmentKeeper.sweep(this@AppModel)
                syncPhotoPlaces()
                syncPhotoVision()
                Translations.syncFromServer(this@AppModel)
                Translations.upgradeDeviceFallbacksIfNeeded(this@AppModel)
            }
            delay(300_000L)
            if (account != null && liveActiveState) {
                sync?.sync()
                autoArchiveIfDue()
                pruneExpiredDisappearingIfDue()
                if (index.live.any { it.viewOnce }) {
                    runCatching { ViewOnceState.refresh(api) }
                }
            }
        }
    }
}
