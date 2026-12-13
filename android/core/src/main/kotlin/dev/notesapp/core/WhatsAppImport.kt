package dev.notesapp.core

import kotlinx.serialization.json.JsonElement
import java.security.MessageDigest
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.math.abs

/**
 * WhatsApp chat export parser (iOS & Android `.txt` / `.zip`), matching Web's `whatsappImport.ts` byte-for-byte
 * on deterministic card IDs (`wa-<24 hex>`), Unicode-safe sender IDs, date-order detection, and media classification.
 */
object WhatsAppImport {
    enum class MediaKind { photo, sticker, video, audio, file }

    data class Attachment(val filename: String, val kind: MediaKind)

    data class Message(
        val seq: Int,
        val at: Long,
        val sender: String?,
        val text: String,
        val attachment: Attachment? = null,
        val location: CardLocation? = null,
        val edited: Boolean = false,
        val service: Boolean = false,
    )

    data class Sender(val name: String, val count: Int)

    data class ParsedChat(
        val name: String,
        val chatKey: String,
        val messages: List<Message>,
        val senders: List<Sender>,
        val personal: Boolean,
        val mediaCount: Int,
        val firstAt: Long? = null,
        val lastAt: Long? = null,
    )

    private val DIRECTIONAL = Regex("[\ufeff\u200e\u200f\u202a-\u202e\u2066-\u2069]")
    private val NBSP = Regex("[\u00a0\u202f]")
    private val IOS_LINE = Regex("""^\[(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\]\s*(.*)$""")
    private val ANDROID_LINE = Regex("""^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp]\.?\s?[Mm]\.?))?\s+[-–]\s+(.*)$""")
    private val IOS_ATTACH = Regex("""<attached:\s*([^>]+?)>""", RegexOption.IGNORE_CASE)
    private val ANDROID_ATTACH = Regex("""^([^\n]+\.[a-z0-9]{2,6})\s*\(file attached\)\s*""", RegexOption.IGNORE_CASE)
    private val EDITED_SUFFIX = Regex("""\s*<This message was edited>\s*$""", RegexOption.IGNORE_CASE)
    private val DELETED_BODY = Regex("""^(You deleted this message|This message was deleted)\.?$""", RegexOption.IGNORE_CASE)
    private val ENCRYPTION_NOTICE = Regex("""messages and calls are end-to-end encrypted""", RegexOption.IGNORE_CASE)
    private val MAPS_COORD = Regex("""https?://(?:maps\.google\.com|www\.google\.com/maps)[^\s]*?(?:[?&]q=|@)(-?\d+\.\d+),(-?\d+\.\d+)""", RegexOption.IGNORE_CASE)

    private val EXT_MIME = mapOf(
        "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "gif" to "image/gif",
        "webp" to "image/webp", "heic" to "image/heic", "heif" to "image/heif", "avif" to "image/avif", "bmp" to "image/bmp",
        "mp4" to "video/mp4", "mov" to "video/quicktime", "m4v" to "video/x-m4v", "webm" to "video/webm",
        "3gp" to "video/3gpp", "mkv" to "video/x-matroska",
        "opus" to "audio/ogg", "ogg" to "audio/ogg", "oga" to "audio/ogg", "m4a" to "audio/mp4",
        "mp3" to "audio/mpeg", "aac" to "audio/aac", "wav" to "audio/wav", "flac" to "audio/flac",
        "pdf" to "application/pdf", "txt" to "text/plain", "csv" to "text/csv", "json" to "application/json", "zip" to "application/zip",
    )

    private data class RawHeader(
        val a: Int,
        val b: Int,
        val c: Int,
        val hour: Int,
        val minute: Int,
        val second: Int,
        val ampm: String?,
        val rest: String,
    )

    private fun matchHeader(line: String): RawHeader? {
        val m = IOS_LINE.matchEntire(line) ?: ANDROID_LINE.matchEntire(line) ?: return null
        val g = m.groupValues
        return RawHeader(
            a = g[1].toIntOrNull() ?: return null,
            b = g[2].toIntOrNull() ?: return null,
            c = g[3].toIntOrNull() ?: return null,
            hour = g[4].toIntOrNull() ?: return null,
            minute = g[5].toIntOrNull() ?: return null,
            second = g[6].toIntOrNull() ?: 0,
            ampm = g[7].takeIf { it.isNotEmpty() }?.replace(Regex("[\\s.]"), "")?.uppercase(),
            rest = g[8],
        )
    }

