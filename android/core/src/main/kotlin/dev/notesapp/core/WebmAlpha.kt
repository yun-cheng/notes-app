package dev.notesapp.core

import java.io.ByteArrayOutputStream

/**
 * Pure-Kotlin Matroska/WebM EBML parser for Telegram `.webm` video stickers carrying a VP9 alpha channel
 * (`AlphaMode = 1` + `BlockGroup` -> `Block` color frame + `BlockAdditions/BlockMore/BlockAdditional` alpha frame),
 * plus a minimal RIFF Animated WebP (`VP8X` + `ANIM` + `ANMF`) muxer for native transparent playback on Android.
 */
object WebmAlpha {
    data class Frame(
        val ptsMs: Long,
        val colorPacket: ByteArray,
        val alphaPacket: ByteArray?,
    )

    data class ParsedWebm(
        val width: Int,
        val height: Int,
        val hasAlpha: Boolean,
        val frames: List<Frame>,
    )

    // Matroska / WebM EBML element IDs
    private const val ID_SEGMENT = 0x18538067L
    private const val ID_INFO = 0x1549A966L
    private const val ID_TIMECODE_SCALE = 0x2AD7B1L
    private const val ID_TRACKS = 0x1654AE6BL
    private const val ID_TRACK_ENTRY = 0xAEL
    private const val ID_TRACK_NUMBER = 0xD7L
    private const val ID_TRACK_TYPE = 0x83L
    private const val ID_VIDEO = 0xE0L
    private const val ID_PIXEL_WIDTH = 0xB0L
    private const val ID_PIXEL_HEIGHT = 0xBAL
    private const val ID_ALPHA_MODE = 0x53C0L
    private const val ID_CLUSTER = 0x1F43B675L
    private const val ID_CLUSTER_TIMECODE = 0xE7L
    private const val ID_SIMPLE_BLOCK = 0xA3L
    private const val ID_BLOCK_GROUP = 0xA0L
    private const val ID_BLOCK = 0xA1L
    private const val ID_BLOCK_ADDITIONS = 0x75A1L
    private const val ID_BLOCK_MORE = 0xA6L
    private const val ID_BLOCK_ADD_ID = 0xEEL
    private const val ID_BLOCK_ADDITIONAL = 0xA5L

