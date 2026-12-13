package dev.notesapp.core

import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RawPreviewTest {
    private fun fakeJpeg(payloadBytes: Int = 200, withOrientation: Boolean = false): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(0xFF); out.write(0xD8)
        if (withOrientation) {
            // Minimal APP1 EXIF segment with little-endian TIFF + 1 IFD entry (tag 0x0112 = Orientation 6).
            val tiff = ByteArrayOutputStream().apply {
                write('I'.code); write('I'.code); write(42); write(0)
                write(8); write(0); write(0); write(0) // IFD0 offset = 8
                write(1); write(0) // 1 entry
                write(0x12); write(0x01) // tag 0x0112
                write(3); write(0) // SHORT
                write(1); write(0); write(0); write(0) // count = 1
                write(6); write(0); write(0); write(0) // value = 6
                write(0); write(0); write(0); write(0) // next IFD = 0
            }.toByteArray()
            val segLen = 2 + 6 + tiff.size
            out.write(0xFF); out.write(0xE1)
            out.write((segLen shr 8) and 0xFF); out.write(segLen and 0xFF)
            out.write("Exif\u0000\u0000".encodeToByteArray())
            out.write(tiff)
        } else {
            out.write(0xFF); out.write(0xE0)
            out.write(0); out.write(16)
            out.write(ByteArray(14))
        }
        // SOS marker + scan payload + EOI.
        out.write(0xFF); out.write(0xDA)
        out.write(0); out.write(4)
        out.write(0); out.write(0)
        repeat(payloadBytes) { out.write((it % 250) + 1) }
        out.write(0xFF); out.write(0xD9)
        return out.toByteArray()
    }

    private fun u32be(v: Int): ByteArray = byteArrayOf(
        ((v ushr 24) and 0xFF).toByte(),
        ((v ushr 16) and 0xFF).toByte(),
        ((v ushr 8) and 0xFF).toByte(),
        (v and 0xFF).toByte(),
    )

    private fun u16le(v: Int): ByteArray = byteArrayOf((v and 0xFF).toByte(), ((v ushr 8) and 0xFF).toByte())
    private fun u32le(v: Int): ByteArray = byteArrayOf(
        (v and 0xFF).toByte(),
        ((v ushr 8) and 0xFF).toByte(),
        ((v ushr 16) and 0xFF).toByte(),
        ((v ushr 24) and 0xFF).toByte(),
    )

    private fun isoBox(type: String, body: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(u32be(8 + body.size))
        out.write(type.encodeToByteArray())
        out.write(body)
        return out.toByteArray()
    }

    @Test
    fun detectsRawMimesAndExtensions() {
        assertTrue(RawPreview.isRawMimeOrName(name = "IMG_001.CR3"))
        assertTrue(RawPreview.isRawMimeOrName(name = "DSC0001.arw"))
        assertTrue(RawPreview.isRawMimeOrName(mime = "image/x-adobe-dng"))
        assertFalse(RawPreview.isRawMimeOrName(mime = "image/jpeg", name = "photo.jpg"))
        assertEquals("image/x-fuji-raf", RawPreview.rawMime(name = "DSCF1234.RAF"))
        assertEquals("image/x-nikon-nef", RawPreview.rawMime(name = "DSC_0001.nef"))
        assertNull(RawPreview.rawMime(mime = "image/png", name = "shot.png"))
    }

    @Test
    fun extractsPreviewFromFujiRaf() {
        val jpeg = fakeJpeg(240)
        val header = ByteArray(128)
        "FUJIFILMCCD-RAW ".encodeToByteArray().copyInto(header, 0)
        u32be(128).copyInto(header, 84)
        u32be(jpeg.size).copyInto(header, 88)
        val raf = header + jpeg
        assertEquals("image/x-fuji-raf", RawPreview.rawMime(head = raf))
        val preview = RawPreview.extract(raf)
        assertNotNull(preview)
        assertContentEquals(jpeg, preview.jpeg)
    }

    @Test
    fun extractsLargestPreviewFromCanonCr3() {
        val smallJpeg = fakeJpeg(160)
        val largeJpeg = fakeJpeg(420)
        val ftyp = isoBox("ftyp", "crx \u0000\u0000\u0000\u0001crx ".encodeToByteArray())
        val prvwBody = ByteArray(16) + smallJpeg
        u32be(smallJpeg.size).copyInto(prvwBody, 12)
        val prvw = isoBox("PRVW", prvwBody)
        val uuid = isoBox("uuid", ByteArray(16) + prvw)

        // Place largeJpeg right after ftyp + moov; compute exact moov size using fixed stsz + stco boxes.
        val stsz = isoBox("stsz", ByteArray(4) + u32be(largeJpeg.size) + u32be(1))
        val dummyStco = isoBox("stco", ByteArray(4) + u32be(1) + u32be(0))
        val stblSize = 8 + stsz.size + dummyStco.size
        val minfSize = 8 + stblSize
        val mdiaSize = 8 + minfSize
        val trakSize = 8 + mdiaSize
        val moovSize = 8 + uuid.size + trakSize
        val mdatOffset = ftyp.size + moovSize + 8

        val stco = isoBox("stco", ByteArray(4) + u32be(1) + u32be(mdatOffset))
        val trak = isoBox("trak", isoBox("mdia", isoBox("minf", isoBox("stbl", stsz + stco))))
        val moov = isoBox("moov", uuid + trak)
        val mdat = isoBox("mdat", largeJpeg)
        val cr3 = ftyp + moov + mdat

        assertEquals("image/x-canon-cr3", RawPreview.rawMime(head = cr3))
        val preview = RawPreview.extract(cr3)
        assertNotNull(preview)
        assertContentEquals(largeJpeg, preview.jpeg)
    }

    @Test
    fun extractsPreviewOrientationAndDimensionsFromTiffRaw() {
        val jpeg = fakeJpeg(300)
        // Layout: 8-byte header, IFD0 (5 entries = 2 + 60 + 4 = 66 bytes at offset 8), jpeg at offset 80.
        val jpegOffset = 80
        val out = ByteArrayOutputStream().apply {
            write('I'.code); write('I'.code); write(42); write(0)
            write(u32le(8)) // first IFD at 8
            write(u16le(5)) // 5 entries
            // 0x0100 ImageWidth = 6000
            write(u16le(0x0100)); write(u16le(4)); write(u32le(1)); write(u32le(6000))
            // 0x0101 ImageLength = 4000
            write(u16le(0x0101)); write(u16le(4)); write(u32le(1)); write(u32le(4000))
            // 0x0112 Orientation = 6
            write(u16le(0x0112)); write(u16le(3)); write(u32le(1)); write(u16le(6)); write(u16le(0))
            // 0x0201 JPEGInterchangeFormat
            write(u16le(0x0201)); write(u16le(4)); write(u32le(1)); write(u32le(jpegOffset))
            // 0x0202 JPEGInterchangeFormatLength
            write(u16le(0x0202)); write(u16le(4)); write(u32le(1)); write(u32le(jpeg.size))
            write(u32le(0)) // next IFD
            while (size() < jpegOffset) write(0)
            write(jpeg)
        }.toByteArray()

        val preview = RawPreview.extract(out)
        assertNotNull(preview)
        assertContentEquals(jpeg, preview.jpeg)
        assertEquals(6, preview.orientation)
        assertEquals(6000, preview.sourceWidth)
        assertEquals(4000, preview.sourceHeight)
    }

    @Test
    fun fallbackScannerFindsEmbeddedJpegAndDetectsOrientation() {
        val jpegWithOrient = fakeJpeg(220, withOrientation = true)
        val jpegWithoutOrient = fakeJpeg(180, withOrientation = false)
        assertTrue(RawPreview.jpegHasOrientation(jpegWithOrient))
        assertFalse(RawPreview.jpegHasOrientation(jpegWithoutOrient))

        val blob = ByteArray(64) { 0x11 } + jpegWithOrient + ByteArray(32) { 0x22 }
        val preview = RawPreview.extract(blob)
        assertNotNull(preview)
        assertContentEquals(jpegWithOrient, preview.jpeg)
    }
}