    private fun detectDateOrder(headers: List<RawHeader>): String {
        var ymdVotes = 0
        var dmyVotes = 0
        var mdyVotes = 0
        var ampmCount = 0
        for (h in headers) {
            if (h.a > 1000) ymdVotes++
            else {
                if (h.a > 12) dmyVotes++
                if (h.b > 12) mdyVotes++
            }
            if (h.ampm != null) ampmCount++
        }
        return when {
            ymdVotes > headers.size / 2 -> "ymd"
            dmyVotes > mdyVotes -> "dmy"
            mdyVotes > dmyVotes -> "mdy"
            ampmCount > 0 -> "mdy"
            else -> "dmy"
        }
    }

    private fun headerToTimestamp(h: RawHeader, order: String, zone: ZoneId): Long? {
        var year: Int
        val month: Int
        val day: Int
        when (order) {
            "ymd" -> { year = h.a; month = h.b; day = h.c }
            "mdy" -> { month = h.a; day = h.b; year = h.c }
            else -> { day = h.a; month = h.b; year = h.c }
        }
        if (month !in 1..12 || day !in 1..31 || h.hour !in 0..23 || h.minute !in 0..59 || h.second !in 0..59) return null
        if (year < 100) year += if (year >= 70) 1900 else 2000
        var hour = h.hour
        if (h.ampm == "PM" && hour < 12) hour += 12
        else if (h.ampm == "AM" && hour == 12) hour = 0
        return runCatching {
            LocalDateTime.of(year, month, day.coerceAtMost(java.time.YearMonth.of(year, month).lengthOfMonth()), hour, h.minute, h.second)
                .atZone(zone)
                .toInstant()
                .toEpochMilli()
        }.getOrNull()
    }

    fun inferMimeType(filename: String, explicitMime: String? = null): String {
        if (!explicitMime.isNullOrBlank() && '/' in explicitMime) return explicitMime
        val ext = filename.lowercase().substringAfterLast('.', "")
        return EXT_MIME[ext].orEmpty()
    }

    fun mimeOf(filename: String, explicitMime: String? = null): String = inferMimeType(filename, explicitMime)

    fun classifyMedia(filename: String, mime: String? = null): MediaKind {
        val lowerMime = mime?.lowercase().orEmpty()
        if (lowerMime.startsWith("audio/")) return MediaKind.audio
        if (lowerMime == "image/webp") return MediaKind.sticker
        if (lowerMime.startsWith("image/")) return MediaKind.photo
        if (lowerMime.startsWith("video/")) return MediaKind.video
        val ext = filename.lowercase().substringAfterLast('.', "")
        if (ext == "webp" || Regex("sticker|stk-", RegexOption.IGNORE_CASE).containsMatchIn(filename)) return MediaKind.sticker
        if (ext in setOf("jpg", "jpeg", "png", "gif", "heic", "heif", "avif", "bmp")) return MediaKind.photo
        if (ext in setOf("mp4", "mov", "m4v", "webm", "3gp", "mkv")) return MediaKind.video
        if (ext in setOf("opus", "ogg", "oga", "m4a", "mp3", "aac", "wav", "flac")) return MediaKind.audio
        return MediaKind.file
    }

    fun inferChatName(filename: String): String {
        val base = filename.substringAfterLast('/').substringAfterLast('\\').replace(Regex("\\.(zip|txt)$", RegexOption.IGNORE_CASE), "").trim()
        val stripped = base
            .replace(Regex("^WhatsApp Chat(?:\\s+with|\\s*[-–])\\s*", RegexOption.IGNORE_CASE), "")
            .replace(Regex("^_?chat$", RegexOption.IGNORE_CASE), "")
            .trim()
        return stripped.ifEmpty { "WhatsApp Chat" }
    }

