package dev.notesapp.core

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

/** The stored and synced shape of a card. `payload` is opaque to the server: JSON, or `e1:` ciphertext. */
@Serializable
data class CardRecord(
    val id: String,
    val vault_id: String,
    val updated_at: Long,
    val deleted: Boolean,
    val seq: Long,
    val payload: String,
    val expires_at: Long? = null,
    val silent: Boolean? = null,
)

/** Link from a space to a Telegram chat (imported or live). */
@Serializable
data class TelegramSpaceLink(
    val chat: String,
    val me: String? = null,
    val saved: Boolean? = null,
    val personal: Boolean? = null,
)

/** Link from a space to an imported WhatsApp chat. */
@Serializable
data class WhatsAppSpaceLink(
    val chat: String,
    val me: String? = null,
    val personal: Boolean? = null,
)

/** Reader settings for a Feed-Linked Space (`enabled`, `defaultMode`, `summaryLang`, retention, soft-mute mufflers, `calmMode`, sensitive boards, Dcard sync prefs). Preserves unknown JSON keys on round-trip. */
@Serializable(with = SpaceFeedSettingsSerializer::class)
data class SpaceFeedSettings(
    val enabled: Boolean? = null,
    val defaultMode: String? = null, // "for-you" | "latest"
    val summaryLang: String? = null, // "" / null = inherit account/auto, "auto" = match post, or BCP-47 tag
    val retentionDays: Int? = null,
    val mutedKeywords: List<String>? = null,
    val mutedAuthors: List<String>? = null,
    val calmMode: Boolean? = null,
    val sensitiveSources: List<String>? = null,
    val dcardBoards: List<String>? = null,
    val dcardPostsPerBoard: Int? = null,
    val dcardAutoSyncMinutes: Int? = null,
    val dcardHotPrefetchLimit: Int? = null,
    val extra: Map<String, JsonElement> = emptyMap(),
) {
    fun normalized(): SpaceFeedSettings? {
        val en = enabled?.takeIf { it }
        val mode = defaultMode?.takeIf { it == "latest" }
        val sLang = canonicalFeedLang(summaryLang).takeIf { it.isNotEmpty() }
        val ret = retentionDays?.takeIf { it in 1..365 }
        val kw = mutedKeywords?.let { normalizeMuteList(it, stripLeadingAt = false) }?.takeIf { it.isNotEmpty() }
        val au = mutedAuthors?.let { normalizeMuteList(it, stripLeadingAt = true) }?.takeIf { it.isNotEmpty() }
        val calm = calmMode?.takeIf { it }
        val sensitive = normalizeSensitiveSources(sensitiveSources)
        val boards = dcardBoards?.mapNotNull(DcardParser::normalizeDcardForumAlias)?.distinct()?.take(DcardParser.MAX_BOARDS)?.takeIf { it.isNotEmpty() }
        val perBoard = dcardPostsPerBoard?.takeIf { it in 5..40 && it != 20 }
        val autoSync = dcardAutoSyncMinutes?.takeIf { it == 30 || it == 60 || it == 180 }
        val hotPrefetch = dcardHotPrefetchLimit?.takeIf { it == 10 || it == 30 }
        val keptExtra = extra.filterKeys { it !in KNOWN_KEYS }
        return if (
            en == null && mode == null && sLang == null && ret == null && kw == null && au == null &&
            calm == null && sensitive == null && boards == null && perBoard == null && autoSync == null &&
            hotPrefetch == null && keptExtra.isEmpty()
        ) null
        else SpaceFeedSettings(en, mode, sLang, ret, kw, au, calm, sensitive, boards, perBoard, autoSync, hotPrefetch, keptExtra)
    }

    companion object {
        const val MAX_MUTES = 50
        const val MAX_MUTE_LEN = 64
        const val MAX_SENSITIVE_SOURCES = 50
        const val FEED_SUMMARY_LANG_AUTO = "auto"

        private val BCP47_LANG_RE = Regex("^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$")

        internal val KNOWN_KEYS = setOf(
            "enabled",
            "defaultMode",
            "summaryLang",
            "retentionDays",
            "mutedKeywords",
            "mutedAuthors",
            "calmMode",
            "sensitiveSources",
            "dcardBoards",
            "dcardPostsPerBoard",
            "dcardAutoSyncMinutes",
            "dcardHotPrefetchLimit",
        )

        /** 20 summary languages matching Web's `TRANSLATE_LANGUAGES`. */
        val FEED_AI_SUMMARY_LANGUAGES: List<Pair<String, String>> = listOf(
            "en" to "English",
            "zh-Hans" to "简体中文",
            "zh-Hant" to "繁體中文",
            "ja" to "日本語",
            "ko" to "한국어",
            "es" to "Español",
            "fr" to "Français",
            "de" to "Deutsch",
            "pt" to "Português",
            "ru" to "Русский",
            "it" to "Italiano",
            "ar" to "العربية",
            "hi" to "हिन्दी",
            "vi" to "Tiếng Việt",
            "th" to "ไทย",
            "id" to "Bahasa Indonesia",
            "tr" to "Türkçe",
            "nl" to "Nederlands",
            "pl" to "Polski",
            "uk" to "Українська",
        )

        fun feedLanguageLabel(code: String?): String {
            val norm = canonicalFeedLang(code)
            if (norm.isEmpty()) return ""
            if (norm == FEED_SUMMARY_LANG_AUTO) return "Match each post's language"
            return FEED_AI_SUMMARY_LANGUAGES.firstOrNull { it.first.equals(norm, ignoreCase = true) }?.second ?: norm
        }

        /**
         * Canonicalizes a Feed AI summary language tag matching Web's `canonicalFeedLang`:
         * - Blank / invalid → `""`
         * - `"auto"` (case-insensitive) → `"auto"`
         * - `zh` with `hant`/`tw`/`hk`/`mo` → `"zh-Hant"`; other `zh*` → `"zh-Hans"`
         * - Any other valid BCP-47 tag → lowercase primary subtag (e.g. `"en-US"` → `"en"`).
         */
        fun canonicalFeedLang(raw: String?): String {
            val trimmed = raw?.trim()?.replace('_', '-') ?: return ""
            if (trimmed.isEmpty() || trimmed.length > 35) return ""
            if (trimmed.equals(FEED_SUMMARY_LANG_AUTO, ignoreCase = true)) return FEED_SUMMARY_LANG_AUTO
            val parts = trimmed.split('-').filter { it.isNotEmpty() }
            if (parts.isEmpty()) return ""
            val primary = parts[0].lowercase()
            val normalized = (listOf(primary) + parts.drop(1)).joinToString("-")
            if (!BCP47_LANG_RE.matches(normalized)) return ""
            if (primary == "zh") {
                val subtags = parts.drop(1).map { it.lowercase() }
                val isTrad = subtags.any { it == "hant" || it == "tw" || it == "hk" || it == "mo" }
                return if (isTrad) "zh-Hant" else "zh-Hans"
            }
            return primary
        }

        val RETENTION_OPTIONS: List<Pair<Int, String>> = listOf(
            0 to "Keep forever",
            7 to "After 7 days",
            14 to "After 14 days",
            30 to "After 30 days",
            90 to "After 90 days",
        )

        fun normalizeMuteList(rawList: List<String>, stripLeadingAt: Boolean = false): List<String> {
            val seen = LinkedHashSet<String>()
            val out = mutableListOf<String>()
            for (item in rawList) {
                var trimmed = item.trim()
                if (stripLeadingAt) trimmed = trimmed.trimStart('@').trim()
                trimmed = trimmed.take(MAX_MUTE_LEN)
                val key = trimmed.lowercase()
                if (trimmed.isNotEmpty() && seen.add(key)) {
                    out.add(trimmed)
                    if (out.size >= MAX_MUTES) break
                }
            }
            return out
        }

        /** Normalizes and deduplicates canonical sensitive source keys (max 50), returning `null` when empty. */
        fun normalizeSensitiveSources(rawList: List<String>?): List<String>? {
            if (rawList.isNullOrEmpty()) return null
            val list = FeedDigest.sanitizeSourceKeyList(rawList, max = MAX_SENSITIVE_SOURCES)
            return list.takeIf { it.isNotEmpty() }
        }

        /**
         * Toggles a normalized source key in or out of `sensitiveSources` (capped at [MAX_SENSITIVE_SOURCES]).
         * When unmarking a board key (e.g. `dcard:sex`) covered by a bare platform wildcard (e.g. `dcard`),
         * expands the wildcard into the remaining known sibling boards on that platform.
         */
        fun toggleSensitiveSource(
            current: List<String>?,
            sourceKey: String,
            allKnownKeys: List<String> = emptyList(),
        ): List<String>? {
            val norm = FeedDigest.normalizeSourceKey(sourceKey)
            val clean = normalizeSensitiveSources(current).orEmpty()
            if (norm.isEmpty()) return clean.takeIf { it.isNotEmpty() }
            val sep = norm.indexOf(':')
            val barePlatform = if (sep > 0) norm.substring(0, sep) else ""
            val hasExact = norm in clean
            val hasBare = barePlatform.isNotEmpty() && barePlatform in clean
            if (hasExact || hasBare) {
                val prefix = "$barePlatform:"
                val known = if (hasBare) FeedDigest.sanitizeSourceKeyList(allKnownKeys, max = MAX_SENSITIVE_SOURCES) else emptyList()
                val expanded = ArrayList<String>(clean.size + known.size)
                for (entry in clean) {
                    if (entry == norm) continue
                    if (hasBare && entry == barePlatform) {
                        for (sibling in known) {
                            if (sibling.startsWith(prefix) && sibling != norm) expanded.add(sibling)
                        }
                    } else {
                        expanded.add(entry)
                    }
                }
                return normalizeSensitiveSources(expanded)
            }
            return (clean + norm).take(MAX_SENSITIVE_SOURCES).takeIf { it.isNotEmpty() }
        }

        /**
         * Returns true when [sourceKey] matches any entry in `settings.sensitiveSources` — either exact normalized key
         * (e.g. `dcard:sex`, `ptt:beauty`) or bare platform (e.g. `dcard` matching `dcard:sex`).
         */
        fun isFeedSourceKeySensitive(sourceKey: String?, settings: SpaceFeedSettings?): Boolean {
            val list = settings?.sensitiveSources
            if (list.isNullOrEmpty()) return false
            val norm = FeedDigest.normalizeSourceKey(sourceKey)
            if (norm.isEmpty()) return false
            val sep = norm.indexOf(':')
            val barePlatform = if (sep > 0) norm.substring(0, sep) else ""
            for (entry in list) {
                val clean = FeedDigest.normalizeSourceKey(entry)
                if (clean.isEmpty()) continue
                if (clean == norm || (barePlatform.isNotEmpty() && clean == barePlatform)) return true
            }
            return false
        }

        /** Returns true only when [sourceKey] is explicitly listed (exact normalized key) in `settings.sensitiveSources`. */
        fun isFeedSourceKeyExactSensitive(sourceKey: String?, settings: SpaceFeedSettings?): Boolean {
            val list = settings?.sensitiveSources
            if (list.isNullOrEmpty()) return false
            val norm = FeedDigest.normalizeSourceKey(sourceKey)
            if (norm.isEmpty()) return false
            return list.any { FeedDigest.normalizeSourceKey(it) == norm }
        }

        /** Returns true when a feed card belongs to a board/source marked sensitive in [settings]. */
        fun isFeedCardSensitive(feed: CardFeedSource?, settings: SpaceFeedSettings?): Boolean {
            if (feed == null || settings?.sensitiveSources.isNullOrEmpty()) return false
            return isFeedSourceKeySensitive(FeedDigest.feedSourceKey(feed), settings)
        }
    }
}

