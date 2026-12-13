package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.security.MessageDigest
import java.text.Collator
import java.text.Normalizer
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.math.max
import kotlin.math.roundToInt

/** One chat from a Telegram Desktop JSON export (`result.json`). */
data class TelegramChat(
    val id: String,
    val name: String,
    val type: String,
    val messages: List<JsonObject>,
    val folder: String = "",
)

data class TelegramExport(
    val chats: List<TelegramChat>,
    val me: String? = null,
)

data class TelegramSender(val id: String, val name: String, val messages: Int)

data class TelegramMedia(
    val kind: String, // "photo" | "video" | "voice" | "audio" | "file"
    val path: String,
    val name: String,
    val mime: String? = null,
    val duration: Double? = null,
    val look: String? = null, // "round" | "gif" | "sticker"
    val animation: String? = null,
    val emoji: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val thumb: String? = null,
)

data class TelegramMessage(
    val id: Long,
    val at: Long,
    val author: CardAuthor,
    val content: List<JsonObject>,
    val media: TelegramMedia? = null,
    val missing: String? = null,
    val replyTo: Long? = null,
    val forwardedFrom: String? = null,
    val editedAt: Long? = null,
    val location: CardLocation? = null,
    val reactions: Map<String, List<String>>? = null,
    val service: Boolean = false,
    val call: CallInfo? = null,
    val pins: Long? = null,
    val album: Long? = null,
)

data class TelegramChatSummary(
    val messages: Int,
    val media: Int,
    val from: Long? = null,
    val to: Long? = null,
)

/** Per-device link state for a Telegram chat (kept in local account meta, matching web's `spaceLink.ts`). */
@Serializable
data class TelegramLocalLink(
    val chatId: String,
    val vaultId: String,
    val mode: String = "all", // "all" | "scroll"
    val complete: Boolean = false,
    val me: String? = null,
    val accessHash: Long? = null,
    val peerType: String? = null, // "user" | "chat" | "channel"
    val oldestId: Long? = null,
    val newestId: Long? = null,
    val since: Long = 0L,
    val chatType: String? = null,
)

enum class TelegramChatKind(val label: String) {
    All("All"),
    Chats("Chats"),
    Groups("Groups"),
    PublicGroups("Public groups"),
    Channels("Channels"),
    Bots("Bots"),
}

data class TelegramKindTab(val kind: TelegramChatKind, val label: String, val count: Int)

/**
 * Telegram Desktop JSON export parser & chat search/sorting ported from `src/domain/telegramImport.ts` and
 * `src/domain/chatSearch.ts`. Produces identical deterministic `telegramCardId` UUIDs to the web app.
 */
object TelegramImport {
    const val SEARCH_FROM = 6
    const val LINKED_META_KEY = "telegram:linked"
    const val SCROLL_PAGE = 50
    private const val COMING_NOTE = "in Telegram"

    private val BRING_IN_TYPES = setOf(
        "personal_chat",
        "saved_messages",
        "private_group",
        "private_supergroup",
        "public_supergroup",
    )

    private val MIME = mapOf(
        "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "webp" to "image/webp",
        "gif" to "image/gif", "heic" to "image/heic",
        "mp4" to "video/mp4", "mov" to "video/quicktime", "webm" to "video/webm", "mkv" to "video/x-matroska",
        "ogg" to "audio/ogg", "oga" to "audio/ogg", "opus" to "audio/ogg", "mp3" to "audio/mpeg",
        "m4a" to "audio/mp4", "wav" to "audio/wav", "flac" to "audio/flac",
        "pdf" to "application/pdf", "zip" to "application/zip", "txt" to "text/plain",
    )

    private val URL_SCHEME = Regex("""^[a-z][a-z0-9+.-]*:""", RegexOption.IGNORE_CASE)
    private val COMBINING = Regex("""\p{Mn}+""")
    private val SPACES = Regex("""\s+""")

    private fun fold(s: String): String =
        Normalizer.normalize(s, Normalizer.Form.NFD).replace(COMBINING, "").lowercase()

    fun chatMatches(name: String, query: String): Boolean {
        val words = fold(query).split(SPACES).filter { it.isNotEmpty() }
        if (words.isEmpty()) return true
        val folded = fold(name)
        return words.all { it in folded }
    }

