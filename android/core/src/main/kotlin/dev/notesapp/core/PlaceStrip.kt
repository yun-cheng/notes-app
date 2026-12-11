package dev.notesapp.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.Base64

/** Bytes changed in a file, by where they were: a run starting at `at`, as it was. */
class PlaceRun(val at: Int, val was: ByteArray) {
    override fun equals(other: Any?) = other is PlaceRun && at == other.at && was.contentEquals(other.was)
    override fun hashCode() = 31 * at + was.contentHashCode()
}

typealias PlacePatch = List<PlaceRun>

/**
 * Where a photo or video was taken, as its file says it, taken out of the file's bytes before it's sealed, as the web
 * app's `exifPlace.ts` and `videoMeta.ts`: the EXIF GPS directory emptied, XMP's GPS fields and a movie's location
 * blanked, every length and offset kept, the picture untouched. What was changed is kept, to put back for whoever
 * added it (`restore`).
 */
object PlaceStrip {
    class Clean(val data: ByteArray, val patch: PlacePatch)

    /**
     * A photo's bytes without where it was taken, and what was changed; null when its EXIF doesn't read, or it still says
     * where after. `strict` refuses a kind of file this can't read, too. `data` isn't changed.
     */
    fun photo(data: ByteArray, strict: Boolean = false): Clean? {
        val f = Bytes(data.copyOf())
        if (strict && !known(f)) return null
        // Where it is, read once: taking a place out changes no length.
        val regions = regionsOf(f)
        for (t in tiffStarts(f, regions)) when (val gps = gpsOf(f, t)) {
            Gps.Unreadable -> return null
            Gps.None -> Unit
            is Gps.At -> empty(f, t, gps)
        }
        for (t in cr3Gps(f)) empty(f, t, ownDirectory(f, t) as? Gps.At ?: return null)
        for (r in clipRanges(f, regions)) f.write(r.from, 0x20, r.to - r.from)
        for ((r, _) in xmpFields(f, regions)) f.write(r.from, 0x20, r.to - r.from)
        return if (says(f, regions)) null else Clean(f.b, f.patch)
    }

    /** Whether the file says where it was taken. */
    fun saysPlace(data: ByteArray): Boolean = Bytes(data).let { says(it, regionsOf(it)) }

    /**
     * A video without where it was shot, and what was changed; null when it's a movie whose header can't be found. It's
     * changed in place, as a second copy of a long one might not fit in memory.
     */
    fun video(data: ByteArray): Clean? {
        val f = Bytes(data)
        var at = 0
        while (at + 8 <= f.size) {
            val raw = f.u32(at)
            val header = if (raw == 1L) 16 else 8
            val type = f.fourcc(at + 4)
            // Not a movie of this kind (a WebM): nothing this knows of says where.
            if (at == 0 && type !in FIRST_BOXES) return Clean(data, emptyList())
            val length = when (raw) {
                1L -> if (at + 16 <= f.size) f.u64(at + 8) else return null
                0L -> (f.size - at).toLong()
                else -> raw
            }
            if (length < header || length > f.size - at) return null
            if (type == "moov") {
                for (r in moovRanges(f, at + header, at + length.toInt())) f.write(r.from, 0x20, r.to - r.from)
                return Clean(data, f.patch)
            }
            at += length.toInt()
        }
        return null
    }

    /** The bytes with a patch put back, in place: the file as it was. A run that doesn't fit is left out. */
    fun restore(data: ByteArray, patch: PlacePatch): ByteArray {
        // Last written first, so where two overlap, the first's bytes, as they were before any, are what stay.
        for (run in patch.asReversed()) if (run.at >= 0 && run.at <= data.size - run.was.size) run.was.copyInto(data, run.at)
        return data
    }

    private val FIRST_BOXES = setOf("ftyp", "moov", "wide", "free", "skip", "mdat", "pnot")

    private class Span(val from: Int, val to: Int)

