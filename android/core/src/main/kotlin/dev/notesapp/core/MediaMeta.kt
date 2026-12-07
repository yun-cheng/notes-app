package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

/** A photo's original camera file stored beside its display copy, matching the web's `PhotoOriginal`. */
data class PhotoOriginal(
    val id: String,
    val name: String,
    val mime: String,
    val size: Long,
    val width: Int? = null,
    val height: Int? = null,
)

/** Companion motion video clip of a Live Photo or Android Motion Photo. */
data class PhotoMotion(
    val id: String,
    val mime: String,
    val size: Long,
    val duration: Double? = null,
)

/** Camera make/model/lens and exposure settings read from EXIF or video metadata. */
data class PhotoCamera(
    val make: String? = null,
    val model: String? = null,
    val lens: String? = null,
    val f: Double? = null,
    val exposure: Double? = null,
    val iso: Int? = null,
    val focal: Double? = null,
    val focal35: Int? = null,
) {
    val isEmpty: Boolean
        get() = make == null && model == null && lens == null && f == null && exposure == null && iso == null && focal == null && focal35 == null
}

/** Metadata kept on a photo or video TipTap block (`taken`, `camera`, `original`, `favorite`, `motion`, `edited`). */
data class PhotoFacts(
    val taken: String? = null,
    val camera: PhotoCamera? = null,
    val original: PhotoOriginal? = null,
    val favorite: Boolean = false,
    val edited: String? = null,
    val motion: PhotoMotion? = null,
    val width: Int? = null,
    val height: Int? = null,
) {
    val isEmpty: Boolean
        get() = taken == null && camera == null && original == null && !favorite && edited == null && motion == null && width == null && height == null
}