    fun chatKind(type: String): TelegramChatKind = when (type) {
        "private_group", "private_supergroup" -> TelegramChatKind.Groups
        "public_supergroup" -> TelegramChatKind.PublicGroups
        "public_channel", "private_channel" -> TelegramChatKind.Channels
        "bot_chat" -> TelegramChatKind.Bots
        else -> TelegramChatKind.Chats
    }

    fun chatKindTabs(types: List<String>): List<TelegramKindTab> {
        val counts = LinkedHashMap<TelegramChatKind, Int>()
        for (t in types) {
            val k = chatKind(t)
            counts[k] = (counts[k] ?: 0) + 1
        }
        if (counts.size < 2) return emptyList()
        return TelegramChatKind.entries
            .filter { it == TelegramChatKind.All || it in counts }
            .map { k -> TelegramKindTab(k, k.label, if (k == TelegramChatKind.All) types.size else counts[k] ?: 0) }
    }

    fun <T> sortChats(chats: List<T>, byName: Boolean, name: (T) -> String, latest: (T) -> Long): List<T> {
        val collator = Collator.getInstance().apply { strength = Collator.PRIMARY }
        return chats.sortedWith { a, b ->
            val primary = if (byName) collator.compare(name(a), name(b)) else latest(b).compareTo(latest(a))
            if (primary != 0) primary else collator.compare(name(a), name(b))
        }
    }

    fun canBringIn(type: String): Boolean = type in BRING_IN_TYPES

    private fun num(e: JsonElement?): Double? = e.double ?: e.long?.toDouble() ?: e.str?.trim()?.toDoubleOrNull()?.takeIf { it.isFinite() }
    private fun numLong(e: JsonElement?): Long? = e.long ?: e.str?.trim()?.toLongOrNull() ?: e.double?.takeIf { it.isFinite() }?.toLong()
    private fun nonEmpty(e: JsonElement?): String? = e.str?.takeIf { it.isNotEmpty() }
    private fun extOf(path: String): String = path.substringAfterLast('.', "").lowercase()
    private fun baseName(path: String): String = path.substringAfterLast('/')
    private fun isLeftOut(path: String?): Boolean = path != null && path.startsWith("(") && path.endsWith(")")
    fun mimeOf(path: String, given: String? = null): String = given?.takeIf { it.isNotEmpty() } ?: MIME[extOf(path)] ?: "application/octet-stream"

    /** Parses a `result.json` string into a `TelegramExport`, or null if it isn't a Telegram export. */
    fun readExport(jsonText: String, folder: String = ""): TelegramExport? {
        val root = parseJson(jsonText) as? JsonObject ?: return null
        fun parseChat(raw: JsonElement): TelegramChat? {
            val o = raw as? JsonObject ?: return null
            val msgs = o["messages"].arr?.filterIsInstance<JsonObject>() ?: return null
            val idEl = o["id"] ?: return null
            val id = idEl.str ?: idEl.long?.toString() ?: return null
            val type = nonEmpty(o["type"]) ?: "personal_chat"
            val name = nonEmpty(o["name"]) ?: if (type == "saved_messages") "Saved Messages" else "Telegram chat"
            return TelegramChat(id, name, type, msgs, folder)
        }

        parseChat(root)?.let { return TelegramExport(listOf(it)) }
        val lists = buildList {
            root["chats"]["list"].arr?.let(::addAll)
            root["left_chats"]["list"].arr?.let(::addAll)
        }
        if (root["chats"] !is JsonObject && lists.isEmpty()) return null
        val meId = numLong(root["personal_information"]["user_id"])
        val chats = lists.mapNotNull(::parseChat).filter { it.messages.isNotEmpty() }
        return TelegramExport(chats, meId?.let { "user$it" })
    }