    fun parse(rawText: String, fallbackName: String = "WhatsApp Chat", zone: ZoneId = ZoneId.systemDefault()): ParsedChat {
        val clean = rawText.replace(DIRECTIONAL, "").replace(NBSP, " ").replace("\r\n", "\n").replace("\r", "\n")
        val rawEntries = mutableListOf<Pair<RawHeader, MutableList<String>>>()
        for (line in clean.split('\n')) {
            val header = matchHeader(line)
            if (header != null) rawEntries.add(header to mutableListOf(header.rest))
            else if (rawEntries.isNotEmpty()) rawEntries.last().second.add(line)
        }
        val order = detectDateOrder(rawEntries.map { it.first })
        val messages = mutableListOf<Message>()
        val senderCounts = LinkedHashMap<String, Int>()
        var mediaCount = 0

        for ((i, pair) in rawEntries.withIndex()) {
            val (header, lines) = pair
            val at = headerToTimestamp(header, order, zone) ?: continue
            val full = lines.joinToString("\n").trim()
            if (full.isEmpty()) continue

            val firstLine = lines[0]
            val colon = firstLine.indexOf(": ")
            if (colon <= 0) {
                if (ENCRYPTION_NOTICE.containsMatchIn(full)) continue
                messages.add(Message(seq = i, at = at, sender = null, text = full, service = true))
                continue
            }

            val sender = firstLine.substring(0, colon).trim()
            var body = (listOf(firstLine.substring(colon + 2)) + lines.drop(1)).joinToString("\n").trim()
            if (sender.isEmpty() || body.isEmpty() || DELETED_BODY.matches(body) || ENCRYPTION_NOTICE.containsMatchIn(body)) continue

            var edited = false
            if (EDITED_SUFFIX.containsMatchIn(body)) {
                edited = true
                body = body.replace(EDITED_SUFFIX, "").trim()
            }

            var attachment: Attachment? = null
            val iosMatch = IOS_ATTACH.find(body)
            if (iosMatch != null) {
                val fn = iosMatch.groupValues[1].trim()
                attachment = Attachment(fn, classifyMedia(fn))
                body = body.replace(iosMatch.value, "").trim()
            } else {
                val andMatch = ANDROID_ATTACH.find(body)
                if (andMatch != null) {
                    val fn = andMatch.groupValues[1].trim()
                    attachment = Attachment(fn, classifyMedia(fn))
                    body = body.substring(andMatch.range.last + 1).trim()
                }
            }
            if (attachment != null) mediaCount++

            var location: CardLocation? = null
            val mapMatch = MAPS_COORD.find(body)
            if (mapMatch != null) {
                val lat = mapMatch.groupValues[1].toDoubleOrNull()
                val lng = mapMatch.groupValues[2].toDoubleOrNull()
                if (lat != null && lng != null && abs(lat) <= 90.0 && abs(lng) <= 180.0) {
                    location = CardLocation(lat, lng)
                    if (Regex("^location:\\s*https?://", RegexOption.IGNORE_CASE).containsMatchIn(body)) body = ""
                }
            }

            senderCounts[sender] = (senderCounts[sender] ?: 0) + 1
            messages.add(Message(i, at, sender, body, attachment, location, edited))
        }

        val senders = senderCounts.entries
            .map { Sender(it.key, it.value) }
            .sortedWith(compareByDescending<Sender> { it.count }.thenBy { it.name })
        val cleanFallback = inferChatName(fallbackName)
        val name = if (cleanFallback != "WhatsApp Chat") cleanFallback else if (senders.size == 2) senders[0].name else cleanFallback
        val chatKey = ("wa:" + name.lowercase().replace(Regex("\\s+"), "-")).take(120)
        return ParsedChat(
            name = name,
            chatKey = chatKey,
            messages = messages,
            senders = senders,
            personal = senders.size <= 2,
            mediaCount = mediaCount,
            firstAt = messages.firstOrNull()?.at,
            lastAt = messages.lastOrNull()?.at,
        )
    }

    private fun fnv1aHex(input: String): String {
        var hash = 0x811c9dc5u
        for (ch in input) {
            hash = hash xor ch.code.toUInt()
            hash *= 0x01000193u
        }
        return hash.toString(16).padStart(8, '0')
    }

    /** Deterministic card ID matching Web's `whatsappCardId` byte-for-byte (`wa-<24 hex>`). */
    fun cardId(vaultId: String, chatKey: String, msg: Message, occurrence: Int = 0): String {
        val raw = "$vaultId\u0000$chatKey\u0000${msg.at}\u0000${msg.sender.orEmpty()}\u0000${msg.text}\u0000${msg.attachment?.filename.orEmpty()}\u0000$occurrence"
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        val hex = digest.copyOf(12).joinToString("") { "%02x".format(it) }
        return "wa-$hex"
    }

    /** Unicode-safe sender author mapping matching Web's `whatsappAuthor`. */
    fun author(sender: String, meName: String?, account: CardAuthor): CardAuthor {
        if (!meName.isNullOrEmpty() && sender == meName) return account
        val ascii = sender.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').take(32)
        val suffix = fnv1aHex(sender)
        return CardAuthor(if (ascii.isNotEmpty()) "wa:$ascii-$suffix" else "wa:$suffix", sender)
    }

    fun doc(text: String, mediaNode: JsonElement? = null): JsonElement {
        val blocks = mutableListOf<JsonElement>()
        if (mediaNode != null) blocks.add(mediaNode)
        if (text.isNotEmpty()) {
            val d = Doc.fromText(text)
            blocks.addAll(d["content"].arr.orEmpty())
        }
        return Doc.of(blocks)
    }
}