object SpaceFeedSettingsSerializer : KSerializer<SpaceFeedSettings> {
    override val descriptor: SerialDescriptor = JsonObject.serializer().descriptor

    private fun decodeStringList(el: JsonElement?): List<String>? {
        val arr = el?.arr ?: return null
        return arr.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
    }

    override fun deserialize(decoder: Decoder): SpaceFeedSettings {
        val jsonDecoder = decoder as? JsonDecoder
            ?: error("SpaceFeedSettingsSerializer only supports JSON")
        val el = jsonDecoder.decodeJsonElement()
        val obj = el as? JsonObject ?: return SpaceFeedSettings()
        val extra = LinkedHashMap<String, JsonElement>()
        for ((k, v) in obj) {
            if (k !in SpaceFeedSettings.KNOWN_KEYS) extra[k] = v
        }
        return SpaceFeedSettings(
            enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull,
            defaultMode = (obj["defaultMode"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            summaryLang = (obj["summaryLang"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            retentionDays = (obj["retentionDays"] as? JsonPrimitive)?.intOrNull,
            mutedKeywords = decodeStringList(obj["mutedKeywords"]),
            mutedAuthors = decodeStringList(obj["mutedAuthors"]),
            calmMode = (obj["calmMode"] as? JsonPrimitive)?.booleanOrNull,
            sensitiveSources = decodeStringList(obj["sensitiveSources"]),
            dcardBoards = decodeStringList(obj["dcardBoards"]),
            dcardPostsPerBoard = (obj["dcardPostsPerBoard"] as? JsonPrimitive)?.intOrNull,
            dcardAutoSyncMinutes = (obj["dcardAutoSyncMinutes"] as? JsonPrimitive)?.intOrNull,
            dcardHotPrefetchLimit = (obj["dcardHotPrefetchLimit"] as? JsonPrimitive)?.intOrNull,
            extra = extra,
        )
    }

    override fun serialize(encoder: Encoder, value: SpaceFeedSettings) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: error("SpaceFeedSettingsSerializer only supports JSON")
        val map = LinkedHashMap<String, JsonElement>()
        for ((k, v) in value.extra) {
            if (k !in SpaceFeedSettings.KNOWN_KEYS) map[k] = v
        }
        value.enabled?.let { map["enabled"] = JsonPrimitive(it) }
        value.defaultMode?.let { map["defaultMode"] = JsonPrimitive(it) }
        value.summaryLang?.let { map["summaryLang"] = JsonPrimitive(it) }
        value.retentionDays?.let { map["retentionDays"] = JsonPrimitive(it) }
        value.mutedKeywords?.let { map["mutedKeywords"] = jsonEncoder.json.encodeToJsonElement(ListSerializer(String.serializer()), it) }
        value.mutedAuthors?.let { map["mutedAuthors"] = jsonEncoder.json.encodeToJsonElement(ListSerializer(String.serializer()), it) }
        value.calmMode?.let { map["calmMode"] = JsonPrimitive(it) }
        value.sensitiveSources?.let { map["sensitiveSources"] = jsonEncoder.json.encodeToJsonElement(ListSerializer(String.serializer()), it) }
        value.dcardBoards?.let { map["dcardBoards"] = jsonEncoder.json.encodeToJsonElement(ListSerializer(String.serializer()), it) }
        value.dcardPostsPerBoard?.let { map["dcardPostsPerBoard"] = JsonPrimitive(it) }
        value.dcardAutoSyncMinutes?.let { map["dcardAutoSyncMinutes"] = JsonPrimitive(it) }
        value.dcardHotPrefetchLimit?.let { map["dcardHotPrefetchLimit"] = JsonPrimitive(it) }
        jsonEncoder.encodeJsonElement(JsonObject(map))
    }
}

/** Admin-controlled settings for a shared vault / chat room. Preserves unknown JSON keys on round-trip. */
@Serializable(with = VaultChatSettingsSerializer::class)
data class VaultChatSettings(
    val description: String? = null,
    /** Optional custom emoji/icon badge for the space (shown in sidebar and header). */
    val icon: String? = null,
    /** Which layout opens first when opening this space (`null` or `"list"` means List). */
    val defaultLayout: String? = null,
    val onlyAdminsPost: Boolean? = null,
    val onlyAdminsPin: Boolean? = null,
    val slowModeSeconds: Int? = null,
    /** Auto-delete new unpinned entries in this space after N seconds (0 = off). */
    val autoDeleteSeconds: Int? = null,
    /** Days a done todo is left unchanged before it moves to the Archive. */
    val archiveDoneDays: Int? = null,
    /** Whether everyone in a shared space sees where photos were taken. */
    val sharePlaces: Boolean? = null,
    /** Set when this space holds a Telegram chat. */
    val telegram: TelegramSpaceLink? = null,
    /** Set when this space holds an imported WhatsApp chat. */
    val whatsapp: WhatsAppSpaceLink? = null,
    /** Reader settings for a Feed-Linked Space (`calmMode`, retention, soft-mute mufflers). */
    val feed: SpaceFeedSettings? = null,
    val extra: Map<String, JsonElement> = emptyMap(),
) {
    /** Whether any shared-room field (not `archiveDoneDays`/`defaultLayout`) is set. */
    val hasRoomSettings: Boolean
        get() = description != null || onlyAdminsPost == true || onlyAdminsPin == true || (slowModeSeconds ?: 0) > 0

    fun normalized(): VaultChatSettings? {
        val desc = description?.trim()?.take(280)?.takeIf { it.isNotEmpty() }
        val ic = icon?.trim()?.take(16)?.takeIf { it.isNotEmpty() }
        val layout = defaultLayout?.takeIf { it != "list" && it.isNotEmpty() }
        val post = onlyAdminsPost?.takeIf { it }
        val pin = onlyAdminsPin?.takeIf { it }
        val slow = slowModeSeconds?.takeIf { it > 0 }
        val autoDel = autoDeleteSeconds?.takeIf { it > 0 }
        val archive = archiveDoneDays?.takeIf { it > 0 }
        val places = sharePlaces?.takeIf { it }
        val tg = telegram?.takeIf { it.chat.isNotBlank() }
        val wa = whatsapp?.takeIf { it.chat.isNotBlank() }
        val fd = feed?.normalized()
        val keptExtra = extra.filterKeys { it !in KNOWN_KEYS }
        return if (
            desc == null && ic == null && layout == null && post == null && pin == null && slow == null &&
            autoDel == null && archive == null && places == null && tg == null && wa == null && fd == null &&
            keptExtra.isEmpty()
        ) null
        else VaultChatSettings(desc, ic, layout, post, pin, slow, autoDel, archive, places, tg, wa, fd, keptExtra)
    }

    companion object {
        internal val KNOWN_KEYS = setOf(
            "description",
            "icon",
            "defaultLayout",
            "onlyAdminsPost",
            "onlyAdminsPin",
            "slowModeSeconds",
            "autoDeleteSeconds",
            "archiveDoneDays",
            "sharePlaces",
            "telegram",
            "whatsapp",
            "feed",
        )
        val DEFAULT_LAYOUT_OPTIONS = listOf(
            "list" to "List",
            "photos" to "Photos",
            "files" to "Files",
            "map" to "Map",
            "board" to "Board",
            "calendar" to "Calendar",
            "timeline" to "Timeline",
            "links" to "Links",
        )
        val SLOW_MODE_OPTIONS = listOf(
            0 to "Off",
            10 to "10 seconds",
            30 to "30 seconds",
            60 to "1 minute",
            300 to "5 minutes",
            900 to "15 minutes",
            3600 to "1 hour",
        )

        val ARCHIVE_DONE_OPTIONS = listOf(
            0 to "Never",
            1 to "After a day",
            7 to "After a week",
            30 to "After 30 days",
        )

        val AUTO_DELETE_OPTIONS = listOf(
            0 to "Off",
            86_400 to "24 hours",
            604_800 to "7 days",
            2_592_000 to "30 days",
        )

        val DISAPPEAR_OPTIONS = listOf(
            0 to "Off",
            60 to "1 minute",
            300 to "5 minutes",
            3_600 to "1 hour",
            86_400 to "24 hours",
            604_800 to "7 days",
        )

        val LIVE_LOCATION_OPTIONS = listOf(
            15 to "15 minutes",
            60 to "1 hour",
            480 to "8 hours",
        )

        fun archiveDoneLabel(days: Int): String =
            ARCHIVE_DONE_OPTIONS.firstOrNull { it.first == days }?.second ?: "After $days days"

        fun autoDeleteLabel(seconds: Int): String =
            AUTO_DELETE_OPTIONS.firstOrNull { it.first == seconds }?.second ?: formatDuration(seconds)

        fun formatDuration(seconds: Int): String = when {
            seconds >= 86_400 -> "${(seconds + 43_200) / 86_400}d"
            seconds >= 3_600 -> "${(seconds + 1_800) / 3_600}h"
            seconds >= 60 -> "${(seconds + 30) / 60}m"
            else -> "${seconds}s"
        }

        fun formatCountdown(remainingMs: Long): String {
            if (remainingMs <= 0L) return "0s"
            val totalSec = (remainingMs + 999L) / 1000L
            if (totalSec < 60L) return "${totalSec}s"
            val totalMin = (totalSec + 59L) / 60L
            if (totalMin < 60L) return "${totalMin}m"
            val totalHr = (totalMin + 59L) / 60L
            if (totalHr < 48L) return "${totalHr}h"
            return "${(totalHr + 23L) / 24L}d"
        }
    }
}

object VaultChatSettingsSerializer : KSerializer<VaultChatSettings> {
    override val descriptor: SerialDescriptor = JsonObject.serializer().descriptor

    override fun deserialize(decoder: Decoder): VaultChatSettings {
        val jsonDecoder = decoder as? JsonDecoder
            ?: error("VaultChatSettingsSerializer only supports JSON")
        val el = jsonDecoder.decodeJsonElement()
        val obj = el as? JsonObject ?: return VaultChatSettings()
        val extra = LinkedHashMap<String, JsonElement>()
        for ((k, v) in obj) {
            if (k !in VaultChatSettings.KNOWN_KEYS) extra[k] = v
        }
        val tg = obj["telegram"]?.takeIf { it !is JsonNull }?.let {
            runCatching { jsonDecoder.json.decodeFromJsonElement(TelegramSpaceLink.serializer(), it) }.getOrNull()
        }
        val wa = obj["whatsapp"]?.takeIf { it !is JsonNull }?.let {
            runCatching { jsonDecoder.json.decodeFromJsonElement(WhatsAppSpaceLink.serializer(), it) }.getOrNull()
        }
        val fd = obj["feed"]?.takeIf { it !is JsonNull }?.let {
            runCatching { jsonDecoder.json.decodeFromJsonElement(SpaceFeedSettings.serializer(), it) }.getOrNull()
        }
        return VaultChatSettings(
            description = (obj["description"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            icon = (obj["icon"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            defaultLayout = (obj["defaultLayout"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            onlyAdminsPost = (obj["onlyAdminsPost"] as? JsonPrimitive)?.booleanOrNull,
            onlyAdminsPin = (obj["onlyAdminsPin"] as? JsonPrimitive)?.booleanOrNull,
            slowModeSeconds = (obj["slowModeSeconds"] as? JsonPrimitive)?.intOrNull,
            autoDeleteSeconds = (obj["autoDeleteSeconds"] as? JsonPrimitive)?.intOrNull,
            archiveDoneDays = (obj["archiveDoneDays"] as? JsonPrimitive)?.intOrNull,
            sharePlaces = (obj["sharePlaces"] as? JsonPrimitive)?.booleanOrNull,
            telegram = tg,
            whatsapp = wa,
            feed = fd,
            extra = extra,
        )
    }

    override fun serialize(encoder: Encoder, value: VaultChatSettings) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: error("VaultChatSettingsSerializer only supports JSON")
        val map = LinkedHashMap<String, JsonElement>()
        for ((k, v) in value.extra) {
            if (k !in VaultChatSettings.KNOWN_KEYS) map[k] = v
        }
        value.description?.let { map["description"] = JsonPrimitive(it) }
        value.icon?.let { map["icon"] = JsonPrimitive(it) }
        value.defaultLayout?.let { map["defaultLayout"] = JsonPrimitive(it) }
        value.onlyAdminsPost?.let { map["onlyAdminsPost"] = JsonPrimitive(it) }
        value.onlyAdminsPin?.let { map["onlyAdminsPin"] = JsonPrimitive(it) }
        value.slowModeSeconds?.let { map["slowModeSeconds"] = JsonPrimitive(it) }
        value.autoDeleteSeconds?.let { map["autoDeleteSeconds"] = JsonPrimitive(it) }
        value.archiveDoneDays?.let { map["archiveDoneDays"] = JsonPrimitive(it) }
        value.sharePlaces?.let { map["sharePlaces"] = JsonPrimitive(it) }
        value.telegram?.let { map["telegram"] = jsonEncoder.json.encodeToJsonElement(TelegramSpaceLink.serializer(), it) }
        value.whatsapp?.let { map["whatsapp"] = jsonEncoder.json.encodeToJsonElement(WhatsAppSpaceLink.serializer(), it) }
        value.feed?.let { map["feed"] = jsonEncoder.json.encodeToJsonElement(SpaceFeedSettings.serializer(), it) }
        jsonEncoder.encodeJsonElement(JsonObject(map))
    }
}

/** Per-space locked appearance: discreet (default), disguised (custom name/icon/preview), or classic padlock. */
@Serializable
data class LockedDisplay(
    val style: String = "discreet", // "discreet" | "disguise" | "locked"
    val name: String? = null,
    val icon: String? = null,
    val preview: String? = null,
) {
    fun normalized(): LockedDisplay? {
        val cleanStyle = when (style) {
            "discreet", "disguise", "locked" -> style
            else -> "discreet"
        }
        val cleanName = cleanField(name, 60)
        val cleanIcon = cleanField(icon, 16)
        val cleanPreview = cleanField(preview, 80)
        if (cleanStyle == "discreet") return null
        if (cleanStyle == "locked") return LockedDisplay(style = "locked")
        return LockedDisplay(style = "disguise", name = cleanName, icon = cleanIcon, preview = cleanPreview)
    }

    companion object {
        private val CONTROL_CHARS = Regex("[\\u0000-\\u001F\\u007F]+")
        private val WHITESPACE = Regex("\\s+")
        internal fun cleanField(raw: String?, max: Int): String? {
            if (raw == null) return null
            val trimmed = WHITESPACE.replace(CONTROL_CHARS.replace(raw, " "), " ").trim()
            if (trimmed.isEmpty()) return null
            if (trimmed.length <= max) return trimmed
            val end = if (Character.isHighSurrogate(trimmed[max - 1])) max - 1 else max
            return trimmed.substring(0, end).trimEnd().ifEmpty { null }
        }
    }
}

data class ResolvedLockedDisplay(
    val style: String,
    val name: String,
    val icon: String?,
    val preview: String,
    val showLockIcon: Boolean,
)

/** A decrypted card payload uploaded to `/vaults/:id/decrypt-cards` before clearing `vaults.encryption`. */
data class DecryptedCardPayload(
    val id: String,
    val payload: String,
    val updatedAt: Long,
    val seq: Long,
)

/** In a 2-member shared space, the other member's display identity (or anonymous alias) for sidebar/header avatars. */
@Serializable
data class VaultPeer(
    val id: String,
    val name: String,
    val picture: String? = null,
    val anonymous: Boolean? = null,
)

@Serializable
data class Vault(
    val id: String,
    val name: String,
    val owner_id: String,
    val lock: String = "none",
    val ai_access: String = "off",
    val created_at: Long = 0,
    /** PIN verifier: salt, hash and iterations, as the web app makes them. This account's own. */
    val pin: JsonElement? = null,
    val hidden: Boolean = false,
    /** How this private space looks while locked (`discreet`, `disguise`, or `locked`). */
    val locked_display: LockedDisplay? = null,
    val role: String? = null,
    val members: Int? = null,
    /** Set when the vault is end-to-end encrypted: the owner's copy of its key, or a member's (`member`). */
    val encryption: JsonElement? = null,
    /** For the owner of an encrypted vault: how many members wait to be let in. */
    val waiting: Int? = null,
    val members_need_pin: Boolean? = null,
    /** This account hasn't set the PIN the owner asks for, or hasn't been let in: the server sends none of its cards. */
    val withheld: Boolean? = null,
    /** Explicit per-vault override, or null when following the owner's default AI access. */
    val ai_access_override: String? = null,
    /** The owner's timed AI access (`read` or `write`) until `ai_access_until`; sent only to the owner. */
    val ai_temp_access: String? = null,
    /** Epoch ms when `ai_temp_access` ends, or null when there's no session. */
    val ai_access_until: Long? = null,
    /** Owner-controlled toggle for server-side Cloud translation (always false for E2EE). Missing defaults to true. */
    val cloud_translate: Boolean? = null,
    /** Owner-controlled toggle for server-side photo OCR & object search (always false for E2EE). Missing defaults to true. */
    val photo_ocr: Boolean? = null,
    /** This account's notification settings for this vault (mode, throttle, mute, quiet schedule). */
    val notify: VaultNotify? = null,
    /** Admin-controlled room settings (description, broadcast mode, pin restriction, slow mode). */
    val chat: VaultChatSettings? = null,
    /** Epoch ms when this account pinned this vault to the top of its vault list, or null if unpinned. */
    val pinned_at: Long? = null,
    /** Epoch ms when this account archived this whole space out of the main list, or null if active. */
    val archived_at: Long? = null,
    /** When this account joined the space anonymously, the random alias shown to other members. */
    val my_alias: String? = null,
    /** Space-scoped pseudonymous author ID (`anon:<uuid>`) paired with `my_alias`. */
    val my_alias_id: String? = null,
    /** In a 2-member shared space, the other member's display identity for sidebar/header avatars. */
    val peer: VaultPeer? = null,
) {
    val isPrivate get() = lock == "pin"
    val isArchived get() = (archived_at ?: 0L) > 0L
    val isEncrypted get() = !encryption.isNull
    val isOwner get() = (role ?: "owner") == "owner"
    val isAdmin get() = (role ?: "owner").let { it == "owner" || it == "admin" }
    val canPost get() = isAdmin || (role != "viewer" && chat?.onlyAdminsPost != true)
    val canPin get() = canPost && (chat?.onlyAdminsPin != true || isAdmin)
    val isWithheld get() = withheld == true
    val needsMemberPins get() = members_need_pin == true
    val isMemberCopy get() = encryption.obj?.containsKey("member") == true
    val aiAccessSetting get() = ai_access_override ?: "default"
    val privacyTier: PrivacyTier get() = when {
        isEncrypted -> PrivacyTier.Encrypted
        isPrivate -> PrivacyTier.Locked
        else -> PrivacyTier.Standard
    }
    val allowsCloudTranslate: Boolean get() = !isEncrypted && cloud_translate != false
    val allowsPhotoOcr: Boolean get() = !isEncrypted && photo_ocr != false
    /**
     * Whether a feed's posts here may be summarized, voted on and saved. A PIN keeps a space off the screen, not from the
     * server; only encryption does that. What shows while it's locked is up to where it's shown.
     */
    val allowsFeedAi: Boolean get() = !isWithheld && allowsCloudTranslate
    /** Whether a space with feed AI also has no PIN and isn't hidden, so what's made from it may show, and be kept, at any time. */
    val isOpenToFeedAi: Boolean get() = allowsFeedAi && !isPrivate && pin == null && !hidden && !needsMemberPins
    fun isDiary(userId: String) = id == "diary-$userId"
    fun isDefault(userId: String) = id == "vault-$userId"
    fun isReports(userId: String) = id == "reports-$userId"
    /** Resolves how this space should appear when locked vs unlocked. Never leaks a hidden space's real name. */
    fun resolveLockedDisplay(isLocked: Boolean): ResolvedLockedDisplay {
        if (!isLocked) return ResolvedLockedDisplay("discreet", name, chat?.icon, "", false)
        // Hidden spaces stay completely neutral when locked — never show a padlock or custom disguise.
        if (hidden) return ResolvedLockedDisplay("discreet", "Notes", null, "", false)
        val cfg = locked_display?.normalized()
        val style = cfg?.style ?: "discreet"
        if (style == "disguise") {
            return ResolvedLockedDisplay(
                style = "disguise",
                name = cfg?.name ?: name,
                icon = cfg?.icon ?: chat?.icon,
                preview = cfg?.preview ?: "",
                showLockIcon = false,
            )
        }
        if (style == "locked") {
            return ResolvedLockedDisplay(
                style = "locked",
                name = name,
                icon = null,
                preview = "Locked",
                showLockIcon = true,
            )
        }
        return ResolvedLockedDisplay(
            style = "discreet",
            name = name,
            icon = chat?.icon,
            preview = "",
            showLockIcon = false,
        )
    }
    /** Every account's Quick notes, made at sign-in (or by the app, for an account from before it), as the web's. */
    fun isQuickNotes(userId: String) = id == quickNotesId(userId)
    /** The built-in spaces an account comes with (Personal, Quick notes, Diary, Reports), which can't be deleted. */
    fun isBuiltIn(userId: String) =
        id == "vault-$userId" || id == "notes-$userId" || id == "diary-$userId" || id == "reports-$userId"

    /** Whether this space is a Feed-Linked Space (`chat.feed` enabled and not Telegram/WhatsApp), matching Web `isFeedSpace`. */
    val isFeedSpace get() = chat?.feed != null && chat.feed.enabled != false && chat.telegram == null && chat.whatsapp == null

    /** Whether this space is a Telegram Saved Messages feed (down one side, not two). */
    val isSavedMessages get() = chat?.telegram?.let { it.saved == true || it.me == "user${it.chat}" } == true

    /** Whether this space renders as a chat (shared with others, Telegram, or WhatsApp). */
    val isChatSpace get() = (members ?: 1) > 1 || chat?.telegram != null || chat?.whatsapp != null

    /** Whether this chat is with one other person, so sender names are omitted. */
    fun isOneOnOne(others: Int): Boolean {
        if (!isChatSpace || isSavedMessages) return false
        val personal = chat?.telegram?.personal ?: chat?.whatsapp?.personal
        if (personal != null) return personal
        return (members ?: 1) <= 2 && others <= 1
    }

    companion object {
        fun quickNotesId(userId: String) = "notes-$userId"
    }
}

@Serializable
data class Account(val id: String, val email: String, val name: String, val picture: String? = null)

@Serializable
data class SessionInfo(
    val user: Account,
    val vaults: List<Vault>,
    val token: String? = null,
    val features: UserFeaturesState? = null,
)

/** A card shared with this account from outside its vaults. */
@Serializable
data class SharedCard(val card_id: String, val role: String, val shared_by: String)

/** A card shared with everyone in one of this account's vaults: it shows there as well as in its own. */
@Serializable
data class VaultShare(val card_id: String, val vault_id: String)

@Serializable
data class CommentCount(val card_id: String, val open: Int)

/** A user-defined tab grouping specific vaults / chat rooms. */
@Serializable
data class ChatFolder(val id: String, val name: String, val vaultIds: List<String>) {
    companion object {
        const val TELEGRAM_ID = "telegram"
        private const val MAX_FOLDERS = 20
        private const val MAX_FOLDER_SPACES = 200

        /** Adds `vaultId` to the `"Telegram"` folder (creating it last if absent), or null if already in it or full. */
        fun withTelegramFolder(folders: List<ChatFolder>, vaultId: String): List<ChatFolder>? {
            val had = folders.firstOrNull { it.id == TELEGRAM_ID }
            if (had == null) {
                return if (folders.size < MAX_FOLDERS) folders + ChatFolder(TELEGRAM_ID, "Telegram", listOf(vaultId)) else null
            }
            if (vaultId in had.vaultIds || had.vaultIds.size >= MAX_FOLDER_SPACES) return null
            return folders.map { if (it.id == TELEGRAM_ID) it.copy(vaultIds = it.vaultIds + vaultId) else it }
        }
    }
}

/**
 * A tab above the list of spaces: All, Feeds (when any Feed Space exists), Shared, Personal, or one of the account's
 * own folders, as the web's `folderScope.ts` / `chatFolders.ts`. The one picked narrows the list, and the views across
 * spaces (Today, the calendar, Photos).
 */
data class FolderTab(val id: String, val label: String) {
    companion object {
        const val ALL = "all"
        const val FEEDS = "feeds"
        const val SHARED = "shared"
        const val PERSONAL = "personal"
        private val BUILTIN_IDS = setOf(ALL, FEEDS, SHARED, PERSONAL)

        private fun customTabIds(folders: List<ChatFolder>): List<Pair<String, ChatFolder>> {
            val used = HashSet<String>(BUILTIN_IDS)
            return folders.map { f ->
                var candidate = if (f.id in BUILTIN_IDS) "${f.id}-custom" else f.id
                if (!used.add(candidate)) {
                    var n = 2
                    while (!used.add("$candidate-$n")) n++
                    candidate = "$candidate-$n"
                }
                candidate to f
            }
        }

        /** The tabs there are: Feeds when any Feed Space exists; Shared and Personal when some space is shared. */
        fun tabs(shown: List<Vault>, folders: List<ChatFolder>): List<FolderTab> {
            val hasFeeds = shown.any { it.isFeedSpace }
            val hasShared = shown.any { (it.members ?: 1) > 1 }
            val custom = customTabIds(folders).map { (safeId, f) -> FolderTab(safeId, f.name) }
            return buildList {
                add(FolderTab(ALL, "All"))
                if (hasFeeds) add(FolderTab(FEEDS, "Feeds"))
                if (hasShared) {
                    add(FolderTab(SHARED, "Shared"))
                    add(FolderTab(PERSONAL, "Personal"))
                }
                addAll(custom)
            }
        }

        /** The spaces in a folder, in the order given. Personal excludes Feed Spaces while All includes everything. */
        fun spaces(id: String, shown: List<Vault>, folders: List<ChatFolder>): List<Vault> = when (id) {
            FEEDS -> shown.filter { it.isFeedSpace }
            SHARED -> shown.filter { (it.members ?: 1) > 1 }
            PERSONAL -> shown.filter { (it.members ?: 1) <= 1 && !it.isFeedSpace }
            ALL -> shown
            else -> {
                val match = customTabIds(folders).firstOrNull { (safeId, _) -> safeId == id }?.second
                match?.vaultIds?.toSet()?.let { ids -> shown.filter { it.id in ids } } ?: shown
            }
        }
    }
}

@Serializable
data class ChatFoldersResponse(val folders: List<ChatFolder>)

@Serializable
data class SharedResponse(
    val cards: List<SharedCard>,
    val vaults: List<VaultShare>? = null,
    val comments: List<CommentCount>? = null,
    val folders: List<ChatFolder>? = null,
    val notify_default: String? = null,
)

@Serializable
data class PullResponse(val records: List<CardRecord>, val gone: List<String>? = null, val next: Long, val more: Boolean)

sealed class PushResult(open val id: String) {
    data class Ok(override val id: String, val seq: Long) : PushResult(id)
    /** Both sides changed; this device's newer version was saved, replacing `loser`. */
    data class ClientWon(override val id: String, val seq: Long, val loser: CardRecord) : PushResult(id)
    /** Both sides changed; the server's newer version was kept. */
    data class ServerWon(override val id: String, val server: CardRecord) : PushResult(id)
    data class Retry(override val id: String) : PushResult(id)
    data class Refused(override val id: String, val server: CardRecord? = null) : PushResult(id)

    companion object {
        fun from(o: JsonObject): PushResult {
            val id = o["id"].str ?: ""
            return when (o["status"].str) {
                "ok" -> Ok(id, o["seq"].long ?: 0)
                "conflict_client_won" -> ClientWon(id, o["seq"].long ?: 0, json.decodeFromJsonElement(CardRecord.serializer(), o["loser"]!!))
                "conflict_server_won" -> ServerWon(id, json.decodeFromJsonElement(CardRecord.serializer(), o["server"]!!))
                "retry" -> Retry(id)
                else -> {
                    val srv = o["server"]?.let { el ->
                        runCatching { json.decodeFromJsonElement(CardRecord.serializer(), el) }.getOrNull()
                    }
                    Refused(id, srv)
                }
            }
        }
    }
}

const val PUSH_BATCH = 40

/** Done todos due to move to the Archive on their own, by their spaces' `archiveDoneDays` setting, as the web's `autoArchive.ts`. */
object AutoArchive {
    const val DAY_MS = 86_400_000L

    fun doneTodosToArchive(todos: List<Card>, vaults: List<Vault>, locked: Set<String>, now: Long): List<Card> {
        val after = HashMap<String, Long>()
        for (v in vaults) {
            val days = v.chat?.archiveDoneDays ?: 0
            if (days > 0 && v.id !in locked && !v.isWithheld && v.canPost) after[v.id] = days * DAY_MS
        }
        if (after.isEmpty()) return emptyList()
        return todos.filter { t ->
            val wait = after[t.vaultId] ?: return@filter false
            t.type == CardType.todo && t.isDone && !t.archived && !t.viewOnly && now - maxOf(t.updatedAt, t.completedAt ?: 0L) >= wait
        }
    }
}

/**
 * The Feed Spaces with a PIN, or hidden, that are unlocked now, and other people's, whose owner may have a PIN on it that
 * isn't told here. Encrypted ones too: the server uses none of their posts, but only names what was learned while no such
 * space is locked.
 */
fun unlockedPrivateFeeds(vaults: List<Vault>, locked: Set<String>): List<String> =
    vaults.filter { it.isFeedSpace && !it.isWithheld && it.id !in locked && (!it.isOpenToFeedAi || !it.isOwner) }.map { it.id }
