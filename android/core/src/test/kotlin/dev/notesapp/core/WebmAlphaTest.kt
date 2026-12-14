package dev.notesapp.core

import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class WebmAlphaTest {
    private fun ebmlElement(idBytes: IntArray, payload: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (b in idBytes) out.write(b)
        val sz = payload.size
        when {
            sz < 0x7F -> out.write(0x80 or sz)
            sz < 0x3FFF -> {
                out.write(0x40 or (sz ushr 8))
                out.write(sz and 0xFF)
            }
            else -> error("test payload too large")
        }
        out.write(payload)
        return out.toByteArray()
    }

    private fun uintBytes(v: Int): ByteArray =
        if (v <= 0xFF) byteArrayOf(v.toByte()) else byteArrayOf((v ushr 8).toByte(), (v and 0xFF).toByte())

    private fun concat(vararg chunks: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (c in chunks) out.write(c)
        return out.toByteArray()
    }

    @Test
    fun `parses WebM tracks and BlockGroup color + BlockAdditional alpha frames`() {
        val video = ebmlElement(
            intArrayOf(0xE0),
            concat(
                ebmlElement(intArrayOf(0xB0), uintBytes(512)),
                ebmlElement(intArrayOf(0xBA), uintBytes(512)),
                ebmlElement(intArrayOf(0x53, 0xC0), uintBytes(1)),
            ),
        )
        val trackEntry = ebmlElement(
            intArrayOf(0xAE),
            concat(
                ebmlElement(intArrayOf(0xD7), uintBytes(1)),
                ebmlElement(intArrayOf(0x83), uintBytes(1)),
                video,
            ),
        )
        val tracks = ebmlElement(intArrayOf(0x16, 0x54, 0xAE, 0x6B), trackEntry)
        val info = ebmlElement(intArrayOf(0x15, 0x49, 0xA9, 0x66), ebmlElement(intArrayOf(0x2A, 0xD7, 0xB1), byteArrayOf(0x0F, 0x42, 0x40)))

        val colorPayload = byteArrayOf(0x11, 0x22, 0x33)
        val alphaPayload = byteArrayOf(0x44, 0x55)
        // Block: track=1 (0x81), relTime=33 (0x00, 0x21), flags=0x80 (keyframe, no lacing), then colorPayload
        val blockBytes = concat(byteArrayOf(0x81.toByte(), 0x00, 0x21, 0x80.toByte()), colorPayload)
        val blockMore = ebmlElement(
            intArrayOf(0xA6),
            concat(
                ebmlElement(intArrayOf(0xEE), uintBytes(1)),
                ebmlElement(intArrayOf(0xA5), alphaPayload),
            ),
        )
        val blockGroup = ebmlElement(
            intArrayOf(0xA0),
            concat(
                ebmlElement(intArrayOf(0xA1), blockBytes),
                ebmlElement(intArrayOf(0x75, 0xA1), blockMore),
            ),
        )
        val cluster = ebmlElement(
            intArrayOf(0x1F, 0x43, 0xB6, 0x75),
            concat(
                ebmlElement(intArrayOf(0xE7), uintBytes(100)),
                blockGroup,
            ),
        )
        val segment = ebmlElement(intArrayOf(0x18, 0x53, 0x80, 0x67), concat(info, tracks, cluster))
        val webm = concat(ebmlElement(intArrayOf(0x1A, 0x45, 0xDF, 0xA3), byteArrayOf(0)), segment)

        val parsed = WebmAlpha.parse(webm)
        assertNotNull(parsed)
        assertEquals(512, parsed.width)
        assertEquals(512, parsed.height)
        assertTrue(parsed.hasAlpha)
        assertEquals(1, parsed.frames.size)
        assertEquals(133L, parsed.frames[0].ptsMs)
        assertContentEquals(colorPayload, parsed.frames[0].colorPacket)
        assertContentEquals(alphaPayload, parsed.frames[0].alphaPacket)
    }

    @Test
    fun `muxAnimatedWebp builds valid RIFF WEBP VP8X ANIM ANMF container`() {
        fun singleWebp(tag: String, payload: ByteArray): ByteArray {
            val out = ByteArrayOutputStream()
            val padded = payload.size + (payload.size and 1)
            val riffSize = 4 + 8 + padded
            out.write("RIFF".toByteArray())
            out.write(riffSize and 0xFF); out.write((riffSize ushr 8) and 0xFF); out.write((riffSize ushr 16) and 0xFF); out.write((riffSize ushr 24) and 0xFF)
            out.write("WEBP".toByteArray())
            out.write(tag.toByteArray())
            out.write(payload.size and 0xFF); out.write((payload.size ushr 8) and 0xFF); out.write((payload.size ushr 16) and 0xFF); out.write((payload.size ushr 24) and 0xFF)
            out.write(payload)
            if ((payload.size and 1) != 0) out.write(0)
            return out.toByteArray()
        }

        val f1 = singleWebp("VP8L", byteArrayOf(1, 2, 3, 4, 5)) // odd length to verify padding
        val f2 = singleWebp("VP8L", byteArrayOf(6, 7, 8, 9))
        val muxed = WebmAlpha.muxAnimatedWebp(160, 160, listOf(f1 to 66, f2 to 66))
        assertNotNull(muxed)
        assertEquals("RIFF", String(muxed, 0, 4))
        assertEquals("WEBP", String(muxed, 8, 4))
        assertEquals("VP8X", String(muxed, 12, 4))
        assertEquals(0x12, muxed[20].toInt() and 0xFF) // Alpha | Animation
        assertEquals("ANIM", String(muxed, 30, 4))
        assertEquals("ANMF", String(muxed, 44, 4))
    }
}