    /** Joins several exports together, deduplicating chats and messages by ID (newest export wins). */
    fun joinExports(exports: List<TelegramExport>): TelegramExport {
        class Acc(var base: TelegramChat, var byId: LinkedHashMap<Long, Pair<JsonObject, String>>? = null)
        val chats = LinkedHashMap<String, Acc>()
        for (ex in exports) {
            for (c in ex.chats) {
                val acc = chats[c.id]
                if (acc == null) {
                    chats[c.id] = Acc(c)
                    continue
                }
                val byId = acc.byId ?: LinkedHashMap<Long, Pair<JsonObject, String>>().also { map ->
                    for (m in acc.base.messages) {
                        val mid = numLong(m["id"]) ?: continue
                        map[mid] = m to (nonEmpty(m["__folder"]) ?: acc.base.folder)
                    }
                    acc.byId = map
                }
                for (m in c.messages) {
                    val mid = numLong(m["id"]) ?: continue
                    byId[mid] = m to c.folder
                }
                acc.base = acc.base.copy(name = c.name)
            }
        }
        val out = chats.values.map { acc ->
            val byId = acc.byId ?: return@map acc.base
            val merged = byId.entries.sortedBy { it.key }.map { (_, pair) ->
                val (m, f) = pair
                if (f == acc.base.folder) m else m.with("__folder", j(f))
            }
            acc.base.copy(messages = merged)
        }
        return TelegramExport(out, exports.firstNotNullOfOrNull { it.me })
    }

    fun sendersOf(chat: TelegramChat): List<TelegramSender> {
        val by = LinkedHashMap<String, Pair<String, Int>>()
        for (m in chat.messages) {
            val id = nonEmpty(m["from_id"]) ?: nonEmpty(m["actor_id"]) ?: continue
            val name = nonEmpty(m["from"]) ?: nonEmpty(m["actor"]) ?: "Deleted Account"
            val prev = by[id]
            val inc = if (m["type"].str == "message") 1 else 0
            by[id] = (prev?.first ?: name) to ((prev?.second ?: 0) + inc)
        }
        return by.entries
            .filter { it.value.second > 0 }
            .map { TelegramSender(it.key, it.value.first, it.value.second) }
            .sortedByDescending { it.messages }
    }

    fun guessMe(chat: TelegramChat, known: String? = null): String? {
        val senders = sendersOf(chat)
        if (known != null && senders.any { it.id == known }) return known
        if (chat.type == "saved_messages" && senders.size == 1) return senders[0].id
        if (chat.type == "personal_chat" && senders.size == 2) return senders.firstOrNull { it.name != chat.name }?.id
        return null
    }

    private fun shapeOf(m: JsonObject): Triple<Int?, Int?, String?> {
        val w = numLong(m["width"])?.toInt()?.takeIf { it > 0 }
        val h = numLong(m["height"])?.toInt()?.takeIf { it > 0 }
        val thumb = nonEmpty(m["thumb_data"])?.takeIf { it.startsWith("data:image/jpeg;base64,") }
        val hasShape = w != null && h != null
        return Triple(w.takeIf { hasShape }, h.takeIf { hasShape }, thumb)
    }

    private fun stickerOf(m: JsonObject, file: String, name: String): TelegramMedia? {
        val thumb = nonEmpty(m["thumbnail"])
        val still = thumb?.takeUnless(::isLeftOut)
        val emoji = nonEmpty(m["sticker_emoji"])
        if (!isLeftOut(file) && (nonEmpty(m["mime_type"]) == StickerFile.MIME || extOf(file) == "tgs")) {
            return TelegramMedia(
                kind = "photo",
                path = still ?: "",
                name = name,
                mime = if (still != null) mimeOf(still) else "image/webp",
                look = "sticker",
                animation = file,
                emoji = emoji,
            )
        }
        if (isLeftOut(file) && still != null) {
            return TelegramMedia(kind = "photo", path = still, name = name, mime = mimeOf(still), look = "sticker", emoji = emoji)
        }
        return null
    }

