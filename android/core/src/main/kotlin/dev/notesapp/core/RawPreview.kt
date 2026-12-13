package dev.notesapp.core

/**
 * Camera RAW photo preview extraction (DNG, CR3, CR2, NEF, ARW, RAF, ORF, RW2, PEF, SRW and similar), matching web's
 * `src/photos/raw.ts`: extracts the largest embedded JPEG preview on-device for the shown copy while keeping the
 * untouched RAW file as the original.
 */
object RawPreview {
    private val RAW_MIME_BY_EXT: Map<String, String> = mapOf(
        "dng" to "image/x-adobe-dng",
        "cr2" to "image/x-canon-cr2",
        "cr3" to "image/x-canon-cr3",
        "nef" to "image/x-nikon-nef",
        "nrw" to "image/x-nikon-nrw",
        "arw" to "image/x-sony-arw",
        "raf" to "image/x-fuji-raf",
        "orf" to "image/x-olympus-orf",
        "rw2" to "image/x-panasonic-rw2",
        "pef" to "image/x-pentax-pef",
        "srw" to "image/x-samsung-srw",
        "erf" to "image/x-epson-erf",
        "3fr" to "image/x-hasselblad-3fr",
        "iiq" to "image/x-phaseone-iiq",
        "mrw" to "image/x-minolta-mrw",
        "raw" to "image/x-dcraw",
    )

    private val RAW_MIMES: Set<String> = RAW_MIME_BY_EXT.values.toSet() + setOf(
        "image/dng",
        "image/x-raw",
        "image/x-sony-sr2",
        "image/x-sony-srf",
    )

    private val TYPE_SIZE: Map<Int, Int> = mapOf(
        1 to 1, 2 to 1, 3 to 2, 4 to 4, 5 to 8, 6 to 1,
        7 to 1, 8 to 2, 9 to 4, 10 to 8, 11 to 4, 12 to 8, 13 to 4,
    )

    private const val MIN_JPEG_BYTES = 128
    private const val FALLBACK_SCAN_LIMIT = 16 * 1024 * 1024

    /** The largest embedded JPEG found in a RAW file, with the container's orientation and sensor size when known. */
    class Extracted(
        val jpeg: ByteArray,
        val orientation: Int? = null,
        val sourceWidth: Int? = null,
        val sourceHeight: Int? = null,
    )

    private fun extOf(name: String?): String? {
        if (name.isNullOrBlank()) return null
        val dot = name.lastIndexOf('.')
        if (dot < 0 || dot == name.length - 1) return null
        val ext = name.substring(dot + 1).lowercase()
        return ext.takeIf { it in RAW_MIME_BY_EXT }
    }

    /** Whether a MIME type or filename identifies a camera RAW photo. */
    fun isRawMimeOrName(mime: String? = null, name: String? = null): Boolean {
        val clean = mime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        return (clean.isNotEmpty() && clean in RAW_MIMES) || extOf(name) != null
    }

    /** Resolves a camera RAW MIME type (`image/x-*`) from name, MIME, or container magic bytes; null if not RAW. */
    fun rawMime(mime: String? = null, name: String? = null, head: ByteArray? = null): String? {
        extOf(name)?.let { return RAW_MIME_BY_EXT[it] }
        val clean = mime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        if (clean.isNotEmpty() && clean in RAW_MIMES) return clean
        if (head != null) return rawMimeFromBytes(head)
        return null
    }

    /** Extracts the largest embedded JPEG preview from a camera RAW file, or null when none can be found. */
    fun extract(bytes: ByteArray): Extracted? =
        previewFromRaf(bytes) ?: previewFromCr3(bytes) ?: previewFromTiff(bytes) ?: scanEmbeddedJpeg(bytes)

    /** Whether a JPEG's own EXIF APP1 segment already carries an Orientation tag (`0x0112`). */
    fun jpegHasOrientation(jpeg: ByteArray): Boolean {
        if (jpeg.size < 20 || u8(jpeg, 0) != 0xFF || u8(jpeg, 1) != 0xD8) return false
        var at = 2
        while (at + 4 <= jpeg.size && u8(jpeg, at) == 0xFF) {
            val marker = u8(jpeg, at + 1)
            if (marker == 0xDA || marker == 0xD9) return false
            val len = u16be(jpeg, at + 2)
            if (len < 2 || at + 2 + len > jpeg.size) return false
            if (marker == 0xE1 && len >= 16 && fourcc(jpeg, at + 4) == "Exif" && u8(jpeg, at + 8) == 0 && u8(jpeg, at + 9) == 0) {
                val t = at + 10
                val little = tiffOrder(jpeg, t) ?: return false
                val ifdOff = u32(jpeg, t + 4, little)
                val ifd = t + ifdOff.toInt()
                val segEnd = at + 2 + len
                if (ifdOff >= 8 && ifd >= t && ifd + 2 <= segEnd) {
                    val count = u16(jpeg, ifd, little)
                    for (i in 0 until count) {
                        val entry = ifd + 2 + i * 12
                        if (entry + 12 > segEnd) break
                        if (u16(jpeg, entry, little) == 0x0112) return true
                    }
                }
            }
            at += 2 + len
        }
        return false
    }

