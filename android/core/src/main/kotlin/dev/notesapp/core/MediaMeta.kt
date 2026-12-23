package dev.notesapp.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.sqrt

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
    val edit: PhotoEdit? = null,
    val motion: PhotoMotion? = null,
    val width: Int? = null,
    val height: Int? = null,
    /** An edited photo's size before its edits, to go back to. */
    val baseWidth: Int? = null,
    val baseHeight: Int? = null,
    /** Where it was taken, in a block from before places were kept apart from the entry (2026-12-05). */
    val place: PhotoPlace? = null,
) {
    val isEmpty: Boolean
        get() = taken == null && camera == null && original == null && !favorite && edited == null && edit == null && motion == null &&
            width == null && height == null && place == null
}

object PhotoMeta {
    private val TAKEN_RX = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?$""")

    fun originalId(photoId: String) = "$photoId-original"
    fun motionId(photoId: String) = "$photoId-motion"
    fun displayPhotoId(photoId: String, facts: PhotoFacts?) = facts?.edited ?: photoId
    fun isStickerAnimation(motion: PhotoMotion?): Boolean = motion?.mime == StickerFile.MIME
    fun liveMotion(facts: PhotoFacts?): PhotoMotion? = facts?.motion?.takeUnless(::isStickerAnimation)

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
        val edit = PhotoEdit.parse(attrs["edit"])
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
            edit = edit,
            motion = motion,
            width = positiveInt(attrs["width"]),
            height = positiveInt(attrs["height"]),
            baseWidth = positiveInt(attrs["baseWidth"]),
            baseHeight = positiveInt(attrs["baseHeight"]),
            place = CardLocation.from(attrs["place"])?.let { PhotoPlace(it.lat, it.lng) },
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

    private fun round1(v: Double): String {
        val r = (v * 10).roundToInt() / 10.0
        return if (r % 1.0 == 0.0) "${r.toInt()}" else "$r"
    }

    private fun exposureLabel(seconds: Double): String =
        if (seconds >= 1.0) "${round1(seconds)} s" else "1/${(1.0 / seconds).roundToInt()} s"

    fun megapixels(width: Int, height: Int): String {
        val mp = (width.toLong() * height.toLong()) / 1_000_000.0
        return if (mp < 100) "${round1(mp)} MP" else "${mp.roundToInt()} MP"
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
        camera.f?.let { parts.add("ƒ/${round1(it)}") }
        camera.exposure?.let { parts.add(exposureLabel(it)) }
        camera.iso?.let { parts.add("ISO $it") }
        camera.focal?.let { focal ->
            val s = round1(focal)
            if (camera.focal35 != null && camera.focal35 != focal.roundToInt()) parts.add("$s mm (${camera.focal35} mm)")
            else parts.add("$s mm")
        }
        return parts.joinToString(" · ")
    }

    fun parseTakenMs(taken: String): Long? {
        val m = TAKEN_PARTS.matchEntire(taken)
            ?: return runCatching { OffsetDateTime.parse(taken).toInstant().toEpochMilli() }.getOrNull()
        val hasZone = m.groupValues[7].isNotEmpty()
        if (hasZone) {
            runCatching { return OffsetDateTime.parse(taken).toInstant().toEpochMilli() }
        }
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

    private fun localOffset(instant: Instant = Instant.now()): String {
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
        val t = tRaw.ifEmpty { "12:00" }.take(5)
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
    private val VALID_KINDS = setOf("photo", "video", "audio", "file")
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
        if (card.type != CardType.note || card.stack != null || card.template || card.viewOnce || card.feed != null) return null
        val kind = detectPureMediaKind(card.content, card.title, card.morePages)
        if (card.media in VALID_KINDS) return kind
        // One saved before entries said what they were (2026-12-06), or edited back down to it, is one too when it's
        // an attachment alone, without a word: otherwise it shows as an empty bubble over its attachment.
        val alone = card.content["content"].arr.orEmpty().all { nodeMediaKind(it) != null || paragraphText(it).isEmpty() }
        return if (alone) kind else null
    }

    fun isPureMedia(card: Card): Boolean = mediaKind(card) != null

    fun mediaCaption(card: Card): String =
        card.content["content"].arr.orEmpty()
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
        val mediaBlock = card.content["content"].arr.orEmpty().firstOrNull { nodeMediaKind(it) != null } ?: return null
        val para = captionParagraph(trimmed)
        return Doc.of(if (para != null) listOf(mediaBlock, para) else listOf(mediaBlock))
    }

    private fun findMediaAlt(node: JsonElement, mediaId: String): String? {
        val t = Doc.type(node)
        if ((t == "photo" || t == "file") && node["attrs"]["id"].str == mediaId) {
            return node["attrs"]["alt"].str?.trim() ?: ""
        }
        for (child in node["content"].arr.orEmpty()) {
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
        val blocks = doc["content"].arr.orEmpty()
        val lines = mutableListOf<String>()
        var chars = 0
        for (block in blocks) {
            if (Doc.type(block) != "paragraph" || hasCardLink(block)) return null
            if (block["content"].arr?.any { nodeMediaKind(it) != null || it["marks"].arr?.isNotEmpty() == true } == true) return null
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
            val batch = item.card.batch
            if (!batch.isNullOrEmpty()) {
                val kind = mediaKind(item.card)
                if (kind == "photo" || kind == "video") {
                    val run = mutableListOf(item)
                    var end = i + 1
                    while (end < items.size) {
                        val next = items[end]
                        if (next.card.batch == batch &&
                            next.card.vaultId == item.card.vaultId && next.card.author?.id == item.card.author?.id &&
                            mediaKind(next.card).let { it == "photo" || it == "video" }
                        ) {
                            run.add(next)
                            end++
                        } else break
                    }
                    if (run.size > 1) {
                        units.add(StreamUnit.Batch(batch, run))
                        i = end
                        continue
                    }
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

/** Handle dragged in the interactive Photo Editor crop frame. */
enum class CropHandle { move, nw, ne, sw, se }

/** Normalized crop rectangle (`0..1`) in post-rotate, post-flip photo space, matching `photoEdit.ts`. */
data class PhotoCrop(val x: Double, val y: Double, val w: Double, val h: Double) {
    fun normalized(): PhotoCrop? {
        if (!x.isFinite() || !y.isFinite() || !w.isFinite() || !h.isFinite()) return null
        fun r4(n: Double) = (n * 10_000).roundToInt() / 10_000.0
        val nx = r4(x).coerceIn(0.0, 1.0 - MIN_CROP)
        val ny = r4(y).coerceIn(0.0, 1.0 - MIN_CROP)
        val nw = r4(w).coerceIn(MIN_CROP, 1.0 - nx)
        val nh = r4(h).coerceIn(MIN_CROP, 1.0 - ny)
        if (nx <= 0.001 && ny <= 0.001 && nw >= 0.999 && nh >= 0.999) return null
        return PhotoCrop(nx, ny, nw, nh)
    }

    val json: JsonObject get() = jobj("x" to j(x), "y" to j(y), "w" to j(w), "h" to j(h))

    /**
     * Applies an interactive drag delta (`dx`, `dy` normalized to `[0, 1]` of the oriented image box) on a corner
     * handle or inside the crop frame (`move`), optionally preserving `lockedAspect` (matching web `PhotoEditor.tsx`).
     */
    fun drag(
        handle: CropHandle,
        dx: Double,
        dy: Double,
        orientedAspect: Double,
        lockedAspect: Double? = null,
    ): PhotoCrop {
        val safeAspect = if (orientedAspect.isFinite() && orientedAspect > 0.0) orientedAspect else 1.0
        val lock = lockedAspect?.takeIf { it.isFinite() && it > 0.0 }
        if (handle == CropHandle.move) {
            return PhotoCrop(
                x = (x + dx).coerceIn(0.0, 1.0 - w),
                y = (y + dy).coerceIn(0.0, 1.0 - h),
                w = w,
                h = h,
            )
        }
        var left = x
        var right = x + w
        var top = y
        var bottom = y + h
        if (handle == CropHandle.nw || handle == CropHandle.sw) left = (x + dx).coerceIn(0.0, right - DRAG_MIN_CROP)
        if (handle == CropHandle.ne || handle == CropHandle.se) right = (x + w + dx).coerceIn(left + DRAG_MIN_CROP, 1.0)
        if (handle == CropHandle.nw || handle == CropHandle.ne) top = (y + dy).coerceIn(0.0, bottom - DRAG_MIN_CROP)
        if (handle == CropHandle.sw || handle == CropHandle.se) bottom = (y + h + dy).coerceIn(top + DRAG_MIN_CROP, 1.0)

        var newW = right - left
        var newH = bottom - top
        if (lock != null) {
            val desiredH = (newW * safeAspect) / lock
            if (handle == CropHandle.nw || handle == CropHandle.ne) {
                newH = desiredH.coerceIn(DRAG_MIN_CROP, bottom)
                newW = (newH * lock) / safeAspect
                top = bottom - newH
                if (handle == CropHandle.nw) left = right - newW
            } else {
                newH = desiredH.coerceIn(DRAG_MIN_CROP, 1.0 - top)
                newW = (newH * lock) / safeAspect
                if (handle == CropHandle.sw) left = right - newW
            }
            if (left < 0.0) {
                left = 0.0
                newW = minOf(newW, right)
                newH = (newW * safeAspect) / lock
                if (handle == CropHandle.nw) top = bottom - newH
            } else if (left + newW > 1.0) {
                newW = 1.0 - left
                newH = (newW * safeAspect) / lock
                if (handle == CropHandle.ne) top = bottom - newH
            }
        }
        return PhotoCrop(left, top, newW, newH)
    }

    companion object {
        val FULL = PhotoCrop(0.0, 0.0, 1.0, 1.0)
        private const val MIN_CROP = 0.05
        private const val DRAG_MIN_CROP = 0.08

        fun forAspect(imageAspect: Double, targetAspect: Double): PhotoCrop {
            if (!imageAspect.isFinite() || !targetAspect.isFinite() || imageAspect <= 0 || targetAspect <= 0) return FULL
            if (abs(imageAspect - targetAspect) / maxOf(imageAspect, targetAspect) < 0.005) return FULL
            fun r4(n: Double) = (n * 10_000).roundToInt() / 10_000.0
            return if (targetAspect > imageAspect) {
                val h = r4(imageAspect / targetAspect).coerceIn(MIN_CROP, 1.0)
                PhotoCrop(0.0, r4((1.0 - h) / 2.0), 1.0, h)
            } else {
                val w = r4(targetAspect / imageAspect).coerceIn(MIN_CROP, 1.0)
                PhotoCrop(r4((1.0 - w) / 2.0), 0.0, w, 1.0)
            }
        }

        fun parse(v: JsonElement?): PhotoCrop? {
            if (v !is JsonObject) return null
            val x = v["x"].double ?: return null
            val y = v["y"].double ?: return null
            val w = v["w"].double ?: return null
            val h = v["h"].double ?: return null
            return PhotoCrop(x, y, w, h).normalized()
        }
    }
}

/** Non-destructive photo edit parameters stored on a photo block, matching `photoEdit.ts`. */
data class PhotoEdit(
    val rotate: Int? = null,
    val flipH: Boolean = false,
    val crop: PhotoCrop? = null,
    val brightness: Int = 0,
    val contrast: Int = 0,
    val saturation: Int = 0,
    val warmth: Int = 0,
) {
    fun normalized(): PhotoEdit? {
        val r = rotate?.takeIf { it == 90 || it == 180 || it == 270 }
        val c = crop?.normalized()
        val b = brightness.coerceIn(-100, 100)
        val co = contrast.coerceIn(-100, 100)
        val s = saturation.coerceIn(-100, 100)
        val w = warmth.coerceIn(-100, 100)
        if (r == null && !flipH && c == null && b == 0 && co == 0 && s == 0 && w == 0) return null
        return PhotoEdit(r, flipH, c, b, co, s, w)
    }

    val isEmpty: Boolean get() = normalized() == null

    val json: JsonObject?
        get() {
            val n = normalized() ?: return null
            val m = mutableMapOf<String, JsonElement>()
            n.rotate?.let { m["rotate"] = j(it) }
            if (n.flipH) m["flipH"] = j(true)
            n.crop?.let { m["crop"] = it.json }
            if (n.brightness != 0) m["brightness"] = j(n.brightness)
            if (n.contrast != 0) m["contrast"] = j(n.contrast)
            if (n.saturation != 0) m["saturation"] = j(n.saturation)
            if (n.warmth != 0) m["warmth"] = j(n.warmth)
            return JsonObject(m)
        }

    companion object {
        fun rotateBy(current: Int?, delta: Int): Int? {
            val next = ((((current ?: 0) + delta) % 360) + 360) % 360
            return if (next == 90 || next == 180 || next == 270) next else null
        }

        fun parse(v: JsonElement?): PhotoEdit? {
            if (v !is JsonObject) return null
            val rot = v["rotate"].double?.roundToInt()?.takeIf { it == 90 || it == 180 || it == 270 }
            return PhotoEdit(
                rotate = rot,
                flipH = v["flipH"].bool == true,
                crop = PhotoCrop.parse(v["crop"]),
                brightness = v["brightness"].double?.roundToInt() ?: 0,
                contrast = v["contrast"].double?.roundToInt() ?: 0,
                saturation = v["saturation"].double?.roundToInt() ?: 0,
                warmth = v["warmth"].double?.roundToInt() ?: 0,
            ).normalized()
        }
    }
}

/** Curated photo memory, "On this day" from previous years or a trip, matching `memories.ts`. */
data class PhotoMemory<T>(
    val id: String,
    val title: String,
    val subtitle: String,
    val cover: T,
    val items: List<T>,
    /** A trip away from home, rather than this day in another year. */
    val isTrip: Boolean = false,
)

object PhotoMemories {
    fun <T> buildOnThisDay(
        items: List<T>,
        today: String,
        dayOf: (T) -> String,
        isVideo: (T) -> Boolean,
        isFavorite: (T) -> Boolean,
    ): List<PhotoMemory<T>> {
        if (items.isEmpty() || !DateKey.isKey(today)) return emptyList()
        val todayYear = today.take(4).toIntOrNull() ?: return emptyList()
        val mmdd = today.substring(5, 10)
        val byYear = linkedMapOf<Int, MutableList<T>>()
        for (item in items) {
            val day = dayOf(item)
            if (day.length < 10 || day.substring(5, 10) != mmdd) continue
            val y = day.take(4).toIntOrNull() ?: continue
            if (y >= todayYear) continue
            byYear.getOrPut(y) { mutableListOf() }.add(item)
        }
        return byYear.keys.sortedDescending().mapNotNull { year ->
            val list = byYear[year] ?: return@mapNotNull null
            val ago = todayYear - year
            val title = if (ago == 1) "1 year ago" else "$ago years ago"
            val dateStr = runCatching {
                LocalDate.parse("$year-$mmdd").format(DateTimeFormatter.ofPattern("MMM d, yyyy"))
            }.getOrDefault("$year-$mmdd")
            PhotoMemory("on-this-day:$year", title, "$dateStr · ${summary(list, isVideo)}", pickCover(list, isVideo, isFavorite), list)
        }
    }

    private fun <T> pickCover(items: List<T>, isVideo: (T) -> Boolean, isFavorite: (T) -> Boolean): T =
        items.firstOrNull { isFavorite(it) && !isVideo(it) } ?: items.firstOrNull { !isVideo(it) } ?: items.first()

    private fun <T> summary(items: List<T>, isVideo: (T) -> Boolean): String {
        val videos = items.count(isVideo)
        val photos = items.size - videos
        return listOfNotNull(
            when (photos) {
                0 -> null
                1 -> "1 photo"
                else -> "$photos photos"
            },
            when (videos) {
                0 -> null
                1 -> "1 video"
                else -> "$videos videos"
            },
        ).joinToString(", ")
    }

    /** Home, from the densest half-degree square (about 55 km) of places: at least 6 places, a quarter of them there. */
    private fun estimateHome(points: List<PhotoPlace>): PhotoPlace? {
        if (points.size < 6) return null
        val best = points.groupBy { (it.lat * 2).roundToInt() to (it.lng * 2).roundToInt() }.values.maxBy { it.size }
        if (best.size < maxOf(3, (points.size + 3) / 4)) return null
        return PhotoPlace(best.sumOf { it.lat } / best.size, best.sumOf { it.lng } / best.size)
    }

    private class Located<T>(val item: T, val day: String, val at: Long, val place: PhotoPlace)

    /** Trips: photos taken over 60 km from home, each within four days and 350 km of the one before, newest trip first. */
    fun <T> buildTrips(
        items: List<T>,
        today: String,
        shotAt: (T) -> Pair<String, Long>,
        placeOf: (T) -> PhotoPlace?,
        isVideo: (T) -> Boolean,
        isFavorite: (T) -> Boolean,
        idOf: (T) -> String,
        gazetteer: Gazetteer?,
    ): List<PhotoMemory<T>> {
        val located = items.mapNotNull { item -> placeOf(item)?.let { p -> shotAt(item).let { (day, at) -> Located(item, day, at, p) } } }
        if (located.size < 2 || !DateKey.isKey(today)) return emptyList()
        val home = estimateHome(located.map { it.place })
        val trips = mutableListOf<MutableList<Located<T>>>()
        for (x in located.filter { home == null || Gazetteer.km(home, it.place) > 60 }.sortedBy { it.at }) {
            val prev = trips.lastOrNull()?.last()
            if (prev != null && x.at - prev.at <= 4 * 86_400_000L && Gazetteer.km(prev.place, x.place) <= 350) trips.last().add(x) else trips.add(mutableListOf(x))
        }
        return trips.filter { it.size >= 2 }.sortedByDescending { it.last().at }.map { trip ->
            val list = trip.asReversed().map { it.item }
            val first = trip.first()
            PhotoMemory(
                "trip:${first.day}:${idOf(first.item)}", tripName(trip.map { it.place }, gazetteer),
                "${dayRange(first.day, trip.last().day, today)} · ${summary(list, isVideo)}", pickCover(list, isVideo, isFavorite), list, isTrip = true,
            )
        }
    }

    private fun tripName(places: List<PhotoPlace>, gazetteer: Gazetteer?): String {
        if (gazetteer == null || places.isEmpty()) return "Trip"
        val counts = HashMap<Pair<String, String>, Int>()
        for ((place, n) in places.groupingBy { it }.eachCount()) {
            val c = gazetteer.city(place) ?: continue
            val k = c.name to c.country
            counts[k] = (counts[k] ?: 0) + n
        }
        val top = counts.entries.sortedByDescending { it.value }
        val first = top.firstOrNull() ?: return "Trip"
        val second = top.getOrNull(1)
        if (second != null && second.value >= maxOf(2, ceil(first.value * 0.4).toInt())) return "${first.key.first} & ${second.key.first}"
        return "Trip to ${first.key.first}"
    }

    private fun dayRange(first: String, last: String, today: String): String {
        val a = DateKey.parse(first) ?: return first
        val b = DateKey.parse(last) ?: return first
        val short = DateTimeFormatter.ofPattern("MMM d")
        val full = DateTimeFormatter.ofPattern("MMM d, yyyy")
        val end = b.format(if (a.year != b.year || first.take(4) != today.take(4)) full else short)
        return if (first == last) end else "${a.format(if (a.year == b.year) short else full)} – $end"
    }
}

/** Photo Stacks burst grouping (20s shot-time debounce + Top-pick scoring), matching `photoStacks.ts`. */
data class PhotoStackSlot<T>(
    val id: String,
    val top: T,
    val items: List<T>,
    val stackKey: String? = null,
)

object PhotoStacks {
    private const val DEBOUNCE_MS = 20_000L

    fun stackKeyOf(ids: List<String>): String = ids.sorted().joinToString("|")

    private fun topPickScore(facts: PhotoFacts?): Int {
        var score = 0
        if (facts?.favorite == true) score += 10_000
        if (facts?.edit != null) score += 5_000
        if (facts?.motion != null) score += 2_000
        if (facts?.original != null) score += 1_500
        val w = facts?.original?.width ?: facts?.width ?: 0
        val h = facts?.original?.height ?: facts?.height ?: 0
        score += minOf(500, ((w.toLong() * h.toLong()) / 100_000L).toInt())
        return score
    }

    /** The photos taken within the window of another one, a day's at a time: the only ones worth looking at. */
    fun <T> burstCandidates(items: List<T>, factsOf: (T) -> PhotoFacts?, isVideo: (T) -> Boolean): List<T> {
        fun takenMs(item: T): Long? = if (isVideo(item)) null else factsOf(item)?.taken?.let(PhotoInfo::parseTakenMs)
        val out = mutableListOf<T>()
        val run = mutableListOf<Pair<T, Long>>()
        fun flush() {
            if (run.size >= 2) run.mapTo(out) { it.first }
            run.clear()
        }
        for (item in items) {
            val t = takenMs(item)
            if (t == null) { flush(); continue }
            val prev = run.lastOrNull()?.second
            if (prev != null && abs(t - prev) > DEBOUNCE_MS) flush()
            run.add(item to t)
        }
        flush()
        return out
    }

    /**
     * Whether two photos look alike by their signatures (`PhotoSignature`), keyed by the photo shown: the same photo
     * does; one not looked at yet doesn't, so nothing is stacked on time alone.
     */
    fun looksAlike(a: String, b: String, signatures: Map<String, PhotoSignature?>): Boolean {
        if (a == b) return true
        val sa = signatures[a] ?: return false
        val sb = signatures[b] ?: return false
        return sa.isSimilar(sb)
    }

    /**
     * A day's photos and videos as tiles, those taken moments apart that look alike as one stack, as the web's
     * `stackPhotoDays`: within `DEBOUNCE_MS` of the one before, and alike both it and the stack's first. A stack's
     * photos go oldest first.
     */
    fun <T> groupDay(
        items: List<T>,
        enabled: Boolean,
        idOf: (T) -> String,
        factsOf: (T) -> PhotoFacts?,
        isVideo: (T) -> Boolean,
        unstacked: Set<String> = emptySet(),
        topPicks: Map<String, String> = emptyMap(),
        visuallySimilar: (T, T) -> Boolean = { _, _ -> false },
    ): List<PhotoStackSlot<T>> {
        if (!enabled) return items.map { PhotoStackSlot(idOf(it), it, listOf(it), null) }
        fun takenMs(item: T): Long? = if (isVideo(item)) null else factsOf(item)?.taken?.let(PhotoInfo::parseTakenMs)
        val out = mutableListOf<PhotoStackSlot<T>>()
        val run = mutableListOf<Pair<T, Long>>()
        fun flush() {
            if (run.isEmpty()) return
            if (run.size == 1) {
                val only = run[0].first
                out.add(PhotoStackSlot(idOf(only), only, listOf(only), null))
            } else {
                val key = stackKeyOf(run.map { idOf(it.first) })
                if (key in unstacked) {
                    for ((item, _) in run) out.add(PhotoStackSlot(idOf(item), item, listOf(item), null))
                } else {
                    val orderedPairs = run.sortedBy { it.second }
                    val ordered = orderedPairs.map { it.first }
                    val chosen = topPicks[key]?.let { manual -> ordered.firstOrNull { idOf(it) == manual } }
                        ?: orderedPairs.maxWithOrNull(compareBy<Pair<T, Long>> { topPickScore(factsOf(it.first)) }.thenByDescending { it.second })?.first
                        ?: ordered[0]
                    out.add(PhotoStackSlot(idOf(chosen), chosen, ordered, key))
                }
            }
            run.clear()
        }
        for (item in items) {
            val t = takenMs(item)
            if (t == null) {
                flush()
                out.add(PhotoStackSlot(idOf(item), item, listOf(item), null))
                continue
            }
            val prev = run.lastOrNull()
            val joins = prev != null && abs(t - prev.second) <= DEBOUNCE_MS && visuallySimilar(prev.first, item) &&
                (run.size <= 1 || visuallySimilar(run[0].first, item))
            if (!joins) flush()
            run.add(item to t)
        }
        flush()
        return out
    }
}

/**
 * What a photo looks like, small enough to compare thousands, as the web's `photoHash.ts`: a 64-bit horizontal and a
 * 64-bit vertical difference hash of its 9×9 brightness, and a 4×4 grid of its colors with the exposure evened out.
 */
class PhotoSignature(val h: ULong, val v: ULong, val c: ByteArray) {
    /** How far apart two are: differing hash bits (0–128), and the mean color difference (0–255). */
    fun distance(o: PhotoSignature): Pair<Int, Double> {
        val grad = (h xor o.h).countOneBits() + (v xor o.v).countOneBits()
        var sum = 0
        for (i in 0 until 48) sum += abs((c[i].toInt() and 0xff) - (o.c[i].toInt() and 0xff))
        return grad to sum / 48.0
    }

    /** Whether two look like retakes of one shot rather than different scenes. */
    fun isSimilar(o: PhotoSignature): Boolean {
        val (grad, color) = distance(o)
        return (grad <= MAX_GRAD_BITS && color <= MAX_COLOR_DIFF) || grad <= TIGHT_GRAD_BITS
    }

    /** As the web keeps it: the hashes in hex, then the colors in hex. */
    fun encode(): String = "${h.toString(16)}:${v.toString(16)}:" + c.joinToString("") { "%02x".format(it.toInt() and 0xff) }

    companion object {
        private const val MAX_GRAD_BITS = 30
        private const val MAX_COLOR_DIFF = 38.0
        private const val TIGHT_GRAD_BITS = 14

        fun decode(raw: String): PhotoSignature? {
            val parts = raw.split(':')
            if (parts.size != 3 || parts[2].length != 96) return null
            val h = parts[0].toULongOrNull(16) ?: return null
            val v = parts[1].toULongOrNull(16) ?: return null
            val c = ByteArray(48) { i -> (parts[2].substring(i * 2, i * 2 + 2).toIntOrNull(16) ?: return null).toByte() }
            return PhotoSignature(h, v, c)
        }

        /**
         * From a picture's pixels (0xAARRGGBB, row by row), each of its 9×9 cells averaged, as a browser's canvas
         * shrinks it for the web: a smoothing shrink tells a retake from the same shot differently.
         */
        fun fromPixels(width: Int, height: Int, argb: IntArray): PhotoSignature {
            val out = IntArray(324)
            for (cy in 0 until 9) for (cx in 0 until 9) {
                val x0 = cx * width / 9; val x1 = maxOf(x0 + 1, (cx + 1) * width / 9).coerceAtMost(width)
                val y0 = cy * height / 9; val y1 = maxOf(y0 + 1, (cy + 1) * height / 9).coerceAtMost(height)
                var r = 0L; var g = 0L; var b = 0L
                for (y in y0 until y1) for (x in x0 until x1) {
                    val c = argb[y * width + x]
                    r += (c shr 16) and 0xff; g += (c shr 8) and 0xff; b += c and 0xff
                }
                val n = ((x1 - x0) * (y1 - y0)).toDouble()
                val p = (cy * 9 + cx) * 4
                out[p] = (r / n).roundToInt(); out[p + 1] = (g / n).roundToInt(); out[p + 2] = (b / n).roundToInt(); out[p + 3] = 255
            }
            return fromRgba9x9(out)
        }

        /** From 9×9 pixels as red, green, blue (and alpha, unused), 324 bytes. */
        fun fromRgba9x9(data: IntArray): PhotoSignature {
            val lum = DoubleArray(81) { i -> 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2] }
            val mean = lum.average()
            val scale = if (mean > 12) 128 / mean else 1.0
            var h = 0uL
            var v = 0uL
            var bit = 0
            for (y in 0 until 8) for (x in 0 until 8) {
                val i = y * 9 + x
                if (lum[i] > lum[i + 1]) h = h or (1uL shl bit)
                if (lum[i] > lum[i + 9]) v = v or (1uL shl bit)
                bit++
            }
            val c = ByteArray(48)
            var out = 0
            for (cy in 0 until 4) for (cx in 0 until 4) {
                var r = 0; var g = 0; var b = 0
                for (dy in 0 until 2) for (dx in 0 until 2) {
                    val p = ((cy * 2 + dy) * 9 + (cx * 2 + dx)) * 4
                    r += data[p]; g += data[p + 1]; b += data[p + 2]
                }
                for (sum in intArrayOf(r, g, b)) c[out++] = (sum / 4.0 * scale).roundToInt().coerceIn(0, 255).toByte()
            }
            return PhotoSignature(h, v, c)
        }
    }
}

/** Private photo/video location kept apart from entry payloads (`photo_places`, sealed in encrypted spaces). */
data class PhotoPlace(val lat: Double, val lng: Double) {
    val jsonString: String get() = jobj("lat" to j(lat), "lng" to j(lng)).toString()
    val googleMapsUrl: String get() = "https://www.google.com/maps/search/?api=1&query=$lat,$lng"
    val coordsLabel: String get() = "%.4f, %.4f".format(Locale.US, lat, lng)

    companion object {
        private val ISO6709_RX = Regex("""([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)""")

        fun parse(text: String): PhotoPlace? {
            val v = runCatching { json.parseToJsonElement(text) }.getOrNull() ?: return null
            val lat = v["lat"].double ?: return null
            val lng = v["lng"].double ?: return null
            if (!lat.isFinite() || !lng.isFinite() || abs(lat) > 90.0 || abs(lng) > 180.0) return null
            return PhotoPlace(lat, lng)
        }

        /** Parses an ISO 6709 location string from video metadata (e.g. `+35.6895+139.6917/`). */
        fun parseISO6709(raw: String): PhotoPlace? {
            val m = ISO6709_RX.find(raw.trim()) ?: return null
            val lat = m.groupValues[1].toDoubleOrNull() ?: return null
            val lng = m.groupValues[2].toDoubleOrNull() ?: return null
            if (!lat.isFinite() || !lng.isFinite() || abs(lat) > 90.0 || abs(lng) > 180.0) return null
            if (lat == 0.0 && lng == 0.0) return null
            return PhotoPlace(lat, lng)
        }
    }
}

@Serializable
data class PhotoPlaceRow(
    val photo_id: String,
    val vault_id: String,
    val data: String,
    val mine: Boolean = false,
)

@Serializable
/** All of them; no `places` when nothing changed since the version given. */
data class PhotoPlacesResponse(val places: List<PhotoPlaceRow>? = null, val version: String? = null)

data class KnownPhotoPlace(val vaultId: String, val mine: Boolean, val place: PhotoPlace)

/** Server-recognized scene summary, labels, OCR text, and optional Int8 embedding for a non-encrypted photo (`photo_vision`). */
@Serializable
data class PhotoVisionRow(
    val photo_id: String,
    val vault_id: String,
    val summary: String = "",
    val labels: List<String> = emptyList(),
    val ocr: String = "",
    val embedding: String? = null,
    val updated_at: Long = 0L,
)

@Serializable
/** Those changed since the time given, and how many there are in all; no `items` when nothing changed since the version given. */
data class PhotoVisionListResponse(val items: List<PhotoVisionRow>? = null, val count: Int? = null, val version: String? = null)

@Serializable
data class PhotoVisionEmbedResponse(val embedding: String? = null)

sealed class VisionAnalyzeResult {
    data class Ok(val row: PhotoVisionRow) : VisionAnalyzeResult()
    data class Limited(val message: String) : VisionAnalyzeResult()
    data class Unavailable(val message: String) : VisionAnalyzeResult()
    data class Encrypted(val message: String) : VisionAnalyzeResult()
    data class Error(val message: String) : VisionAnalyzeResult()
}

/** What AI read in photos, by word, so a search looks through the words there are, not through every photo. */
class PhotoWords(vision: Map<String, PhotoVisionRow>) {
    private val photos = HashMap<String, MutableSet<String>>()
    private val sortedWords: Array<String>

    init {
        for ((id, row) in vision) for (word in PhotoVision.tokenize(PhotoVision.searchText(row))) photos.getOrPut(word) { HashSet() }.add(id)
        sortedWords = photos.keys.toTypedArray().also { it.sort() }
    }

    /** The photos with every word of `query`, each by its start, as `PhotoVision.matches`. */
    fun matching(query: String): Set<String> {
        var found: Set<String>? = null
        for (q in PhotoVision.tokenize(query).toSet()) {
            val these = HashSet<String>()
            var idx = sortedWords.binarySearch(q)
            if (idx < 0) idx = -idx - 1
            while (idx < sortedWords.size && sortedWords[idx].startsWith(q)) {
                photos[sortedWords[idx]]?.let(these::addAll)
                idx++
            }
            found = found?.intersect(these) ?: these
            if (found.isEmpty()) return emptySet()
        }
        return found ?: emptySet()
    }
}

/** `PhotoWords`, with the entries that hold those photos, in the index's order. */
class PhotoTextSearch(index: CardIndex, vision: Map<String, PhotoVisionRow>, val words: PhotoWords) {
    private val builtAt = System.currentTimeMillis()
    val holders: List<Pair<Card, List<String>>> = if (vision.isEmpty()) emptyList() else index.live.mapNotNull { card ->
        if (card.type == CardType.tag || card.viewOnce || card.isExpired(null, builtAt)) return@mapNotNull null
        val ids = (listOf(card.content) + card.morePages).flatMap { Doc.media(it) }.map { it.id }.filter { it in vision }
        if (ids.isEmpty()) null else card to ids
    }
}

/** Offline keyword/OCR matching and Int8-quantized cosine similarity search for `photo_vision`, matching `photoVision.ts`. */
object PhotoVision {
    const val SEMANTIC_MIN_SCORE = 0.56

    private fun isCjk(cp: Int): Boolean =
        cp in 0x4E00..0x9FFF || cp in 0x3400..0x4DBF || cp in 0x3040..0x30FF || cp in 0xAC00..0xD7AF

    fun tokenize(text: String): List<String> {
        val lower = text.lowercase(Locale.ROOT)
        val out = mutableListOf<String>()
        val buf = StringBuilder()
        fun flush() {
            if (buf.isNotEmpty()) {
                out.add(buf.toString())
                buf.setLength(0)
            }
        }
        var i = 0
        while (i < lower.length) {
            val cp = lower.codePointAt(i)
            val step = Character.charCount(cp)
            when {
                isCjk(cp) -> {
                    flush()
                    out.add(String(Character.toChars(cp)))
                }
                Character.isLetterOrDigit(cp) -> buf.appendCodePoint(cp)
                else -> flush()
            }
            i += step
        }
        flush()
        return out
    }

    fun searchText(row: PhotoVisionRow): String =
        listOf(row.summary, row.labels.joinToString(" "), row.ocr)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString(" ")

    fun matches(row: PhotoVisionRow?, query: String): Boolean {
        if (row == null) return false
        val qTokens = tokenize(query)
        if (qTokens.isEmpty()) return false
        val target = tokenize(searchText(row))
        if (target.isEmpty()) return false
        return qTokens.all { qt -> target.any { it.startsWith(qt) } }
    }

    fun decodeEmbedding(b64: String?): ByteArray? {
        if (b64.isNullOrEmpty()) return null
        return runCatching { Base64.getDecoder().decode(b64) }.getOrNull()?.takeIf { it.isNotEmpty() }
    }

    private fun cosineSimilarity(a: ByteArray, b: ByteArray): Double {
        val n = minOf(a.size, b.size)
        if (n == 0) return 0.0
        var dot = 0.0
        var na = 0.0
        var nb = 0.0
        for (i in 0 until n) {
            val x = a[i].toDouble()
            val y = b[i].toDouble()
            dot += x * y
            na += x * x
            nb += y * y
        }
        val denom = sqrt(na * nb)
        return if (denom > 0.0) dot / denom else 0.0
    }

    fun semanticMatches(query: ByteArray, vectors: Map<String, ByteArray>, minScore: Double = SEMANTIC_MIN_SCORE): Map<String, Double> {
        val out = mutableMapOf<String, Double>()
        for ((id, vec) in vectors) {
            val s = cosineSimilarity(query, vec)
            if (s >= minScore) out[id] = s
        }
        return out
    }

    fun snippet(row: PhotoVisionRow, prefix: String = "In photo"): String {
        val s = row.summary.trim()
        val raw = when {
            s.isNotEmpty() -> s
            row.labels.isNotEmpty() -> row.labels.joinToString(", ")
            else -> row.ocr.trim()
        }
        val body = if (raw.length > 120) raw.take(120) + "…" else raw
        return if (body.isEmpty()) prefix else "$prefix: $body"
    }
}

/** Live Photo and Android Motion Photo extraction & upload pairing, matching `src/photos/motionPhoto.ts`. */
object MotionPhoto {
    private const val MAX_LIVE_PAIR_BYTES = 30 * 1024 * 1024
    private const val MIN_MP4_BYTES = 1024
    private const val MAX_SOURCE_BYTES = 80 * 1024 * 1024

    private val MICRO_ATTR_RX = Regex("""MicroVideoOffset\s*=\s*["'](\d+)["']""")
    private val MICRO_ELEM_RX = Regex("""<[^:>]*:MicroVideoOffset>\s*(\d+)\s*<""")
    private val MOTION_FLAG_RX = Regex("""MotionPhoto\s*=\s*["']1["']|<[^:>]*:MotionPhoto>\s*1\s*<""")
    private val ITEM_BLOCK_RX = Regex("""<[^>]*Item\b[\s\S]*?(?:/>|</[^>]*Item>)""")
    private val VIDEO_ITEM_RX = Regex("""video/(?:mp4|quicktime)|MotionPhoto""", RegexOption.IGNORE_CASE)
    private val LEN_ATTR_RX = Regex("""Length\s*=\s*["'](\d+)["']""")
    private val LEN_ELEM_RX = Regex("""<[^:>]*:Length>\s*(\d+)\s*<""")
    private val ANY_MOTION_FLAG_RX = Regex("""MotionPhoto\s*=\s*["']1["']|MicroVideo\s*=\s*["']1["']""")

    private fun u32be(bytes: ByteArray, at: Int): Long =
        ((bytes[at].toLong() and 0xFF) shl 24) or
            ((bytes[at + 1].toLong() and 0xFF) shl 16) or
            ((bytes[at + 2].toLong() and 0xFF) shl 8) or
            (bytes[at + 3].toLong() and 0xFF)

    private fun isFtypBox(bytes: ByteArray, at: Int): Boolean {
        if (at < 0 || at + 12 > bytes.size) return false
        val size = u32be(bytes, at)
        if (size < 16 || size > 128 || at + size > bytes.size) return false
        return bytes[at + 4] == 0x66.toByte() &&
            bytes[at + 5] == 0x74.toByte() &&
            bytes[at + 6] == 0x79.toByte() &&
            bytes[at + 7] == 0x70.toByte()
    }

    private fun indexOfAscii(bytes: ByteArray, needle: String, from: Int = 0): Int {
        val pat = needle.toByteArray(Charsets.US_ASCII)
        val n = pat.size
        if (n == 0 || from < 0 || from + n > bytes.size) return -1
        val first = pat[0]
        val end = bytes.size - n
        var i = from
        outer@ while (i <= end) {
            if (bytes[i] == first) {
                for (j in 1 until n) if (bytes[i + j] != pat[j]) { i++; continue@outer }
                return i
            }
            i++
        }
        return -1
    }

    private fun readJpegXmp(bytes: ByteArray): String? {
        if (bytes.size < 4 || (bytes[0].toInt() and 0xFF) != 0xFF || (bytes[1].toInt() and 0xFF) != 0xD8) return null
        val limit = minOf(bytes.size, 262_144)
        var pos = 2
        val header = "http://ns.adobe.com/xap/1.0/\u0000".toByteArray(Charsets.US_ASCII)
        while (pos + 4 <= limit && (bytes[pos].toInt() and 0xFF) == 0xFF) {
            val marker = bytes[pos + 1].toInt() and 0xFF
            if (marker == 0xDA || marker == 0xD9) break
            if (marker == 0xFF) { pos++; continue }
            val segLen = ((bytes[pos + 2].toInt() and 0xFF) shl 8) or (bytes[pos + 3].toInt() and 0xFF)
            if (segLen < 2 || pos + 2 + segLen > bytes.size) break
            if (marker == 0xE1 && segLen > header.size + 2) {
                val start = pos + 4
                val match = header.indices.all { bytes[start + it] == header[it] }
                if (match) {
                    val bodyStart = start + header.size
                    val bodyLen = (pos + 2 + segLen) - bodyStart
                    if (bodyLen > 0) return String(bytes, bodyStart, bodyLen, Charsets.UTF_8)
                }
            }
            pos += 2 + segLen
        }
        return null
    }

    /** Finds the byte offset of an embedded Motion Photo MP4 inside JPEG/HEIC bytes, or null for regular stills. */
    private fun findMotionVideoOffset(bytes: ByteArray): Int? {
        if (bytes.size < MIN_MP4_BYTES + 64 || bytes.size > MAX_SOURCE_BYTES) return null

        // 1. Google / Android XMP metadata (MicroVideoOffset and Container:Directory MotionPhoto Length).
        val xmp = readJpegXmp(bytes)
        if (xmp != null) {
            val micro = MICRO_ATTR_RX.find(xmp) ?: MICRO_ELEM_RX.find(xmp)
            if (micro != null) {
                val len = micro.groupValues[1].toIntOrNull()
                if (len != null && len >= MIN_MP4_BYTES) {
                    val start = bytes.size - len
                    if (isFtypBox(bytes, start)) return start
                }
            }
            if (MOTION_FLAG_RX.containsMatchIn(xmp)) {
                for (m in ITEM_BLOCK_RX.findAll(xmp)) {
                    val block = m.value
                    if (!VIDEO_ITEM_RX.containsMatchIn(block)) continue
                    val lm = LEN_ATTR_RX.find(block) ?: LEN_ELEM_RX.find(block) ?: continue
                    val len = lm.groupValues[1].toIntOrNull() ?: continue
                    val start = bytes.size - len
                    if (len >= MIN_MP4_BYTES && isFtypBox(bytes, start)) return start
                }
            }
        }

        // 2. Samsung Motion Photo marker: "MotionPhoto_Data" followed immediately by MP4 ftyp box.
        val samsung = indexOfAscii(bytes, "MotionPhoto_Data", 0)
        if (samsung >= 0) {
            val start = samsung + "MotionPhoto_Data".length
            if (bytes.size - start >= MIN_MP4_BYTES && isFtypBox(bytes, start)) return start
        }

        // 3. Fallback when XMP declared MotionPhoto/MicroVideo: scan for an MP4 ftyp box after JPEG header.
        if (xmp != null && ANY_MOTION_FLAG_RX.containsMatchIn(xmp)) {
            var from = 64
            while (from < bytes.size - MIN_MP4_BYTES) {
                val hit = indexOfAscii(bytes, "ftyp", from)
                if (hit < 4) break
                if (isFtypBox(bytes, hit - 4)) return hit - 4
                from = hit + 4
            }
        }

        return null
    }

    /** Extracts an embedded Android Motion Photo MP4 clip from `bytes`, or null if not a Motion Photo. */
    fun extractMotionVideo(bytes: ByteArray): ByteArray? {
        val offset = findMotionVideoOffset(bytes) ?: return null
        if (bytes.size - offset < MIN_MP4_BYTES) return null
        return bytes.copyOfRange(offset, bytes.size)
    }

    fun stem(name: String): String {
        val base = name.substringAfterLast('/').substringAfterLast('\\')
        val dot = base.lastIndexOf('.')
        return (if (dot > 0) base.substring(0, dot) else base).trim().lowercase(Locale.ROOT)
    }

    /** Pairs Apple Live Photo still + companion `.MOV`/`.MP4` items uploaded together by matching lowercase filename stem. */
    fun <T> pairLivePhotos(
        items: List<T>,
        nameOf: (T) -> String,
        isImage: (T) -> Boolean,
        isVideo: (T) -> Boolean,
        sizeOf: (T) -> Int,
    ): List<Pair<T, T?>> {
        val photosByStem = LinkedHashMap<String, Int>()
        val videosByStem = LinkedHashMap<String, Int>()
        items.forEachIndexed { idx, item ->
            val s = stem(nameOf(item))
            if (s.isEmpty()) return@forEachIndexed
            if (isImage(item) && s !in photosByStem) photosByStem[s] = idx
            else if (isVideo(item) && sizeOf(item) in 1..MAX_LIVE_PAIR_BYTES && s !in videosByStem) videosByStem[s] = idx
        }
        val consumedVideos = HashSet<Int>()
        val pairs = HashMap<Int, T>()
        for ((s, photoIdx) in photosByStem) {
            val videoIdx = videosByStem[s]
            if (videoIdx != null) {
                pairs[photoIdx] = items[videoIdx]
                consumedVideos.add(videoIdx)
            }
        }
        val out = mutableListOf<Pair<T, T?>>()
        items.forEachIndexed { idx, item ->
            if (idx !in consumedVideos) out.add(item to pairs[idx])
        }
        return out
    }
}