    private fun mediaOf(m: JsonObject): Pair<TelegramMedia?, String?> {
        val photo = nonEmpty(m["photo"])
        if (photo != null) {
            if (isLeftOut(photo)) return null to "Photo"
            val (w, h, thumb) = shapeOf(m)
            return TelegramMedia("photo", photo, baseName(photo), mimeOf(photo), width = w, height = h, thumb = thumb) to null
        }
        val file = nonEmpty(m["file"]) ?: return null to null
        val name = nonEmpty(m["file_name"]) ?: baseName(file)
        val mediaType = nonEmpty(m["media_type"])
        if (mediaType == "sticker") {
            stickerOf(m, file, name)?.let { return it to null }
        }
        if (isLeftOut(file)) return null to if (mediaType == "sticker") null else name.ifEmpty { "File" }
        val mime = mimeOf(file, nonEmpty(m["mime_type"]))
        val duration = num(m["duration_seconds"])?.takeIf { it > 0 }
        val kind = when (mediaType) {
            "voice_message" -> "voice"
            "audio_file" -> "audio"
            "video_message", "video_file", "animation" -> "video"
            "sticker" -> when {
                mime.startsWith("image/") -> "photo"
                mime.startsWith("video/") -> "video"
                else -> null
            }
            else -> "file"
        } ?: return null to null
        val look = when (mediaType) {
            "video_message" -> "round"
            "animation" -> "gif"
            "sticker" -> "sticker"
            else -> null
        }
        val (w, h, thumb) = if (kind == "video") shapeOf(m) else Triple(null, null, null)
        return TelegramMedia(kind, file, name, mime, duration, look, width = w, height = h, thumb = thumb) to null
    }