object PhotoMeta {
    private val TAKEN_RX = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?$""")

    fun originalId(photoId: String) = "$photoId-original"
    fun motionId(photoId: String) = "$photoId-motion"
    fun displayPhotoId(photoId: String, facts: PhotoFacts?) = facts?.edited ?: photoId

    private fun cleanText(v: JsonElement?, max: Int = 120): String? =
        v.str?.trim()?.takeIf { it.isNotEmpty() }?.take(max)

    private fun positiveNum(v: JsonElement?): Double? = v.double?.takeIf { it.isFinite() && it > 0 }
    private fun positiveInt(v: JsonElement?): Int? = positiveNum(v)?.roundToInt()?.takeIf { it > 0 }

    private fun parseCamera(obj: JsonElement?): PhotoCamera? {
        if (obj !is JsonObject) return null
        val c = PhotoCamera(
            make = cleanText(obj["make"]),
            model = cleanText(obj["model"]),
            lens = cleanText(obj["lens"]),
            f = positiveNum(obj["f"]),
            exposure = positiveNum(obj["exposure"]),
            iso = positiveInt(obj["iso"]),
            focal = positiveNum(obj["focal"]),
            focal35 = positiveInt(obj["focal35"]),
        )
        return if (c.isEmpty) null else c
    }

    /** Parses `PhotoFacts` from a `photo` or `file` node's `attrs` object. */
    fun photoFacts(attrs: JsonElement?): PhotoFacts {
        val taken = attrs["taken"].str?.takeIf { TAKEN_RX.matches(it) }
        val camera = parseCamera(attrs["camera"])
        val o = attrs["original"]
        val original = o["id"].str?.takeIf { it.isNotEmpty() }?.let { oid ->
            val size = o["size"].long?.takeIf { it > 0 } ?: return@let null
            PhotoOriginal(
                id = oid,
                name = cleanText(o["name"], 200) ?: "Photo",
                mime = cleanText(o["mime"], 100) ?: "application/octet-stream",
                size = size,
                width = positiveInt(o["width"]),
                height = positiveInt(o["height"]),
            )
        }
        val favorite = attrs["favorite"].bool == true
        val edited = cleanText(attrs["edited"], 120)
        val m = attrs["motion"]
        val motion = m["id"].str?.takeIf { it.isNotEmpty() }?.let { mid ->
            val size = m["size"].long?.takeIf { it > 0 } ?: return@let null
            PhotoMotion(
                id = mid,
                mime = cleanText(m["mime"], 100) ?: "video/mp4",
                size = size,
                duration = positiveNum(m["duration"]),
            )
        }
        return PhotoFacts(
            taken = taken,
            camera = camera,
            original = original,
            favorite = favorite,
            edited = edited,
            motion = motion,
            width = positiveInt(attrs["width"]),
            height = positiveInt(attrs["height"]),
        )
    }

    /** Map of media ID -> `PhotoFacts` across a TipTap document (photos and videos). */
    fun mediaFacts(content: JsonElement): Map<String, PhotoFacts> {
        val out = LinkedHashMap<String, PhotoFacts>()
        Doc.walk(content) { n ->
            val t = Doc.type(n)
            if (t != "photo" && t != "file") return@walk
            val a = n["attrs"]
            val id = a["id"].str?.takeIf { it.isNotEmpty() } ?: return@walk
            if (t == "file" && a["mime"].str?.startsWith("video/") != true) return@walk
            val f = photoFacts(a)
            if (!f.isEmpty) out[id] = f
        }
        return out
    }

    /** Looks up `PhotoFacts` for a media ID across a card's front and extra pages. */
    fun mediaFactsIn(card: Card, id: String): PhotoFacts? {
        for (page in listOf(card.content) + card.morePages) {
            mediaFacts(page)[id]?.let { return it }
        }
        return null
    }
}

/** Human-readable formatting for a photo's EXIF/camera details and date taken, matching `photoInfo.ts`. */
object PhotoInfo {
    private val TAKEN_PARTS = Regex("""^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?([+-]\d{2}:\d{2}|Z)?$""")
    private val ZONE_RX = Regex("""^([+-])(\d{2}):(\d{2})$""")

    fun exposureLabel(seconds: Double): String {
        if (seconds >= 1.0) {
            val r = (seconds * 10).roundToInt() / 10.0
            return if (r % 1.0 == 0.0) "${r.toInt()} s" else "$r s"
        }
        return "1/${(1.0 / seconds).roundToInt()} s"
    }

    fun megapixels(width: Int, height: Int): String {
        val mp = (width.toLong() * height.toLong()) / 1_000_000.0
        if (mp < 100) {
            val r = (mp * 10).roundToInt() / 10.0
            return if (r % 1.0 == 0.0) "${r.toInt()} MP" else "$r MP"
        }
        return "${mp.roundToInt()} MP"
    }

    fun cameraName(camera: PhotoCamera): String? {
        val make = camera.make?.trim().orEmpty()
        val model = camera.model?.trim().orEmpty()
        if (make.isEmpty() && model.isEmpty()) return null
        if (model.isEmpty()) return make
        if (make.isEmpty() || model.lowercase().startsWith(make.lowercase())) return model
        return "$make $model"
    }

    fun exposureLine(camera: PhotoCamera): String {
        val parts = mutableListOf<String>()
        camera.f?.let { f ->
            val r = (f * 10).roundToInt() / 10.0
            parts.add("ƒ/${if (r % 1.0 == 0.0) "${r.toInt()}" else "$r"}")
        }
        camera.exposure?.let { parts.add(exposureLabel(it)) }
        camera.iso?.let { parts.add("ISO $it") }
        camera.focal?.let { focal ->
            val r = (focal * 10).roundToInt() / 10.0
            val s = if (r % 1.0 == 0.0) "${r.toInt()}" else "$r"
            if (camera.focal35 != null && camera.focal35 != focal.roundToInt()) parts.add("$s mm (${camera.focal35} mm)")
            else parts.add("$s mm")
        }
        return parts.joinToString(" · ")
    }

    fun parseTakenMs(taken: String): Long? {
        runCatching { return OffsetDateTime.parse(taken).toInstant().toEpochMilli() }
        val m = TAKEN_PARTS.matchEntire(taken) ?: return null
        return runCatching {
            val ldt = LocalDateTime.of(
                m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt(),
                m.groupValues[4].toInt(), m.groupValues[5].toInt(), m.groupValues[6].toIntOrNull() ?: 0,
            )
            ldt.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        }.getOrNull()
    }

    data class TakenParts(val day: String, val time: String, val zone: String?)

    fun takenLabel(taken: String, locale: Locale = Locale.getDefault()): TakenParts? {
        val m = TAKEN_PARTS.matchEntire(taken) ?: return null
        val wall = runCatching {
            LocalDateTime.of(
                m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt(),
                m.groupValues[4].toInt(), m.groupValues[5].toInt(),
            )
        }.getOrNull() ?: return null
        val day = wall.format(DateTimeFormatter.ofPattern("EEEE, MMMM d, yyyy", locale))
        val time = wall.format(DateTimeFormatter.ofPattern("h:mm a", locale))
        val rawZ = m.groupValues[7]
        val zone = when {
            rawZ.isEmpty() -> null
            rawZ == "Z" || rawZ == "+00:00" || rawZ == "-00:00" -> "GMT"
            else -> ZONE_RX.matchEntire(rawZ)?.let { zm ->
                val h = zm.groupValues[2].toInt()
                if (zm.groupValues[3] == "00") "GMT${zm.groupValues[1]}$h" else "GMT${zm.groupValues[1]}$h:${zm.groupValues[3]}"
            }
        }
        return TakenParts(day, time, zone)
    }

    fun localOffset(instant: Instant = Instant.now()): String {
        val mins = ZoneId.systemDefault().rules.getOffset(instant).totalSeconds / 60
        val sign = if (mins >= 0) "+" else "-"
        val a = abs(mins)
        return "%s%02d:%02d".format(sign, a / 60, a % 60)
    }

    data class EditableTaken(val date: String, val time: String, val zone: String)

    fun parseTakenFields(taken: String?, fallbackMs: Long? = null): EditableTaken {
        if (taken != null) {
            TAKEN_PARTS.matchEntire(taken)?.let { m ->
                return EditableTaken("${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}", "${m.groupValues[4]}:${m.groupValues[5]}", m.groupValues[7])
            }
        }
        val inst = Instant.ofEpochMilli(fallbackMs ?: System.currentTimeMillis())
        val ldt = inst.atZone(ZoneId.systemDefault()).toLocalDateTime()
        return EditableTaken(
            "%04d-%02d-%02d".format(ldt.year, ldt.monthValue, ldt.dayOfMonth),
            "%02d:%02d".format(ldt.hour, ldt.minute),
            localOffset(inst),
        )
    }

    fun formatTakenFields(date: String, time: String, zone: String = ""): String? {
        val d = date.trim()
        val tRaw = time.trim()
        val t = (if (tRaw.isEmpty()) "12:00" else tRaw).take(5)
        if (!DateKey.isKey(d) || !TimeKey.isKey(t)) return null
        val z = if (zone == "Z" || ZONE_RX.matches(zone)) zone else ""
        val out = "${d}T$t:00$z"
        return if (parseTakenMs(out) != null) out else null
    }

    /** The day and moment a photo/video was shot: its `taken` date if valid, otherwise its entry's creation date. */
    fun shotAt(facts: PhotoFacts?, card: Card): Pair<String, Long> {
        val taken = facts?.taken
        val ms = taken?.let(::parseTakenMs)
        return if (taken != null && ms != null) taken.take(10) to ms else Stream.entryDay(card) to card.createdAt
    }

    fun fileSize(bytes: Long): String {
        if (bytes < 1024) return "$bytes B"
        val kb = bytes / 1024.0
        if (kb < 1024) return "${kb.roundToInt()} KB"
        val mb = kb / 1024.0
        if (mb < 1024) return "%.1f MB".format(mb)
        return "%.2f GB".format(mb / 1024.0)
    }
}

/** Pure media entry helpers, matching `mediaEntry.ts`. */
object MediaEntry {
    val VALID_KINDS = setOf("photo", "video", "audio", "file")
    private const val MAX_CAPTION_CHARS = 280
    private const val MAX_CAPTION_PARAGRAPHS = 2

    private fun nodeMediaKind(node: JsonElement): String? {
        val t = Doc.type(node)
        val id = node["attrs"]["id"].str?.takeIf { it.isNotEmpty() } ?: return null
        if (t == "photo") return "photo"
        if (t == "file") {
            val mime = node["attrs"]["mime"].str ?: ""
            return when {
                mime.startsWith("video/") -> "video"
                mime.startsWith("audio/") -> "audio"
                else -> "file"
            }
        }
        return null
    }

    private fun paragraphText(node: JsonElement): String {
        val sb = StringBuilder()
        fun visit(n: JsonElement) {
            if (Doc.type(n) == "text") n["text"].str?.let(sb::append)
            else if (Doc.type(n) == "hardBreak") sb.append('\n')
            n["content"].arr?.forEach(::visit)
        }
        visit(node)
        return sb.toString().trim()
    }

    private fun hasCardLink(node: JsonElement): Boolean {
        if (Doc.type(node) == "cardLink") return true
        return node["content"].arr?.any(::hasCardLink) == true
    }

    fun detectPureMediaKind(content: JsonElement, title: String = "", pages: List<JsonElement> = emptyList()): String? {
        if (title.isNotBlank() || pages.isNotEmpty()) return null
        val blocks = content["content"].arr ?: return null
        var kind: String? = null
        var attachments = 0
        var captionParas = 0
        var captionChars = 0
        for (block in blocks) {
            val k = nodeMediaKind(block)
            if (k != null) {
                attachments++
                if (attachments > 1) return null
                kind = k
                continue
            }
            if (Doc.type(block) != "paragraph" || hasCardLink(block)) return null
            val text = paragraphText(block)
            if (text.isEmpty()) continue
            captionParas++
            captionChars += text.length
            if (captionParas > MAX_CAPTION_PARAGRAPHS || captionChars > MAX_CAPTION_CHARS) return null
        }
        return if (attachments == 1) kind else null
    }

    fun mediaKind(card: Card): String? {
        if (card.type != CardType.note || card.media !in VALID_KINDS || card.stack != null || card.template) return null
        return detectPureMediaKind(card.content, card.title, card.morePages)
    }

    fun isPureMedia(card: Card): Boolean = mediaKind(card) != null

    fun mediaCaption(card: Card): String =
        (card.content["content"].arr ?: emptyList())
            .filter { Doc.type(it) == "paragraph" }
            .map(::paragraphText)
            .filter { it.isNotEmpty() }
            .joinToString("\n")

    fun captionParagraph(caption: String): JsonObject? {
        val trimmed = caption.trim()
        if (trimmed.isEmpty()) return null
        val lines = trimmed.replace("\r\n", "\n").split("\n")
        val content = mutableListOf<JsonElement>()
        lines.forEachIndexed { i, line ->
            if (i > 0) content.add(jobj("type" to j("hardBreak")))
            if (line.isNotEmpty()) content.add(jobj("type" to j("text"), "text" to j(line)))
        }
        return if (content.isEmpty()) null else jobj("type" to j("paragraph"), "content" to jarr(content))
    }

    fun withMediaCaption(card: Card, caption: String): JsonObject? {
        if (!isPureMedia(card)) return null
        val trimmed = caption.trim()
        if (trimmed == mediaCaption(card)) return null
        val mediaBlock = (card.content["content"].arr ?: emptyList()).firstOrNull { nodeMediaKind(it) != null } ?: return null
        val para = captionParagraph(trimmed)
        return Doc.of(if (para != null) listOf(mediaBlock, para) else listOf(mediaBlock))
    }

    private fun findMediaAlt(node: JsonElement, mediaId: String): String? {
        val t = Doc.type(node)
        if ((t == "photo" || t == "file") && node["attrs"]["id"].str == mediaId) {
            return node["attrs"]["alt"].str?.trim() ?: ""
        }
        for (child in node["content"].arr ?: emptyList()) {
            findMediaAlt(child, mediaId)?.let { return it }
        }
        return null
    }

    fun photoCaptionIn(card: Card, mediaId: String): String {
        if (isPureMedia(card)) return mediaCaption(card)
        for (doc in listOf(card.content) + card.morePages) {
            findMediaAlt(doc, mediaId)?.let { return it }
        }
        return ""
    }

    fun extractShortCaption(doc: JsonElement): String? {
        val blocks = doc["content"].arr ?: emptyList()
        val lines = mutableListOf<String>()
        var chars = 0
        for (block in blocks) {
            if (Doc.type(block) != "paragraph" || hasCardLink(block)) return null
            if (block["content"].arr?.any { nodeMediaKind(it) != null } == true) return null
            val text = paragraphText(block)
            if (text.isEmpty()) continue
            lines.add(text)
            chars += text.length
            if (lines.size > MAX_CAPTION_PARAGRAPHS || chars > MAX_CAPTION_CHARS) return null
        }
        return lines.joinToString("\n")
    }

    sealed class StreamUnit {
        abstract val id: String
        data class Single(val item: StreamItem) : StreamUnit() { override val id get() = item.id }
        data class Batch(val batch: String, val items: List<StreamItem>) : StreamUnit() {
            override val id get() = "batch:$batch:${items.firstOrNull()?.id.orEmpty()}"
        }
    }

    fun groupBatches(items: List<StreamItem>): List<StreamUnit> {
        val units = mutableListOf<StreamUnit>()
        var i = 0
        while (i < items.size) {
            val item = items[i]
            val kind = mediaKind(item.card)
            val batch = item.card.batch
            if (!batch.isNullOrEmpty() && (kind == "photo" || kind == "video")) {
                val run = mutableListOf(item)
                var j = i + 1
                while (j < items.size) {
                    val next = items[j]
                    val nk = mediaKind(next.card)
                    if (next.card.batch == batch && (nk == "photo" || nk == "video") &&
                        next.card.vaultId == item.card.vaultId && next.card.author?.id == item.card.author?.id
                    ) {
                        run.add(next)
                        j++
                    } else break
                }
                if (run.size > 1) {
                    units.add(StreamUnit.Batch(batch, run))
                    i = j
                    continue
                }
            }
            units.add(StreamUnit.Single(item))
            i++
        }
        return units
    }
}

/** Non-destructive TipTap attribute patching for photo and video blocks, matching `mediaPatch.ts`. */
object MediaPatch {
    private fun patchDoc(node: JsonElement, mediaId: String, patch: Map<String, JsonElement?>): Pair<JsonElement, Boolean> {
        if (node !is JsonObject) return node to false
        val t = Doc.type(node)
        if ((t == "photo" || t == "file") && node["attrs"]["id"].str == mediaId) {
            val attrs = (node["attrs"] as? JsonObject)?.toMutableMap() ?: mutableMapOf()
            var changed = false
            for ((k, v) in patch) {
                val remove = v == null || v is JsonNull || v.bool == false
                if (remove) {
                    val prev = attrs[k]
                    if (prev != null && prev !is JsonNull && prev.bool != false) {
                        attrs.remove(k)
                        changed = true
                    } else if (k in attrs) {
                        attrs.remove(k)
                    }
                } else if (attrs[k] != v) {
                    attrs[k] = v
                    changed = true
                }
            }
            return if (changed) JsonObject(node + ("attrs" to JsonObject(attrs))) to true else node to false
        }
        val children = node["content"] as? JsonArray ?: return node to false
        var changed = false
        val next = children.map { child ->
            val (n, c) = patchDoc(child, mediaId, patch)
            if (c) changed = true
            n
        }
        return if (changed) JsonObject(node + ("content" to JsonArray(next))) to true else node to false
    }

    /** Returns an updated `Card` with `patch` applied across front and extra pages, or null if unchanged. */
    fun apply(card: Card, mediaId: String, patch: Map<String, JsonElement?>): Card? {
        var next = card
        val (front, frontChanged) = patchDoc(card.content, mediaId, patch)
        if (frontChanged) next = next.withContent(front)
        val pages = card.morePages
        var pagesChanged = false
        val nextPages = pages.map { p ->
            val (n, c) = patchDoc(p, mediaId, patch)
            if (c) pagesChanged = true
            n
        }
        if (pagesChanged) {
            next = next.with("pages", jarr(nextPages)).with("back", null)
        }
        return if (frontChanged || pagesChanged) next else null
    }
}