    /** Parses a WebM byte buffer into ordered video frames with optional VP9 alpha packets. */
    fun parse(data: ByteArray): ParsedWebm? {
        if (data.size < 16) return null
        var timecodeScaleNs = 1_000_000L
        var videoTrackNumber = -1
        var width = 0
        var height = 0
        var alphaMode = 0
        val frames = ArrayList<Frame>()

        fun readElementId(pos: Int, end: Int): Pair<Long, Int>? {
            if (pos >= end) return null
            val first = data[pos].toInt() and 0xFF
            if (first == 0) return null
            var mask = 0x80
            var len = 1
            while (len <= 4 && (first and mask) == 0) {
                mask = mask shr 1
                len++
            }
            if (len > 4 || pos + len > end) return null
            var id = 0L
            for (i in 0 until len) {
                id = (id shl 8) or (data[pos + i].toInt() and 0xFF).toLong()
            }
            return id to (pos + len)
        }

        fun readVintSize(pos: Int, end: Int): Pair<Long, Int>? {
            if (pos >= end) return null
            val first = data[pos].toInt() and 0xFF
            if (first == 0) return null
            var mask = 0x80
            var len = 1
            while (len <= 8 && (first and mask) == 0) {
                mask = mask shr 1
                len++
            }
            if (len > 8 || pos + len > end) return null
            var value = (first and (mask - 1)).toLong()
            var allOnes = value == (mask - 1).toLong()
            for (i in 1 until len) {
                val b = data[pos + i].toInt() and 0xFF
                value = (value shl 8) or b.toLong()
                if (b != 0xFF) allOnes = false
            }
            val size = if (allOnes) -1L else value
            return size to (pos + len)
        }

        fun readUInt(start: Int, end: Int): Long {
            var v = 0L
            for (i in start until end) v = (v shl 8) or (data[i].toInt() and 0xFF).toLong()
            return v
        }

        fun extractBlockPayload(start: Int, end: Int): Triple<Int, Int, ByteArray>? {
            val (trackVal, afterTrack) = readVintSize(start, end) ?: return null
            if (afterTrack + 3 > end) return null
            val relTime = ((data[afterTrack].toInt() shl 8) or (data[afterTrack + 1].toInt() and 0xFF)).toShort().toInt()
            val flags = data[afterTrack + 2].toInt() and 0xFF
            // Lacing bits (bits 1..2): Telegram stickers use no lacing (0).
            if ((flags and 0x06) != 0) return null
            val payloadStart = afterTrack + 3
            if (payloadStart >= end) return null
            return Triple(trackVal.toInt(), relTime, data.copyOfRange(payloadStart, end))
        }

        fun safeEnd(bodyStart: Int, sz: Long, end: Int): Int {
            if (sz < 0L) return end
            val sum = bodyStart.toLong() + sz
            return if (sum >= end.toLong()) end else sum.toInt()
        }

        val segmentChildIds = setOf(
            ID_INFO, ID_TRACKS, ID_CLUSTER,
            0x114D9B74L, // SeekHead
            0x1C53BB6BL, // Cues
            0x1941A469L, // Attachments
            0x1043A770L, // Chapters
            0x1254C367L, // Tags
        )

        fun parseTrackEntry(start: Int, end: Int) {
            var p = start
            var trackNum = -1
            var trackType = -1
            var w = 0
            var h = 0
            var alpha = 0
            while (p < end) {
                val (id, afterId) = readElementId(p, end) ?: break
                val (sz, bodyStart) = readVintSize(afterId, end) ?: break
                val bodyEnd = safeEnd(bodyStart, sz, end)
                if (bodyEnd <= p) break
                when (id) {
                    ID_TRACK_NUMBER -> trackNum = readUInt(bodyStart, bodyEnd).toInt()
                    ID_TRACK_TYPE -> trackType = readUInt(bodyStart, bodyEnd).toInt()
                    ID_VIDEO -> {
                        var vp = bodyStart
                        while (vp < bodyEnd) {
                            val (vid, vAfter) = readElementId(vp, bodyEnd) ?: break
                            val (vsz, vBody) = readVintSize(vAfter, bodyEnd) ?: break
                            val vEnd = safeEnd(vBody, vsz, bodyEnd)
                            if (vEnd <= vp) break
                            when (vid) {
                                ID_PIXEL_WIDTH -> w = readUInt(vBody, vEnd).toInt()
                                ID_PIXEL_HEIGHT -> h = readUInt(vBody, vEnd).toInt()
                                ID_ALPHA_MODE -> alpha = readUInt(vBody, vEnd).toInt()
                            }
                            vp = vEnd
                        }
                    }
                }
                p = bodyEnd
            }
            if (trackType == 1 && videoTrackNumber < 0) {
                videoTrackNumber = trackNum
                width = w
                height = h
                alphaMode = alpha
            }
        }

        fun parseBlockGroup(start: Int, end: Int, clusterTimecode: Long) {
            var p = start
            var block: Triple<Int, Int, ByteArray>? = null
            var alphaBytes: ByteArray? = null
            while (p < end) {
                val (id, afterId) = readElementId(p, end) ?: break
                val (sz, bodyStart) = readVintSize(afterId, end) ?: break
                val bodyEnd = safeEnd(bodyStart, sz, end)
                if (bodyEnd <= p) break
                when (id) {
                    ID_BLOCK -> block = extractBlockPayload(bodyStart, bodyEnd)
                    ID_BLOCK_ADDITIONS -> {
                        var ap = bodyStart
                        while (ap < bodyEnd) {
                            val (aid, aAfter) = readElementId(ap, bodyEnd) ?: break
                            val (asz, aBody) = readVintSize(aAfter, bodyEnd) ?: break
                            val aEnd = safeEnd(aBody, asz, bodyEnd)
                            if (aEnd <= ap) break
                            if (aid == ID_BLOCK_MORE) {
                                var mp = aBody
                                var addId = 1L
                                var payload: ByteArray? = null
                                while (mp < aEnd) {
                                    val (mid, mAfter) = readElementId(mp, aEnd) ?: break
                                    val (msz, mBody) = readVintSize(mAfter, aEnd) ?: break
                                    val mEnd = safeEnd(mBody, msz, aEnd)
                                    if (mEnd <= mp) break
                                    when (mid) {
                                        ID_BLOCK_ADD_ID -> addId = readUInt(mBody, mEnd)
                                        ID_BLOCK_ADDITIONAL -> payload = data.copyOfRange(mBody, mEnd)
                                    }
                                    mp = mEnd
                                }
                                if (addId == 1L && payload != null && payload.isNotEmpty()) {
                                    alphaBytes = payload
                                }
                            }
                            ap = aEnd
                        }
                    }
                }
                p = bodyEnd
            }
            val b = block ?: return
            if (videoTrackNumber >= 0 && b.first != videoTrackNumber) return
            val ptsMs = ((clusterTimecode + b.second) * timecodeScaleNs) / 1_000_000L
            frames.add(Frame(ptsMs = maxOf(0L, ptsMs), colorPacket = b.third, alphaPacket = alphaBytes))
        }

        /** Parses one Cluster and returns the byte offset right after it (handling unknown-size streamed clusters). */
        fun parseCluster(start: Int, end: Int, unknownSize: Boolean): Int {
            var p = start
            var clusterTimecode = 0L
            while (p < end) {
                val (id, afterId) = readElementId(p, end) ?: return end
                if (unknownSize && id in segmentChildIds) return p
                val (sz, bodyStart) = readVintSize(afterId, end) ?: return end
                val bodyEnd = safeEnd(bodyStart, sz, end)
                if (bodyEnd <= p) return end
                when (id) {
                    ID_CLUSTER_TIMECODE -> clusterTimecode = readUInt(bodyStart, bodyEnd)
                    ID_BLOCK_GROUP -> parseBlockGroup(bodyStart, bodyEnd, clusterTimecode)
                    ID_SIMPLE_BLOCK -> {
                        val b = extractBlockPayload(bodyStart, bodyEnd)
                        if (b != null && (videoTrackNumber < 0 || b.first == videoTrackNumber)) {
                            val ptsMs = ((clusterTimecode + b.second) * timecodeScaleNs) / 1_000_000L
                            frames.add(Frame(ptsMs = maxOf(0L, ptsMs), colorPacket = b.third, alphaPacket = null))
                        }
                    }
                }
                p = bodyEnd
            }
            return p
        }

        var pos = 0
        val limit = data.size
        while (pos < limit) {
            val (id, afterId) = readElementId(pos, limit) ?: break
            val (sz, bodyStart) = readVintSize(afterId, limit) ?: break
            val bodyEnd = safeEnd(bodyStart, sz, limit)
            if (bodyEnd <= pos) break
            if (id == ID_SEGMENT) {
                var sp = bodyStart
                while (sp < bodyEnd) {
                    val (sid, sAfter) = readElementId(sp, bodyEnd) ?: break
                    val (ssz, sBody) = readVintSize(sAfter, bodyEnd) ?: break
                    val sEnd = safeEnd(sBody, ssz, bodyEnd)
                    if (sEnd <= sp) break
                    sp = when (sid) {
                        ID_INFO -> {
                            var ip = sBody
                            while (ip < sEnd) {
                                val (iid, iAfter) = readElementId(ip, sEnd) ?: break
                                val (isz, iBody) = readVintSize(iAfter, sEnd) ?: break
                                val iEnd = safeEnd(iBody, isz, sEnd)
                                if (iEnd <= ip) break
                                if (iid == ID_TIMECODE_SCALE) {
                                    val sc = readUInt(iBody, iEnd)
                                    if (sc > 0L) timecodeScaleNs = sc
                                }
                                ip = iEnd
                            }
                            sEnd
                        }
                        ID_TRACKS -> {
                            var tp = sBody
                            while (tp < sEnd) {
                                val (tid, tAfter) = readElementId(tp, sEnd) ?: break
                                val (tsz, tBody) = readVintSize(tAfter, sEnd) ?: break
                                val tEnd = safeEnd(tBody, tsz, sEnd)
                                if (tEnd <= tp) break
                                if (tid == ID_TRACK_ENTRY) parseTrackEntry(tBody, tEnd)
                                tp = tEnd
                            }
                            sEnd
                        }
                        ID_CLUSTER -> parseCluster(sBody, sEnd, unknownSize = ssz < 0L)
                        else -> sEnd
                    }
                }
                break
            }
            pos = bodyEnd
        }

        if (frames.isEmpty()) return null
        val hasAlpha = alphaMode == 1 || frames.any { it.alphaPacket != null }
        return ParsedWebm(width = width, height = height, hasAlpha = hasAlpha, frames = frames)
    }

