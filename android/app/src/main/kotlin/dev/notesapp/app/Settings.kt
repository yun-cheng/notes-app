package dev.notesapp.app

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.notesapp.core.FeedReadOutbox
import dev.notesapp.core.FolderTab
import dev.notesapp.core.j
import dev.notesapp.core.json
import dev.notesapp.core.long
import dev.notesapp.core.parseJson
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonObject

/** Settings kept on this device only, as the web app keeps them in the browser: how previews show and how Copy copies. */
object Settings {
    private var prefs: SharedPreferences? = null

    fun init(context: Context) {
        val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE).also { this.prefs = it }
        copyStyle = prefs.getString("copyStyle", null) ?: "rich"
        pasteStyle = prefs.getString("pasteStyle", null) ?: "rich"
        photoStyle = prefs.getString("photoStyle", null) ?: "thumbs"
        linkStyle = prefs.getString("linkStyle", null) ?: "card"
        railYears = prefs.getString("railYears", null) ?: "entries"
        theme = prefs.getString("theme", null) ?: "system"
        textSize = prefs.getString("textSize", null) ?: "default"
        weekStart = prefs.getString("weekStart", null) ?: "auto"
        lockAfter = prefs.getString("lockAfter", null) ?: "5"
        addPlace = prefs.getString("addPlace", null) ?: "off"
        placeChoices = prefs.getString("placeChoices", null)?.let { raw ->
            runCatching { json.decodeFromString<Map<String, String>>(raw) }.getOrNull()
        } ?: emptyMap()
        voiceVolume = prefs.getFloat("voiceVolume", 1f)
        voiceMuted = prefs.getBoolean("voiceMuted", false)
        sidebarTab = prefs.getString("sidebarTab", null) ?: ""
        sidebarHidden = prefs.getBoolean("sidebarHidden", false)
        chatFolder = prefs.getString("chatFolder", null) ?: FolderTab.ALL
        mapLook = prefs.getString("mapLook", null) ?: "auto"
        mapPins = prefs.getBoolean("mapPins", true)
        // Clear of the date rail: below it on a wide screen, at the other edge on a phone, as the web's.
        val wide = context.resources.configuration.screenWidthDp >= 840
        feedbackLeft = prefs.getBoolean("feedbackLeft", !wide)
        feedbackY = prefs.getFloat("feedbackY", if (wide) 0.94f else 0.62f)
        // Hidden until turned on, as on Web and Apple. The key stays the same so anyone who chose to show it keeps it.
        feedbackOff = prefs.getBoolean("feedbackOff", true)
        privacyTiersNoteSeen = prefs.getBoolean("privacyTiersNoteSeen", false)
        photoStacks = prefs.getBoolean("photoStacks", true)
        // Off until turned on, under a key of its own: before 2026-12-08 it was on without saying what it sent.
        photoSearch = prefs.getBoolean("photoScan", false)
        telemetryEnabled = prefs.getBoolean("telemetryEnabled", true)
        unstackedPhotoStacks = prefs.getStringSet("unstackedPhotoStacks", null)?.toSet() ?: emptySet()
        photoStackTopPicks = prefs.getString("photoStackTopPicks", null)?.let { raw ->
            runCatching { json.decodeFromString<Map<String, String>>(raw) }.getOrNull()
        } ?: emptyMap()
    }

    /**
     * The folder picked above the list of spaces, as the web keeps it: besides narrowing the list, it keeps the views
     * across spaces (Today, a tag, the calendar, Photos, Search) to its spaces (`AppModel.scoped`).
     */
    var chatFolder by mutableStateOf(FolderTab.ALL)
        private set

    fun chatFolderAs(id: String) {
        chatFolder = id
        val key = if (activeAccountId.isNotBlank()) "chatFolder:$activeAccountId" else "chatFolder"
        save(key, id)
    }

    /** The space last open on this device, by account, for the journal to open at on a wide screen (`AppModel.homeSpace`). */
    fun lastSpace(accountId: String): String? = prefs?.getString("lastSpace:$accountId", null)

    fun lastSpaceAs(accountId: String, id: String) { if (lastSpace(accountId) != id) save("lastSpace:$accountId", id) }

    /** Which feed posts the account has read, and when (`FeedReads`). */
    fun feedReadTimes(accountId: String): Map<String, Long> {
        if (accountId.isBlank()) return emptyMap()
        val saved = prefs?.getString("feedReadTimes:$accountId", null)
        if (saved != null) {
            return (parseJson(saved) as? JsonObject).orEmpty()
                .mapNotNull { (id, at) -> at.long?.let { id to it } }.toMap()
        }
        // Kept by earlier versions without their times: numbered in order, so older than any real time.
        val ordered = prefs?.getString("readFeedIdsOrdered:$accountId", null)?.split('\n')?.filter { it.isNotEmpty() }
            ?: prefs?.getStringSet("readFeedIds:$accountId", null)?.toList()
            ?: return emptyMap()
        return ordered.withIndex().associate { (i, id) -> id to i + 1L }
    }

    fun saveFeedReadTimes(accountId: String, times: Map<String, Long>) {
        if (accountId.isBlank()) return
        val saved = JsonObject(times.mapValues { j(it.value) })
        prefs?.edit()
            ?.putString("feedReadTimes:$accountId", saved.toString())
            ?.remove("readFeedIdsOrdered:$accountId")
            ?.remove("readFeedIds:$accountId")
            ?.apply()
    }

    /** What's read or marked unread here and still to be sent to the account's other devices. */
    fun feedReadOutbox(accountId: String): FeedReadOutbox {
        val saved = prefs?.getString("feedReadOutbox:$accountId", null) ?: return FeedReadOutbox()
        return runCatching { json.decodeFromString(FeedReadOutbox.serializer(), saved) }.getOrDefault(FeedReadOutbox())
    }

    fun saveFeedReadOutbox(accountId: String, outbox: FeedReadOutbox) {
        if (accountId.isBlank()) return
        save("feedReadOutbox:$accountId", json.encodeToString(FeedReadOutbox.serializer(), outbox))
    }

    /** Clears all account-scoped preferences when an account is signed out and wiped. */
    fun clearAccount(accountId: String) {
        if (accountId.isBlank()) return
        prefs?.edit()
            ?.remove("lastSpace:$accountId")
            ?.remove("feedReadTimes:$accountId")
            ?.remove("feedReadOutbox:$accountId")
            ?.remove("readFeedIdsOrdered:$accountId")
            ?.remove("readFeedIds:$accountId")
            ?.remove("features:$accountId")
            ?.remove("chatFolder:$accountId")
            ?.remove("placeChoices:$accountId")
            ?.remove("unstackedPhotoStacks:$accountId")
            ?.remove("photoStackTopPicks:$accountId")
            ?.apply()
    }

    private var activeAccountId: String = ""

    /** Switches account-scoped UI preferences (`chatFolder`, `placeChoices`, photo stack picks) so they never leak across accounts. */
    fun bindAccount(accountId: String) {
        activeAccountId = accountId
        if (accountId.isBlank()) {
            chatFolder = FolderTab.ALL
            placeChoices = emptyMap()
            unstackedPhotoStacks = emptySet()
            photoStackTopPicks = emptyMap()
            return
        }
        val p = prefs ?: return
        chatFolder = p.getString("chatFolder:$accountId", null) ?: FolderTab.ALL
        placeChoices = p.getString("placeChoices:$accountId", null)?.let { raw ->
            runCatching { json.decodeFromString<Map<String, String>>(raw) }.getOrNull()
        } ?: emptyMap()
        unstackedPhotoStacks = p.getStringSet("unstackedPhotoStacks:$accountId", null)?.toSet() ?: emptySet()
        photoStackTopPicks = p.getString("photoStackTopPicks:$accountId", null)?.let { raw ->
            runCatching { json.decodeFromString<Map<String, String>>(raw) }.getOrNull()
        } ?: emptyMap()
    }

    /** Active bottom tab in the sidebar (`vaults`, `views`, `account`, or empty for default). */
    var sidebarTab by mutableStateOf("")
        private set

    fun sidebarTabAs(v: String) { sidebarTab = v; save("sidebarTab", v) }

    /** Whether a wide screen's sidebar is hidden on this device. */
    var sidebarHidden by mutableStateOf(false)
        private set

    fun sidebarHiddenAs(hidden: Boolean) { sidebarHidden = hidden; prefs?.edit()?.putBoolean("sidebarHidden", hidden)?.apply() }

    /** Where the feedback button sits: at which edge, how far down (0 to 1), or not at all. */
    var feedbackLeft by mutableStateOf(true)
        private set
    var feedbackY by mutableStateOf(0.62f)
        private set
    // Hidden by default on every platform; see `init`.
    var feedbackOff by mutableStateOf(true)
        private set

    fun feedbackAt(left: Boolean, y: Float) {
        feedbackLeft = left
        feedbackY = y.coerceIn(0.08f, 0.94f)
        prefs?.edit()?.putBoolean("feedbackLeft", left)?.putFloat("feedbackY", feedbackY)?.apply()
    }
    fun feedbackOffAs(off: Boolean) { feedbackOff = off; prefs?.edit()?.putBoolean("feedbackOff", off)?.apply() }

    /** Whether the one-time note that Screen-Locked spaces now keep Cloud translation and Photo search was dismissed. */
    var privacyTiersNoteSeen by mutableStateOf(false)
        private set

    fun privacyTiersNoteSeenNow() { privacyTiersNoteSeen = true; prefs?.edit()?.putBoolean("privacyTiersNoteSeen", true)?.apply() }

    private fun save(key: String, value: String) { prefs?.edit()?.putString(key, value)?.apply() }

    /** `rich` copies formatted HTML with Markdown fallback; `markdown` pastes back whole; `plain` is just the words. */
    var copyStyle by mutableStateOf("rich")
        private set
    /** `rich` keeps formatting, `markdown` reads as Markdown, `plain` drops formatting. */
    var pasteStyle by mutableStateOf("rich")
        private set
    /** `large`, `thumbs`, or `off` for a count. */
    var photoStyle by mutableStateOf("thumbs")
        private set
    /** `card`, `compact` or `off`. */
    var linkStyle by mutableStateOf("card")
        private set
    /** How the rail spaces its years: `entries`, an equal share for each item, or `near`, more for the years nearer the one being read. */
    var railYears by mutableStateOf("entries")
        private set
    /** `system`, `light` or `dark`. */
    var theme by mutableStateOf("system")
        private set
    /** `small`, `default` or `large`, for entries' text in the journal and an open entry. */
    var textSize by mutableStateOf("default")
        private set
    val entryScale: Float
        get() = when (textSize) {
            "small" -> 0.9f
            "large" -> 1.15f
            else -> 1f
        }
    /** `auto`, `sunday` or `monday`, for the calendar and date picker. */
    var weekStart by mutableStateOf("auto")
        private set
    /** `1`, `5`, `15` minutes or `leave` (only on leaving the app). */
    var lockAfter by mutableStateOf("5")
        private set
    /** Default for auto-attaching location to new entries on this device (`off` or `on`). */
    var addPlace by mutableStateOf("off")
        private set
    /** Per-space overrides for auto-location (`vaultId -> "on" | "off"`). */
    var placeChoices by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    fun addPlaceAs(v: String) { addPlace = v; save("addPlace", v) }

    fun setPlaceChoice(vaultId: String, choice: String?) {
        val next = placeChoices.toMutableMap()
        if (choice == "on" || choice == "off") next[vaultId] = choice else next.remove(vaultId)
        placeChoices = next
        val key = if (activeAccountId.isNotBlank()) "placeChoices:$activeAccountId" else "placeChoices"
        save(key, json.encodeToString(MapSerializer(String.serializer(), String.serializer()), next))
    }

    fun shouldAddPlace(vaultId: String?): Boolean {
        if (vaultId != null) placeChoices[vaultId]?.let { return it == "on" }
        return addPlace == "on"
    }

    /** The volume all voice messages play at, 0 to 1, and whether they're muted, as the web keeps them. */
    var voiceVolume by mutableStateOf(1f)
        private set
    var voiceMuted by mutableStateOf(false)
        private set

    fun setVoice(volume: Float, muted: Boolean) {
        voiceVolume = volume.coerceIn(0f, 1f)
        voiceMuted = muted
        prefs?.edit()?.putFloat("voiceVolume", voiceVolume)?.putBoolean("voiceMuted", muted)?.apply()
    }

    /** How maps look (`MapLook`), and whether the Map shows pins over its heat map. */
    var mapLook by mutableStateOf("auto")
        private set
    var mapPins by mutableStateOf(true)
        private set

    fun mapLookAs(v: String) { mapLook = v; save("mapLook", v) }
    fun mapPinsAs(on: Boolean) { mapPins = on; prefs?.edit()?.putBoolean("mapPins", on)?.apply() }

    fun copyAs(v: String) { copyStyle = v; save("copyStyle", v) }
    fun pasteAs(v: String) { pasteStyle = v; save("pasteStyle", v) }
    fun photosAs(v: String) { photoStyle = v; save("photoStyle", v) }
    fun linksAs(v: String) { linkStyle = v; save("linkStyle", v) }
    fun railYearsAs(v: String) { railYears = v; save("railYears", v) }
    fun themeAs(v: String) { theme = v; save("theme", v) }
    fun textSizeAs(v: String) { textSize = v; save("textSize", v) }
    fun weekStartAs(v: String) { weekStart = v; save("weekStart", v) }
    fun lockAfterAs(v: String) { lockAfter = v; save("lockAfter", v) }

    var photoStacks by mutableStateOf(true)
        private set
    var photoSearch by mutableStateOf(false)
        private set
    /** Whether anonymous usage counts and scrubbed crash reports are shared on this device. */
    var telemetryEnabled by mutableStateOf(true)
        private set
    var unstackedPhotoStacks by mutableStateOf<Set<String>>(emptySet())
        private set
    var photoStackTopPicks by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    fun photoStacksAs(on: Boolean) {
        photoStacks = on
        prefs?.edit()?.putBoolean("photoStacks", on)?.apply()
    }

    fun photoSearchAs(on: Boolean) {
        photoSearch = on
        prefs?.edit()?.putBoolean("photoScan", on)?.apply()
    }

    fun telemetryEnabledAs(on: Boolean) {
        telemetryEnabled = on
        prefs?.edit()?.putBoolean("telemetryEnabled", on)?.apply()
    }

    private val featureJson = kotlinx.serialization.json.Json { ignoreUnknownKeys = true; coerceInputValues = true }

    fun loadFeaturesCache(accountId: String): dev.notesapp.core.UserFeaturesState {
        val raw = prefs?.getString("features:$accountId", null) ?: return dev.notesapp.core.FeatureFlags.defaultState()
        return runCatching { featureJson.decodeFromString(dev.notesapp.core.UserFeaturesState.serializer(), raw) }
            .getOrDefault(dev.notesapp.core.FeatureFlags.defaultState())
    }

    fun saveFeaturesCache(accountId: String, state: dev.notesapp.core.UserFeaturesState) {
        runCatching {
            val encoded = featureJson.encodeToString(dev.notesapp.core.UserFeaturesState.serializer(), state)
            prefs?.edit()?.putString("features:$accountId", encoded)?.apply()
        }
    }

    fun clearFeaturesCache(accountId: String) {
        prefs?.edit()?.remove("features:$accountId")?.apply()
    }

    fun unstackPhotoStack(key: String) {
        unstackedPhotoStacks = unstackedPhotoStacks + key
        val prefKey = if (activeAccountId.isNotBlank()) "unstackedPhotoStacks:$activeAccountId" else "unstackedPhotoStacks"
        prefs?.edit()?.putStringSet(prefKey, unstackedPhotoStacks)?.apply()
    }

    fun setPhotoStackTopPick(key: String, photoId: String) {
        val next = photoStackTopPicks.toMutableMap()
        next[key] = photoId
        photoStackTopPicks = next
        val prefKey = if (activeAccountId.isNotBlank()) "photoStackTopPicks:$activeAccountId" else "photoStackTopPicks"
        save(prefKey, json.encodeToString(MapSerializer(String.serializer(), String.serializer()), next))
    }
}