    private fun u8(b: ByteArray, at: Int): Int = b[at].toInt() and 0xFF
    private fun u16be(b: ByteArray, at: Int): Int = (u8(b, at) shl 8) or u8(b, at + 1)
    private fun u16le(b: ByteArray, at: Int): Int = u8(b, at) or (u8(b, at + 1) shl 8)
    private fun u16(b: ByteArray, at: Int, little: Boolean): Int = if (little) u16le(b, at) else u16be(b, at)
    private fun u32be(b: ByteArray, at: Int): Long =
        (u8(b, at).toLong() shl 24) or (u8(b, at + 1).toLong() shl 16) or (u8(b, at + 2).toLong() shl 8) or u8(b, at + 3).toLong()
    private fun u32le(b: ByteArray, at: Int): Long =
        u8(b, at).toLong() or (u8(b, at + 1).toLong() shl 8) or (u8(b, at + 2).toLong() shl 16) or (u8(b, at + 3).toLong() shl 24)
    private fun u32(b: ByteArray, at: Int, little: Boolean): Long = if (little) u32le(b, at) else u32be(b, at)
    private fun fourcc(b: ByteArray, at: Int): String =
        charArrayOf(u8(b, at).toChar(), u8(b, at + 1).toChar(), u8(b, at + 2).toChar(), u8(b, at + 3).toChar()).concatToString()

    private fun isJpegAt(b: ByteArray, offset: Long, length: Long): Boolean {
        if (offset < 0 || length < MIN_JPEG_BYTES || offset + length > b.size.toLong()) return false
        val at = offset.toInt()
        return u8(b, at) == 0xFF && u8(b, at + 1) == 0xD8 && u8(b, at + 2) == 0xFF
    }

    private fun isFujiRaf(b: ByteArray): Boolean {
        if (b.size < 96) return false
        val sig = "FUJIFILMCCD-RAW "
        for (i in sig.indices) if (u8(b, i) != sig[i].code) return false
        return true
    }

    private fun isCanonCr3(b: ByteArray): Boolean {
        if (b.size < 16 || fourcc(b, 4) != "ftyp") return false
        if (fourcc(b, 8) == "crx ") return true
        val rawSize = u32be(b, 0)
        val limit = if (rawSize == 0L) b.size else minOf(b.size.toLong(), rawSize).toInt()
        var at = 16
        while (at + 4 <= limit) {
            if (fourcc(b, at) == "crx ") return true
            at += 4
        }
        return false
    }

    /** Returns `true` for little-endian TIFF/ORF/RW2, `false` for big-endian TIFF, or `null` if not TIFF. */
    private fun tiffOrder(b: ByteArray, at: Int = 0): Boolean? {
        if (at + 8 > b.size) return null
        if (u8(b, at) == 0x49 && u8(b, at + 1) == 0x49) {
            val magic = u16le(b, at + 2)
            if (magic == 42 || magic == 0x4F52 || magic == 0x0055) return true
        }
        if (u8(b, at) == 0x4D && u8(b, at + 1) == 0x4D && u8(b, at + 2) == 0 && u8(b, at + 3) == 42) return false
        return null
    }

    private fun rawMimeFromBytes(b: ByteArray): String? {
        if (isFujiRaf(b)) return "image/x-fuji-raf"
        if (isCanonCr3(b)) return "image/x-canon-cr3"
        if (b.size >= 4 && u8(b, 0) == 0x49 && u8(b, 1) == 0x49) {
            when (u16le(b, 2)) {
                0x4F52 -> return "image/x-olympus-orf"
                0x0055 -> return "image/x-panasonic-rw2"
            }
        }
        return null
    }

    private fun previewFromRaf(b: ByteArray): Extracted? {
        if (!isFujiRaf(b)) return null
        val offset = u32be(b, 84)
        val length = u32be(b, 88)
        if (!isJpegAt(b, offset, length)) return null
        val at = offset.toInt()
        return Extracted(jpeg = b.copyOfRange(at, at + length.toInt()))
    }

    private data class IsoBox(val type: String, val body: Int, val end: Int)