    /**
     * Muxes single-frame transparent WebP images (e.g. from Android `Bitmap.compress(WEBP_LOSSY/WEBP_LOSSLESS)`)
     * into a standard RIFF Animated WebP (`VP8X` + `ANIM` + `ANMF`) playable natively by `AnimatedImageDrawable`.
     */
    fun muxAnimatedWebp(width: Int, height: Int, frames: List<Pair<ByteArray, Int>>): ByteArray? {
        if (width <= 0 || height <= 0 || frames.isEmpty()) return null
        val body = ByteArrayOutputStream()

        fun writeLe16(out: ByteArrayOutputStream, v: Int) {
            out.write(v and 0xFF)
            out.write((v ushr 8) and 0xFF)
        }

        fun writeLe24(out: ByteArrayOutputStream, v: Int) {
            out.write(v and 0xFF)
            out.write((v ushr 8) and 0xFF)
            out.write((v ushr 16) and 0xFF)
        }

        fun writeLe32(out: ByteArrayOutputStream, v: Int) {
            out.write(v and 0xFF)
            out.write((v ushr 8) and 0xFF)
            out.write((v ushr 16) and 0xFF)
            out.write((v ushr 24) and 0xFF)
        }

        fun writeChunk(out: ByteArrayOutputStream, fourcc: String, payload: ByteArray) {
            out.write(fourcc.toByteArray(Charsets.US_ASCII))
            writeLe32(out, payload.size)
            out.write(payload)
            if ((payload.size and 1) != 0) out.write(0)
        }

        // VP8X header: flags = Alpha (0x10) | Animation (0x02) = 0x12
        val vp8x = ByteArrayOutputStream(10)
        vp8x.write(0x12)
        vp8x.write(0); vp8x.write(0); vp8x.write(0)
        writeLe24(vp8x, width - 1)
        writeLe24(vp8x, height - 1)
        writeChunk(body, "VP8X", vp8x.toByteArray())

        // ANIM chunk: transparent background (BGRA = 0), loop count = 0 (infinite)
        val anim = ByteArrayOutputStream(6)
        writeLe32(anim, 0)
        writeLe16(anim, 0)
        writeChunk(body, "ANIM", anim.toByteArray())

        var written = 0
        for ((webp, rawDurationMs) in frames) {
            val payload = extractSingleFrameWebpChunks(webp) ?: continue
            val dur = rawDurationMs.coerceIn(16, 10_000)
            val anmf = ByteArrayOutputStream(16 + payload.size)
            writeLe24(anmf, 0) // frame X / 2
            writeLe24(anmf, 0) // frame Y / 2
            writeLe24(anmf, width - 1)
            writeLe24(anmf, height - 1)
            writeLe24(anmf, dur)
            // Flags: bit 1 = Do not blend (1 -> replace canvas), bit 0 = Dispose to background (1)
            anmf.write(0x03)
            anmf.write(payload)
            writeChunk(body, "ANMF", anmf.toByteArray())
            written++
        }
        if (written == 0) return null

        val bodyBytes = body.toByteArray()
        val riff = ByteArrayOutputStream(12 + bodyBytes.size)
        riff.write("RIFF".toByteArray(Charsets.US_ASCII))
        writeLe32(riff, 4 + bodyBytes.size)
        riff.write("WEBP".toByteArray(Charsets.US_ASCII))
        riff.write(bodyBytes)
        return riff.toByteArray()
    }