    /** A file's bytes. One past the end reads as 0, so a broken file can't stop the app. */
    private class Bytes(val b: ByteArray) {
        val patch = mutableListOf<PlaceRun>()
        val size get() = b.size
        operator fun get(i: Int) = if (i in b.indices) b[i].toInt() and 255 else 0
        fun u16(i: Int, little: Boolean = false) = if (little) this[i] or (this[i + 1] shl 8) else (this[i] shl 8) or this[i + 1]
        fun u32(i: Int, little: Boolean = false): Long =
            if (little) u16(i, true).toLong() or (u16(i + 2, true).toLong() shl 16) else (u16(i).toLong() shl 16) or u16(i + 2).toLong()
        /** More than any file holds, for one that says so. */
        fun u64(i: Int): Long = if (u32(i) >= 1L shl 20) 1L shl 52 else (u32(i) shl 32) or u32(i + 4)
        fun uint(i: Int, size: Int): Long? = when (size) {
            0 -> 0L
            2 -> u16(i).toLong()
            4 -> u32(i)
            8 -> u64(i)
            else -> null
        }
        fun fourcc(i: Int) = String(CharArray(4) { this[i + it].toChar() })
        fun inside(at: Long, length: Long) = at >= 0 && length >= 0 && at <= b.size - length

        fun find(pattern: String, from: Int, to: Int): Int? {
            val first = pattern[0].code.toByte()
            for (i in maxOf(0, from)..minOf(to, b.size) - pattern.length)
                if (b[i] == first && pattern.indices.all { b[i + it] == pattern[it].code.toByte() }) return i
            return null
        }

        fun all(pattern: String, from: Int, to: Int): List<Int> = generateSequence(find(pattern, from, to)) { find(pattern, it + 1, to) }.toList()

        fun write(at: Int, value: Int, length: Int) {
            if (length <= 0 || !inside(at.toLong(), length.toLong())) return
            if ((at until at + length).all { this[it] == value }) return
            patch += PlaceRun(at, b.copyOfRange(at, at + length))
            b.fill(value.toByte(), at, at + length)
        }
    }

    // Where a file keeps what it says of itself

    private fun isJpeg(f: Bytes, at: Int = 0) = f[at] == 0xff && f[at + 1] == 0xd8
    private fun isTiff(f: Bytes, at: Int) = f.inside(at.toLong(), 8) && f.fourcc(at).let { it == "II*\u0000" || it == "MM\u0000*" }
    /** Olympus's ORF and Panasonic's RW2: a TIFF with a mark of its own. */
    private fun isRawTiff(f: Bytes) = f.size >= 8 && f.fourcc(0) in setOf("IIRO", "IIRS", "MMOR", "IIU\u0000")
    private fun isCr3(f: Bytes) = f.fourcc(4) == "ftyp" && f.fourcc(8) == "crx "
    private fun isPng(f: Bytes) = f.fourcc(0) == "\u0089PNG"
    private fun known(f: Bytes) =
        isJpeg(f) || isPng(f) || f.fourcc(0) in setOf("RIFF", "GIF8", "FUJI") || (f[0] == 0x42 && f[1] == 0x4d) || f.fourcc(4) == "ftyp" || isTiff(f, 0) || isRawTiff(f)

    /** Only the metadata of a JPEG, PNG, WebP, HEIC, AVIF or CR3; the whole file for any other, or one that doesn't read as it says it is. */
    private fun regionsOf(f: Bytes): List<Span> = when {
        isCr3(f) -> boxes(f, 0, f.size)?.filter { it.type != "mdat" }?.map { Span(it.start, it.end) }
        isJpeg(f) -> jpegRegions(f)
        isPng(f) -> pngRegions(f)
        f.fourcc(0) == "RIFF" && f.fourcc(8) == "WEBP" -> webpRegions(f)
        f.fourcc(4) == "ftyp" -> isoRegions(f)
        else -> null
    } ?: listOf(Span(0, f.size))