    private fun marksOf(e: JsonObject): List<JsonObject> {
        val types = e["types"].arr
        if (types != null) {
            return types.flatMap { t ->
                val one = e.with("type", t).with("types", null)
                marksOf(one)
            }
        }
        val text = e["text"].str ?: ""
        return when (e["type"].str) {
            "bold" -> listOf(jobj("type" to j("bold")))
            "italic" -> listOf(jobj("type" to j("italic")))
            "underline" -> listOf(jobj("type" to j("underline")))
            "strikethrough" -> listOf(jobj("type" to j("strike")))
            "code" -> listOf(jobj("type" to j("code")))
            "spoiler" -> listOf(jobj("type" to j("hidden")))
            "text_link" -> nonEmpty(e["href"])?.let { listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(it)))) } ?: emptyList()
            "link" -> {
                val href = if (URL_SCHEME.containsMatchIn(text)) text else "https://$text"
                listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j(href))))
            }
            "email" -> listOf(jobj("type" to j("link"), "attrs" to jobj("href" to j("mailto:$text"))))
            else -> emptyList()
        }
    }

    private fun paragraph(content: List<JsonObject>): JsonObject =
        if (content.isNotEmpty()) jobj("type" to j("paragraph"), "content" to jarr(content)) else jobj("type" to j("paragraph"))

    private fun lines(text: String): List<JsonObject> =
        text.split('\n').map { l -> paragraph(if (l.isNotEmpty()) listOf(jobj("type" to j("text"), "text" to j(l))) else emptyList()) }

    private fun textBlocks(text: JsonElement?, entities: JsonElement? = null): List<JsonObject> {
        val textStr = text.str
        val parts: List<JsonObject> = when {
            entities is JsonArray && entities.isNotEmpty() -> entities.filterIsInstance<JsonObject>()
            textStr != null -> listOf(jobj("type" to j("plain"), "text" to j(textStr)))
            text is JsonArray -> text.mapNotNull { p -> p.str?.let { jobj("type" to j("plain"), "text" to j(it)) } ?: (p as? JsonObject) }
            else -> emptyList()
        }
        val blocks = mutableListOf<JsonObject>()
        var line = mutableListOf<JsonObject>()
        var open = false
        var afterBlock = false
        fun endLine() {
            blocks.add(paragraph(line))
            line = mutableListOf()
            open = false
        }
        for (e in parts) {
            var t = e["text"].str ?: ""
            val kind = e["type"].str
            if (kind == "pre" || kind == "blockquote") {
                if (open && line.isNotEmpty()) endLine()
                line = mutableListOf()
                open = false
                if (kind == "pre") {
                    val lang = nonEmpty(e["language"])
                    var node = jobj("type" to j("codeBlock"), "attrs" to jobj("language" to (lang?.let(::j) ?: JsonNull)))
                    if (t.isNotEmpty()) node = node.with("content", jarr(listOf(jobj("type" to j("text"), "text" to j(t)))))
                    blocks.add(node)
                } else {
                    blocks.add(jobj("type" to j("blockquote"), "content" to jarr(lines(t))))
                }
                afterBlock = true
                continue
            }
            if (afterBlock && t.startsWith("\n")) t = t.substring(1)
            afterBlock = false
            val marks = marksOf(e)
            t.split('\n').forEachIndexed { idx, piece ->
                if (idx > 0) endLine()
                open = true
                if (piece.isNotEmpty()) {
                    var node = jobj("type" to j("text"), "text" to j(piece))
                    if (marks.isNotEmpty()) node = node.with("marks", jarr(marks))
                    line.add(node)
                }
            }
        }
        if (open && (line.isNotEmpty() || blocks.isNotEmpty())) endLine()
        while (blocks.isNotEmpty() && blocks.last()["type"].str == "paragraph" && blocks.last()["content"].arr.isNullOrEmpty()) {
            blocks.removeAt(blocks.lastIndex)
        }
        return blocks
    }

    private fun extrasOf(m: JsonObject): Pair<List<JsonObject>, CardLocation?> {
        val out = mutableListOf<JsonObject>()
        var location: CardLocation? = null
        (m["poll"] as? JsonObject)?.let { poll ->
            val qNodes = textBlocks(poll["question"]).flatMap { it["content"].arr?.filterIsInstance<JsonObject>().orEmpty() }
            out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("📊 "))) + qNodes))
            for (a in poll["answers"].arr?.filterIsInstance<JsonObject>().orEmpty()) {
                val wNodes = textBlocks(a["text"]).flatMap { it["content"].arr?.filterIsInstance<JsonObject>().orEmpty() }
                val votes = numLong(a["voters"]) ?: 0L
                val tally = jobj("type" to j("text"), "text" to j(" — $votes ${if (votes == 1L) "vote" else "votes"}"))
                out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("• "))) + wNodes + tally))
            }
            if (poll["closed"].bool == true) out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("Poll closed")))))
        }
        (m["contact_information"] as? JsonObject)?.let { c ->
            val who = listOfNotNull(nonEmpty(c["first_name"]), nonEmpty(c["last_name"])).joinToString(" ")
            val detail = listOfNotNull(who.takeIf { it.isNotEmpty() }, nonEmpty(c["phone_number"])).joinToString(", ").ifEmpty { "Contact" }
            out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("👤 $detail")))))
        }
        (m["location_information"] as? JsonObject)?.let { loc ->
            val lat = num(loc["latitude"])
            val lng = num(loc["longitude"])
            val label = listOfNotNull(nonEmpty(m["place_name"]), nonEmpty(m["address"])).joinToString(", ").takeIf { it.isNotEmpty() }
            if (lat != null && lng != null) location = CardLocation(lat, lng, label)
            val fallback = if ((numLong(m["live_location_period_seconds"]) ?: 0L) > 0) "Live location" else "Location"
            out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("📍 ${label ?: fallback}")))))
        }
        nonEmpty(m["game_title"])?.let { out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("🎮 $it"))))) }
        (m["invoice_information"] as? JsonObject)?.let { inv ->
            nonEmpty(inv["title"])?.let { out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("🧾 $it"))))) }
        }
        (m["todo_list"] as? JsonObject)?.let { tl ->
            val tNodes = textBlocks(tl["title"]).flatMap { it["content"].arr?.filterIsInstance<JsonObject>().orEmpty() }
            out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("☑️ "))) + tNodes))
            for (a in tl["answers"].arr?.filterIsInstance<JsonObject>().orEmpty()) {
                val wNodes = textBlocks(a["text"]).flatMap { it["content"].arr?.filterIsInstance<JsonObject>().orEmpty() }
                out.add(paragraph(listOf(jobj("type" to j("text"), "text" to j("• "))) + wNodes))
            }
        }
        return out to location
    }

    private fun joinNames(v: JsonElement?): String {
        val list = v.arr?.map { nonEmpty(it) ?: "Deleted Account" }.orEmpty()
        return when {
            list.isEmpty() -> "someone"
            list.size == 1 -> list[0]
            else -> "${list.dropLast(1).joinToString(", ")} and ${list.last()}"
        }
    }

    private fun ttlText(seconds: Long): String {
        fun count(n: Long, unit: String) = "$n $unit${if (n == 1L) "" else "s"}"
        val days = (seconds / 86_400.0).roundToInt().toLong()
        if (days >= 365) return count((days / 365.0).roundToInt().toLong(), "year")
        if (days >= 28) return count((days / 30.0).roundToInt().toLong(), "month")
        if (days >= 7 && days % 7 == 0L) return count(days / 7, "week")
        if (days >= 1) return count(days, "day")
        return count(max(1L, (seconds / 3600.0).roundToInt().toLong()), "hour")
    }

    private fun serviceLine(m: JsonObject, actor: String): String? {
        val title = nonEmpty(m["title"])
        return when (m["action"].str) {
            "create_group" -> "$actor created the group" + (title?.let { " “$it”" } ?: "")
            "create_channel" -> "Channel created" + (title?.let { ": “$it”" } ?: "")
            "edit_group_title" -> "$actor changed the group name to “${title ?: ""}”"
            "edit_group_photo" -> "$actor changed the group photo"
            "delete_group_photo" -> "$actor removed the group photo"
            "invite_members" -> "$actor added ${joinNames(m["members"])}"
            "remove_members" -> {
                val who = joinNames(m["members"])
                if (who == actor) "$actor left the group" else "$actor removed $who"
            }
            "join_group_by_link" -> "$actor joined the group via invite link"
            "join_group_by_request" -> "$actor was accepted into the group"
            "pin_message" -> "$actor pinned a message"
            "joined_telegram" -> "$actor joined Telegram"
            "take_screenshot" -> "$actor took a screenshot"
            "group_call" -> "$actor started a video chat"
            "topic_created" -> "$actor created the topic “${title ?: ""}”"
            "topic_edit" -> if (title != null) "$actor changed the topic name to “$title”" else "$actor changed the topic"
            "migrate_to_supergroup", "migrate_from_group" -> "The group was upgraded to a supergroup"
            "clear_history" -> "History was cleared"
            "set_messages_ttl" -> {
                val period = numLong(m["period"]) ?: numLong(m["period_seconds"]) ?: 0L
                if (period > 0) "$actor set messages to delete automatically after ${ttlText(period)}" else "$actor turned off deleting messages automatically"
            }
            "invite_to_group_call" -> "$actor invited ${joinNames(m["members"])} to the video chat"
            "group_call_scheduled" -> "$actor scheduled a video chat"
            "set_chat_wallpaper", "set_same_chat_wallpaper" -> "$actor changed the chat wallpaper"
            "suggest_profile_photo" -> "$actor suggested a new profile photo"
            "send_premium_gift", "send_star_gift", "gift_code_prize" -> "🎁 $actor sent a gift"
            "boost_apply" -> "$actor boosted the group"
            "custom_action" -> nonEmpty(m["information_text"])
            "edit_chat_theme" -> nonEmpty(m["emoticon"])?.let { "$actor changed the chat theme to $it" } ?: "$actor changed the chat theme"
            "phone_call" -> {
                val seconds = numLong(m["duration_seconds"]) ?: 0L
                when (m["discard_reason"].str) {
                    "missed" -> "📞 Missed call from $actor"
                    "busy" -> "📞 Declined call"
                    else -> if (seconds <= 0) {
                        "📞 Cancelled call from $actor"
                    } else {
                        "📞 Call from $actor, ${if (seconds < 60) "$seconds s" else "${(seconds / 60.0).roundToInt()} min"}"
                    }
                }
            }
            null -> nonEmpty(m["information_text"])
            else -> null
        }
    }

    /** Structured call metadata for Telegram phone calls and group video chats, matching Web's `callOfService`. */
    private fun callOfService(m: JsonObject): CallInfo? {
        return when (m["action"].str) {
            "phone_call" -> {
                val seconds = (numLong(m["duration_seconds"]) ?: 0L).toInt()
                val video = m["video"].bool == true || m["is_video"].bool == true
                val outcome = when (m["discard_reason"].str) {
                    "missed" -> "missed"
                    "busy" -> "declined"
                    else -> if (seconds > 0) "answered" else "cancelled"
                }
                CallInfo(kind = if (video) "video" else "voice", outcome = outcome, duration = seconds.takeIf { it > 0 })
            }
            "group_call" -> {
                val seconds = (numLong(m["duration"]) ?: numLong(m["duration_seconds"]) ?: 0L).toInt()
                CallInfo(kind = "video", outcome = if (seconds > 0) "answered" else "started", group = true, duration = seconds.takeIf { it > 0 })
            }
            else -> null
        }
    }

    private fun parseDateMs(m: JsonObject): Long? {
        numLong(m["date_unixtime"])?.takeIf { it > 0L }?.let { return it * 1000L }
        val raw = nonEmpty(m["date"]) ?: return null
        return runCatching { Instant.parse(raw).toEpochMilli() }.getOrNull()
            ?: runCatching { LocalDateTime.parse(raw).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli() }.getOrNull()
    }

    fun messages(chat: TelegramChat, me: String?, account: CardAuthor): List<TelegramMessage> {
        fun who(id: String?, name: String?): CardAuthor =
            if (id != null && id == me) account else CardAuthor("telegram:${id ?: "unknown"}", name ?: "Deleted Account")

        val out = mutableListOf<TelegramMessage>()
        val sorted = chat.messages.sortedBy { numLong(it["id"]) ?: 0L }
        var prevSecond = Long.MIN_VALUE
        var within = 0L

        for (m in sorted) {
            val id = numLong(m["id"]) ?: continue
            val sent = parseDateMs(m) ?: continue
            within = if (sent == prevSecond) minOf(within + 1L, 999L) else 0L
            prevSecond = sent
            val at = sent + within
            val folder = nonEmpty(m["__folder"]) ?: chat.folder

            if (m["type"].str == "service") {
                val actorId = nonEmpty(m["actor_id"])
                val author = who(actorId, nonEmpty(m["actor"]))
                val line = serviceLine(m, if (actorId != null && actorId == me) "You" else author.name) ?: continue
                val call = callOfService(m)
                val pins = if (m["action"].str == "pin_message") numLong(m["message_id"]) else null
                out.add(TelegramMessage(id, at, author, lines(line), service = call == null, call = call, pins = pins))
                continue
            }
            if (m["type"].str != "message") continue
            val author = who(nonEmpty(m["from_id"]), nonEmpty(m["from"]))
            val (rawMedia, missing) = mediaOf(m)
            val (extraBlocks, loc) = extrasOf(m)
            var content = textBlocks(m["text"], m["text_entities"]) + extraBlocks
            if (rawMedia == null && content.isEmpty() && m["media_type"].str == "sticker") {
                content = lines(nonEmpty(m["sticker_emoji"]) ?: "Sticker")
            }
            if (rawMedia == null && missing == null && content.isEmpty()) continue

            val reactions = LinkedHashMap<String, List<String>>()
            for (r in m["reactions"].arr?.filterIsInstance<JsonObject>().orEmpty()) {
                val emoji = nonEmpty(r["emoji"]) ?: "⭐".takeIf { r["type"].str == "paid" } ?: continue
                val by = r["recent"].arr?.filterIsInstance<JsonObject>().orEmpty()
                    .map { p -> who(nonEmpty(p["from_id"]), nonEmpty(p["from"])).id }
                    .toMutableList()
                val count = max((numLong(r["count"]) ?: by.size.toLong()).toInt(), by.size)
                for (i in by.size until count) by.add("telegram:someone-$i")
                if (by.isNotEmpty()) reactions[emoji] = reactions[emoji].orEmpty() + by
            }

            val edited = numLong(m["edited_unixtime"])?.takeIf { it > 0L }?.let { it * 1000L }
            val forwarded = nonEmpty(m["forwarded_from"]) ?: nonEmpty(m["saved_from"])
            val replyTo = if (nonEmpty(m["reply_to_peer_id"]) == null) numLong(m["reply_to_message_id"]) else null
            val media = rawMedia?.let { md ->
                md.copy(
                    path = if (md.path.isNotEmpty() && folder.isNotEmpty()) "$folder/${md.path}" else md.path,
                    animation = md.animation?.let { a -> if (folder.isNotEmpty()) "$folder/$a" else a },
                )
            }
            out.add(
                TelegramMessage(
                    id = id,
                    at = at,
                    author = author,
                    content = content,
                    media = media,
                    missing = missing,
                    replyTo = replyTo,
                    forwardedFrom = forwarded,
                    editedAt = edited,
                    location = loc,
                    reactions = reactions.takeIf { it.isNotEmpty() },
                ),
            )
        }

        // Keep only the latest pin action per pinned message ID.
        val keptPins = HashSet<Long>()
        for (i in out.indices.reversed()) {
            val pins = out[i].pins ?: continue
            if (!keptPins.add(pins)) out[i] = out[i].copy(pins = null)
        }

        // Group consecutive photo/video messages from the same sender in the same second into albums.
        var start = 0
        while (start < out.size) {
            val first = out[start]
            val fm = first.media
            if (fm == null || (fm.kind != "photo" && fm.kind != "video") || fm.look != null) {
                start++
                continue
            }
            var end = start + 1
            while (end < out.size) {
                val cur = out[end]
                val cm = cur.media
                if (cm != null && (cm.kind == "photo" || cm.kind == "video") && cm.look == null &&
                    cur.author.id == first.author.id &&
                    cur.at / 1000L == first.at / 1000L &&
                    (cur.forwardedFrom == null) == (first.forwardedFrom == null)
                ) {
                    end++
                } else break
            }
            if (end - start > 1) {
                for (k in start until end) out[k] = out[k].copy(album = first.id)
            }
            start = end
        }
        return out
    }

    fun chatSummary(chat: TelegramChat): TelegramChatSummary {
        var messages = 0
        var media = 0
        var from: Long? = null
        var to: Long? = null
        for (m in chat.messages) {
            if (m["type"].str != "message") continue
            messages++
            if (mediaOf(m).first != null) media++
            val at = parseDateMs(m) ?: continue
            from = if (from == null) at else minOf(from, at)
            to = if (to == null) at else maxOf(to, at)
        }
        return TelegramChatSummary(messages, media, from, to)
    }

    /** What a reply shows of the message it answers: its first words, else what it holds. */
    fun previewOf(m: TelegramMessage): String {
        val words = m.content.flatMap { b ->
            val t = b["type"].str
            if (t == "paragraph" || t == "codeBlock") listOf(b)
            else b["content"].arr?.filterIsInstance<JsonObject>().orEmpty()
        }.joinToString(" ") { b ->
            b["content"].arr?.mapNotNull { it["text"].str }?.joinToString("") ?: ""
        }.trim()
        if (words.isNotEmpty()) return words.take(120)
        when (m.media?.look) {
            "sticker" -> return "Sticker"
            "round" -> return "Video message"
            "gif" -> return "GIF"
        }
        return when (m.media?.kind) {
            "photo" -> "Photo"
            "video" -> "Video"
            "voice" -> "Voice message"
            "audio" -> m.media.name.ifEmpty { "Audio" }
            "file" -> m.media.name.ifEmpty { "File" }
            else -> "Message"
        }
    }

    /** What an entry shows in place of its photo or file until it's brought in from Telegram. */
    fun standIn(m: TelegramMessage): String? {
        val media = m.media ?: return null
        if (!media.emoji.isNullOrEmpty()) return media.emoji
        return "📎 ${previewOf(m.copy(content = emptyList()))} ($COMING_NOTE)"
    }

    /** Shape + tiny JPEG preview for a photo/video still coming from Telegram. */
    fun comingOf(media: TelegramMedia?): TelegramComing? {
        if (media == null || (media.kind != "photo" && media.kind != "video") || media.look == "sticker") return null
        val hasSize = media.width != null && media.height != null && media.width > 0 && media.height > 0
        return TelegramComing(
            kind = media.kind,
            look = media.look,
            width = if (hasSize) media.width else null,
            height = if (hasSize) media.height else null,
            thumb = media.thumb,
        )
    }

    /** Deterministic UUID matching web's `telegramCardId` byte-for-byte. */
    fun cardId(vaultId: String, chatId: String, messageId: Long): String {
        val hash = MessageDigest.getInstance("SHA-256").digest("$vaultId|telegram|$chatId|$messageId".toByteArray(Charsets.UTF_8))
        hash[6] = ((hash[6].toInt() and 0x0f) or 0x80).toByte()
        hash[8] = ((hash[8].toInt() and 0x3f) or 0x80).toByte()
        val hex = hash.copyOf(16).joinToString("") { "%02x".format(it) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20, 32)}"
    }

    /** Deterministic attachment ID matching Web (`tgatt-<20 hex>`) so simultaneous handoff uploads deduplicate on the server. */
    fun attachmentId(vaultId: String, chatId: String, messageId: Long): String {
        val hash = MessageDigest.getInstance("SHA-256").digest("$vaultId|telegram-att|$chatId|$messageId".toByteArray(Charsets.UTF_8))
        val hex = hash.copyOf(10).joinToString("") { "%02x".format(it) }
        return "tgatt-$hex"
    }
}