    private fun isoBoxes(b: ByteArray, start: Int, end: Int): List<IsoBox> {
        val out = mutableListOf<IsoBox>()
        var at = start
        while (at + 8 <= end) {
            var size = u32be(b, at)
            var header = 8
            if (size == 1L) {
                if (at + 16 > end) break
                val hi = u32be(b, at + 8)
                val lo = u32be(b, at + 12)
                if (hi > Int.MAX_VALUE / 2) break
                size = (hi shl 32) or lo
                header = 16
            } else if (size == 0L) {
                size = (end - at).toLong()
            }
            if (size < header || at.toLong() + size > end.toLong()) break
            val boxEnd = (at.toLong() + size).toInt()
            out.add(IsoBox(fourcc(b, at + 4), at + header, boxEnd))
            at = boxEnd
        }
        return out
    }

    private fun previewFromCr3(b: ByteArray): Extracted? {
        if (!isCanonCr3(b)) return null
        val moov = isoBoxes(b, 0, b.size).firstOrNull { it.type == "moov" } ?: return null
        var bestOff = -1
        var bestLen = 0
        fun consider(offset: Long, length: Long) {
            if (isJpegAt(b, offset, length) && length > bestLen) {
                bestOff = offset.toInt()
                bestLen = length.toInt()
            }
        }
        for (child in isoBoxes(b, moov.body, moov.end)) {
            if (child.type == "uuid" && child.body + 16 < child.end) {
                for (sub in isoBoxes(b, child.body + 16, child.end)) {
                    if (sub.type == "PRVW" && sub.body + 16 < sub.end) {
                        consider((sub.body + 16).toLong(), u32be(b, sub.body + 12))
                    }
                }
            } else if (child.type == "trak") {
                val mdia = isoBoxes(b, child.body, child.end).firstOrNull { it.type == "mdia" } ?: continue
                val minf = isoBoxes(b, mdia.body, mdia.end).firstOrNull { it.type == "minf" } ?: continue
                val stbl = isoBoxes(b, minf.body, minf.end).firstOrNull { it.type == "stbl" } ?: continue
                val subs = isoBoxes(b, stbl.body, stbl.end)
                val stsz = subs.firstOrNull { it.type == "stsz" } ?: continue
                val stco = subs.firstOrNull { it.type == "stco" }
                val co64 = subs.firstOrNull { it.type == "co64" }
                if (stco == null && co64 == null) continue
                val sampleSize = if (stsz.body + 12 <= stsz.end) {
                    val uniform = u32be(b, stsz.body + 4)
                    if (uniform > 0L) uniform else if (stsz.body + 16 <= stsz.end) u32be(b, stsz.body + 12) else 0L
                } else 0L
                val offset = when {
                    stco != null && stco.body + 12 <= stco.end && u32be(b, stco.body + 4) >= 1L -> u32be(b, stco.body + 8)
                    co64 != null && co64.body + 16 <= co64.end && u32be(b, co64.body + 4) >= 1L ->
                        (u32be(b, co64.body + 8) shl 32) or u32be(b, co64.body + 12)
                    else -> 0L
                }
                if (offset > 0L && sampleSize > 0L) consider(offset, sampleSize)
            }
        }
        return if (bestOff >= 0) Extracted(jpeg = b.copyOfRange(bestOff, bestOff + bestLen)) else null
    }