    /** Where a JPEG's picture data starts, after its EXIF and XMP; null for one that doesn't read as one. */
    private fun jpegHead(f: Bytes, start: Int): Int? {
        var at = start + 2
        while (at + 4 <= f.size) {
            if (f[at] != 0xff) return null
            val marker = f[at + 1]
            when {
                marker == 0xff -> at++
                marker == 0xda || marker == 0xd9 -> return at
                marker == 0x01 || marker in 0xd0..0xd8 -> at += 2
                else -> {
                    val length = f.u16(at + 2)
                    if (length < 2) return null
                    at += 2 + length
                }
            }
        }
        return null
    }

    /** Its head, and the heads of the other pictures its MPF index lists (an HDR photo's gain map). */
    private fun jpegRegions(f: Bytes): List<Span>? {
        val head = jpegHead(f, 0) ?: return null
        val regions = mutableListOf(Span(0, head))
        val t = (f.find("MPF\u0000", 0, head) ?: return regions) + 4
        if (!isTiff(f, t)) return regions
        val little = f[t] == 0x49
        val ifd = (ownDirectory(f, t) as? Gps.At) ?: return null
        for (i in 0 until ifd.count) {
            val e = ifd.at + 2 + i * 12
            if (f.u16(e, little) != 0xb002) continue
            val entries = t + f.u32(e + 8, little)
            val n = f.u32(e + 4, little) / 16
            if (!f.inside(entries, n * 16)) return null
            for (k in 1 until n.toInt()) {
                val offset = f.u32(entries.toInt() + k * 16 + 8, little)
                if (offset == 0L) continue
                if (!f.inside(t + offset, 2)) return null
                val at = (t + offset).toInt()
                if (!isJpeg(f, at)) return null
                regions += Span(at, jpegHead(f, at) ?: return null)
            }
        }
        return regions
    }

    private fun pngRegions(f: Bytes): List<Span>? {
        val regions = mutableListOf<Span>()
        var at = 8
        while (at + 12 <= f.size) {
            val length = f.u32(at)
            val type = f.fourcc(at + 4)
            if (!f.inside(at.toLong(), 12 + length)) return null
            if (type in setOf("eXIf", "iTXt", "tEXt", "zTXt")) regions += Span(at + 4, at + 8 + length.toInt())
            if (type == "IEND") return regions
            at += 12 + length.toInt()
        }
        return null
    }

    private fun webpRegions(f: Bytes): List<Span>? {
        val regions = mutableListOf<Span>()
        var at = 12
        while (at + 8 <= f.size) {
            val length = f.u32(at + 4, true)
            if (!f.inside(at.toLong(), 8 + length)) return null
            if (f.fourcc(at) in setOf("EXIF", "XMP ")) regions += Span(at, at + 8 + length.toInt())
            at += 8 + length.toInt() + (length.toInt() and 1)
        }
        return regions
    }

    private class Box(val type: String, val start: Int, val body: Int, val end: Int)

    /** An ISO media file's boxes in a span; null when they don't read, or with `partly` those before that. */
    private fun boxes(f: Bytes, start: Int, end: Int, partly: Boolean = false): List<Box>? {
        val found = mutableListOf<Box>()
        var at = start
        while (at + 8 <= end) {
            var size = f.u32(at)
            var header = 8
            if (size == 1L) {
                size = f.u64(at + 8)
                header = 16
            } else if (size == 0L) size = (end - at).toLong()
            if (size < header || size > end - at) return if (partly) found else null
            found += Box(f.fourcc(at + 4), at, at + header, at + size.toInt())
            at += size.toInt()
        }
        return found
    }