    /** Strips the RIFF/WEBP wrapper and any VP8X chunk from a single-frame WebP, keeping only `ALPH`, `VP8 `, and `VP8L`. */
    internal fun extractSingleFrameWebpChunks(webp: ByteArray): ByteArray? {
        if (webp.size < 20) return null
        if (webp[0].toInt() != 'R'.code || webp[1].toInt() != 'I'.code || webp[2].toInt() != 'F'.code || webp[3].toInt() != 'F'.code) return null
        if (webp[8].toInt() != 'W'.code || webp[9].toInt() != 'E'.code || webp[10].toInt() != 'B'.code || webp[11].toInt() != 'P'.code) return null
        val out = ByteArrayOutputStream()
        var pos = 12
        while (pos + 8 <= webp.size) {
            val tag = String(webp, pos, 4, Charsets.US_ASCII)
            val size = (webp[pos + 4].toInt() and 0xFF) or
                ((webp[pos + 5].toInt() and 0xFF) shl 8) or
                ((webp[pos + 6].toInt() and 0xFF) shl 16) or
                ((webp[pos + 7].toInt() and 0xFF) shl 24)
            val padded = size + (size and 1)
            if (size < 0 || pos + 8 + size > webp.size) break
            if (tag == "ALPH" || tag == "VP8 " || tag == "VP8L") {
                out.write(webp, pos, 8 + size)
                if ((size and 1) != 0) out.write(0)
            }
            pos += 8 + padded
        }
        val res = out.toByteArray()
        return res.takeIf { it.isNotEmpty() }
    }
}