    private fun previewFromTiff(b: ByteArray): Extracted? {
        val little = tiffOrder(b, 0) ?: return null

        fun readInts(entry: Int): List<Long> {
            val type = u16(b, entry + 2, little)
            val count = u32(b, entry + 4, little)
            val size = TYPE_SIZE[type] ?: return emptyList()
            if (count == 0L || count > 64L) return emptyList()
            val total = size.toLong() * count
            val at = if (total <= 4L) (entry + 8).toLong() else u32(b, entry + 8, little)
            if (at < 0L || at + total > b.size.toLong()) return emptyList()
            val base = at.toInt()
            val out = ArrayList<Long>(count.toInt())
            for (i in 0 until count.toInt()) {
                val p = base + i * size
                when (type) {
                    3 -> out.add(u16(b, p, little).toLong())
                    4, 13 -> out.add(u32(b, p, little))
                    1 -> out.add(u8(b, p).toLong())
                }
            }
            return out
        }

        var bestOff = -1
        var bestLen = 0
        var orientation: Int? = null
        var maxPixels = 0L
        var sourceW: Int? = null
        var sourceH: Int? = null
        val seen = HashSet<Int>()

        fun consider(offset: Long, length: Long) {
            if (isJpegAt(b, offset, length) && length > bestLen) {
                bestOff = offset.toInt()
                bestLen = length.toInt()
            }
        }

        val firstIfd = u32(b, 4, little)
        val queue = ArrayDeque<Pair<Int, Boolean>>()
        if (firstIfd >= 8L && firstIfd < b.size.toLong()) queue.addLast(firstIfd.toInt() to true)

        while (queue.isNotEmpty() && seen.size < 64) {
            val (at, root) = queue.removeFirst()
            if (!seen.add(at) || at + 2 > b.size) continue
            val count = u16(b, at, little)
            if (count > 512 || at + 2 + count * 12 > b.size) continue

            var jpegOff = 0L
            var jpegLen = 0L
            var stripOff = 0L
            var stripLen = 0L
            var compression = 0L
            var width = 0L
            var height = 0L

            for (i in 0 until count) {
                val e = at + 2 + i * 12
                val tag = u16(b, e, little)
                val type = u16(b, e + 2, little)
                val cnt = u32(b, e + 4, little)
                when {
                    tag == 0x002E && (type == 7 || type == 1) && cnt > MIN_JPEG_BYTES -> consider(u32(b, e + 8, little), cnt)
                    tag == 0x0100 -> width = readInts(e).firstOrNull() ?: 0L
                    tag == 0x0101 -> height = readInts(e).firstOrNull() ?: 0L
                    tag == 0x0103 -> compression = readInts(e).firstOrNull() ?: 0L
                    tag == 0x0111 -> stripOff = readInts(e).firstOrNull() ?: 0L
                    tag == 0x0112 && root && orientation == null -> {
                        val o = readInts(e).firstOrNull()?.toInt()
                        if (o != null && o in 1..8) orientation = o
                    }
                    tag == 0x0117 -> stripLen = readInts(e).firstOrNull() ?: 0L
                    tag == 0x014A -> for (sub in readInts(e)) if (sub >= 8L && sub < b.size.toLong()) queue.addLast(sub.toInt() to false)
                    tag == 0x0201 -> jpegOff = readInts(e).firstOrNull() ?: 0L
                    tag == 0x0202 -> jpegLen = readInts(e).firstOrNull() ?: 0L
                }
            }

            if (jpegOff > 0L && jpegLen > 0L) consider(jpegOff, jpegLen)
            if (stripOff > 0L && stripLen > 0L && (compression == 6L || compression == 7L || isJpegAt(b, stripOff, stripLen))) {
                consider(stripOff, stripLen)
            }
            if (width > 0L && height > 0L && width * height > maxPixels) {
                maxPixels = width * height
                sourceW = width.toInt()
                sourceH = height.toInt()
            }

            val nextPos = at + 2 + count * 12
            if (nextPos + 4 <= b.size) {
                val next = u32(b, nextPos, little)
                if (next >= 8L && next < b.size.toLong()) queue.addLast(next.toInt() to false)
            }
        }

        return if (bestOff >= 0) Extracted(b.copyOfRange(bestOff, bestOff + bestLen), orientation, sourceW, sourceH) else null
    }

    private fun scanEmbeddedJpeg(b: ByteArray): Extracted? {
        var bestOff = -1
        var bestLen = 0
        var at = 0
        val limit = minOf(b.size, FALLBACK_SCAN_LIMIT)
        while (at + 4 < limit) {
            var start = -1
            for (i in at until limit - 3) {
                if (u8(b, i) == 0xFF) {
                    start = i
                    break
                }
            }
            if (start < 0) break
            val b1 = u8(b, start + 1)
            val b2 = u8(b, start + 2)
            val b3 = u8(b, start + 3)
            if (b1 == 0xD8 && b2 == 0xFF && (b3 == 0xE0 || b3 == 0xE1 || b3 == 0xDB)) {
                var p = start + 2
                var valid = false
                while (p + 4 <= b.size && u8(b, p) == 0xFF) {
                    val m = u8(b, p + 1)
                    if (m == 0xDA) {
                        valid = true
                        p += 2 + u16be(b, p + 2)
                        break
                    }
                    if (m == 0xD9) break
                    if (m == 0x01 || m in 0xD0..0xD8) {
                        p += 2
                        continue
                    }
                    val len = u16be(b, p + 2)
                    if (len < 2 || p + 2 + len > b.size) break
                    p += 2 + len
                }
                if (valid) {
                    var eoi = -1
                    for (k in p until b.size - 1) {
                        if (u8(b, k) == 0xFF && u8(b, k + 1) == 0xD9) {
                            eoi = k + 2
                            break
                        }
                    }
                    if (eoi > start + MIN_JPEG_BYTES) {
                        val len = eoi - start
                        if (len > bestLen) {
                            bestOff = start
                            bestLen = len
                        }
                        at = eoi
                        continue
                    }
                }
            }
            at = start + 1
        }
        return if (bestOff >= 0) Extracted(jpeg = b.copyOfRange(bestOff, bestOff + bestLen)) else null
    }
}