    /** A HEIC's or AVIF's meta box, and its Exif and XMP items, wherever its item locations put them. */
    private fun isoRegions(f: Bytes): List<Span>? {
        val meta = boxes(f, 0, f.size)?.firstOrNull { it.type == "meta" } ?: return null
        val inner = boxes(f, meta.body + 4, meta.end) ?: return null
        val iinf = inner.firstOrNull { it.type == "iinf" } ?: return null
        val iloc = inner.firstOrNull { it.type == "iloc" } ?: return null
        val wanted = HashSet<Long>()
        for (x in boxes(f, iinf.body + 4 + (if (f[iinf.body] == 0) 2 else 4), iinf.end) ?: return null) {
            if (x.type != "infe" || f[x.body] < 2) continue
            val short = f[x.body] == 2
            if (f.fourcc(x.body + (if (short) 8 else 10)) in setOf("Exif", "mime")) wanted += f.uint(x.body + 4, if (short) 2 else 4)!!
        }
        val regions = mutableListOf(Span(meta.start, meta.end))
        val v = f[iloc.body]
        val methods = v == 1 || v == 2
        val wide = if (v < 2) 2 else 4
        var at = iloc.body + 4
        val offsetSize = f[at] shr 4
        val lengthSize = f[at] and 15
        val baseSize = f[at + 1] shr 4
        val indexSize = if (methods) f[at + 1] and 15 else 0
        at += 2
        var left = f.uint(at, wide)!!
        at += wide
        while (left-- > 0) {
            if (at > iloc.end) return null
            val id = f.uint(at, wide)!!
            at += wide
            val method = if (methods) f[at + 1] and 15 else 0
            at += if (methods) 4 else 2
            val base = f.uint(at, baseSize) ?: return null
            at += baseSize
            val extents = f.u16(at)
            at += 2
            for (k in 0 until extents) {
                if (at > iloc.end) return null
                at += indexSize
                val offset = f.uint(at, offsetSize)
                at += offsetSize
                val length = f.uint(at, lengthSize)
                at += lengthSize
                // In the meta box's own data (method 1), it's covered already; any other way isn't read here.
                if (id !in wanted || method == 1) continue
                if (method != 0 || offset == null || length == null || !f.inside(base + offset, length)) return null
                val from = (base + offset).toInt()
                regions += Span(from, if (length > 0) from + length.toInt() else f.size)
            }
        }
        return regions
    }

    // What says where

    private fun tiffStarts(f: Bytes, regions: List<Span>): Set<Int> {
        val starts = linkedSetOf<Int>()
        for (r in regions) {
            if (r.from == 0 && (isTiff(f, 0) || isRawTiff(f))) starts += 0
            for ((mark, skip) in listOf("Exif\u0000\u0000" to 6, "eXIf" to 4, "EXIF" to 8))
                for (i in f.all(mark, r.from, r.to)) if (isTiff(f, i + skip)) starts += i + skip
        }
        return starts
    }

    /** Canon's CR3 keeps its GPS in a box of its own (CMT4), a TIFF whose own directory is the GPS one. */
    private fun cr3Gps(f: Bytes): List<Int> {
        if (!isCr3(f)) return emptyList()
        fun within(from: Int, to: Int, type: String) = boxes(f, from, to).orEmpty().filter { it.type == type }
        return within(0, f.size, "moov").flatMap { within(it.body, it.end, "uuid") }.flatMap { within(it.body + 16, it.end, "CMT4") }.map { it.body }.filter { isTiff(f, it) }
    }

    private sealed interface Gps {
        data object None : Gps
        data object Unreadable : Gps
        class At(val at: Int, val count: Int) : Gps
    }

    private fun directory(f: Bytes, at: Long, little: Boolean): Gps {
        if (!f.inside(at, 2)) return Gps.Unreadable
        val count = f.u16(at.toInt(), little)
        return if (f.inside(at + 2, count * 12L)) Gps.At(at.toInt(), count) else Gps.Unreadable
    }

    private fun ownDirectory(f: Bytes, t: Int): Gps = (f[t] == 0x49).let { directory(f, t + f.u32(t + 4, it), it) }

    private fun gpsOf(f: Bytes, t: Int): Gps {
        val ifd = ownDirectory(f, t) as? Gps.At ?: return Gps.Unreadable
        val little = f[t] == 0x49
        for (i in 0 until ifd.count) {
            val e = ifd.at + 2 + i * 12
            if (f.u16(e, little) == 0x8825) return directory(f, t + f.u32(e + 8, little), little)
        }
        return Gps.None
    }

    private val SIZES = intArrayOf(1, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8)

    private fun empty(f: Bytes, t: Int, gps: Gps.At) {
        val little = f[t] == 0x49
        for (k in 0 until gps.count) {
            val e = gps.at + 2 + k * 12
            val size = (SIZES.getOrNull(f.u16(e + 2, little)) ?: 1) * f.u32(e + 4, little)
            val at = t + f.u32(e + 8, little)
            if (size > 4 && f.inside(at, size)) f.write(at.toInt(), 0, size.toInt())
            f.write(e, 0, 12)
        }
        f.write(gps.at, 0, 2)
    }

    private val XMP_FIELD = Regex("""GPS(?:Latitude|Longitude|Altitude|DestLatitude|DestLongitude|DestBearing|ImgDirection|Speed|TimeStamp)(Ref)?\s*(?:=\s*"([^"]*)"|>([^<]*)<)""")

    /** Each GPS field's value in the file's XMP, and whether it's only a reference (N, E). */
    private fun xmpFields(f: Bytes, regions: List<Span>): List<Pair<Span, Boolean>> {
        val out = mutableListOf<Pair<Span, Boolean>>()
        for (r in regions) {
            var from = r.from
            while (true) {
                val start = listOf("<x:xmpmeta", "<rdf:RDF").mapNotNull { f.find(it, from, r.to) }.minOrNull() ?: break
                val end = listOf("</x:xmpmeta>", "</rdf:RDF>").mapNotNull { c -> f.find(c, start, r.to)?.plus(c.length) }.maxOrNull() ?: r.to
                // Latin-1, so each character is one byte, where it was.
                for (m in XMP_FIELD.findAll(String(f.b, start, end - start, Charsets.ISO_8859_1))) {
                    val value = (m.groups[2] ?: m.groups[3] ?: continue).range
                    out += Span(start + value.first, start + value.last + 1) to (m.groups[1] != null)
                }
                from = end
            }
        }
        return out
    }

    /** The bytes saying where the clip a motion photo carries was shot: after a JPEG's picture, or in a HEIC's own box. */
    private fun clipRanges(f: Bytes, regions: List<Span>): List<Span> {
        val starts = mutableListOf<Int>()
        fun ftyps(from: Int, to: Int) = f.all("ftyp", from, to).filter { it >= from + 4 }.forEach { starts += it - 4 }
        if (isJpeg(f)) {
            val head = regions[0].to
            if (f.fourcc(f.size - 4) == "SEFT" || listOf("MotionPhoto", "MicroVideo").any { f.find(it, 0, head) != null }) ftyps(if (head < f.size) head else 0, f.size)
        } else if (f.fourcc(4) == "ftyp" && !isCr3(f)) {
            for (x in boxes(f, 0, f.size).orEmpty()) if (x.type == "mpvd" || x.type == "sefd") ftyps(x.body, x.end)
        }
        return starts.flatMap { at -> boxes(f, at, f.size, partly = true).orEmpty().filter { it.type == "moov" }.flatMap { moovRanges(f, it.body, it.end) } }
    }

    /** The bytes of a movie's header box saying where it was shot: an iPhone's metadata keys, Android's `©xyz`, 3GPP's `loci`. */
    private fun moovRanges(f: Bytes, body: Int, end: Int): List<Span> {
        val out = mutableListOf<Span>()
        fun add(from: Int, to: Int) { if (from < to) out += Span(from, to) }
        fun inner(from: Int, to: Int) = boxes(f, from, to, partly = true).orEmpty()
        fun visit(list: List<Box>) {
            for (x in list) when (x.type) {
                "udta" -> visit(inner(x.body, x.end))
                "©xyz" -> add(x.body + 4, minOf(x.end, x.body + 4 + f.u16(x.body)))
                "loci" -> add(x.body + 6, x.end)
                "meta" -> {
                    // QuickTime's isn't a full box, ISO's is: its contents start 4 bytes on.
                    val parts = inner(if (f.fourcc(x.body + 4) == "hdlr") x.body else x.body + 4, x.end)
                    val keys = parts.firstOrNull { it.type == "keys" } ?: continue
                    val ilst = parts.firstOrNull { it.type == "ilst" } ?: continue
                    val names = inner(keys.body + 8, keys.end).map { String(f.b, it.body, it.end - it.body, Charsets.ISO_8859_1) }
                    for (item in inner(ilst.body, ilst.end)) {
                        val name = names.getOrNull((f.u32(item.start + 4) - 1).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()) ?: continue
                        if (!name.startsWith("com.apple.quicktime.location.")) continue
                        inner(item.body, item.end).firstOrNull { it.type == "data" }?.let { add(it.body + 8, it.end) }
                    }
                }
            }
        }
        visit(inner(body, end))
        return out
    }

    private fun says(f: Bytes, regions: List<Span>): Boolean {
        fun holds(gps: Gps) = gps is Gps.At && gps.count > 0
        if (tiffStarts(f, regions).any { holds(gpsOf(f, it)) } || cr3Gps(f).any { holds(ownDirectory(f, it)) }) return true
        if (xmpFields(f, regions).any { (r, ref) -> !ref && (r.from until r.to).any { f[it] > 0x20 } }) return true
        return clipRanges(f, regions).any { r -> (r.from until r.to).any { f[it] != 0x20 && f[it] != 0 } }
    }
}

/**
 * What's kept of where a photo was taken (`photo_places`), for whoever added it: the point, and what was taken out of
 * its files before they were sealed, by attachment ID. Either may be missing.
 */
data class PlaceRecord(val place: PhotoPlace?, val patches: Map<String, PlacePatch> = emptyMap()) {
    val isEmpty get() = place == null && patches.values.all { it.isEmpty() }

    val jsonString: String get() {
        val o = linkedMapOf<String, JsonElement>()
        place?.let { o["lat"] = j(it.lat); o["lng"] = j(it.lng) }
        val taken = patches.filterValues { it.isNotEmpty() }
        if (taken.isNotEmpty()) o["patches"] = JsonObject(taken.mapValues { (_, p) -> JsonArray(p.map { JsonArray(listOf(j(it.at.toLong()), j(Base64.getEncoder().encodeToString(it.was)))) }) })
        return JsonObject(o).toString()
    }

    companion object {
        fun parse(text: String): PlaceRecord? {
            val v = runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject ?: return null
            val patches = (v["patches"] as? JsonObject).orEmpty().mapValues { (_, runs) ->
                (runs as? JsonArray).orEmpty().mapNotNull { run ->
                    val pair = run as? JsonArray ?: return@mapNotNull null
                    val at = pair.getOrNull(0).double?.takeIf { it >= 0 && it <= Int.MAX_VALUE } ?: return@mapNotNull null
                    val was = pair.getOrNull(1).str?.let { s -> runCatching { Base64.getDecoder().decode(s) }.getOrNull() } ?: return@mapNotNull null
                    PlaceRun(at.toInt(), was)
                }
            }
            val lat = v["lat"].double
            val lng = v["lng"].double
            val place = if (lat != null && lng != null && lat in -90.0..90.0 && lng in -180.0..180.0 && lat.isFinite() && lng.isFinite()) PhotoPlace(lat, lng) else null
            return PlaceRecord(place, patches)
        }
    }
}
