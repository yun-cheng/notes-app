package dev.notesapp.core

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The web app's `exifPlace.test.ts`, on the same files. */
class PlaceStripTest {
    private fun ascii(s: String) = s.toByteArray(Charsets.ISO_8859_1)
    private fun bytes(vararg v: Int) = ByteArray(v.size) { v[it].toByte() }
    private fun be32(n: Int) = bytes(n ushr 24, n ushr 16, n ushr 8, n)
    private fun box(type: String, body: ByteArray) = be32(8 + body.size) + ascii(type) + body

    /** A big-endian TIFF whose GPS directory has one entry: GPSLatitudeRef "N". */
    private val tiff = bytes(0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0)
    private val exif = ascii("Exif\u0000\u0000") + tiff
    private val shot = "+34.9671+135.7727/"
    private val clip = box("ftyp", ascii("mp42")) + box("mdat", bytes(1, 2, 3)) + box("moov", box("udta", box("©xyz", bytes(0, shot.length, 0, 0) + ascii(shot))))
    private fun jpeg(app1: ByteArray, rest: ByteArray) = bytes(0xff, 0xd8, 0xff, 0xe1, 0, app1.size + 2) + app1 + rest

    private fun check(file: ByteArray, strict: Boolean = false): ByteArray {
        assertTrue(PlaceStrip.saysPlace(file))
        val out = assertNotNull(PlaceStrip.photo(file, strict))
        assertFalse(PlaceStrip.saysPlace(out.data))
        assertContentEquals(file, PlaceStrip.restore(out.data.copyOf(), out.patch))
        return out.data
    }

    @Test fun photos() {
        val picture = bytes(0xff, 0xda, 0, 2) + exif + bytes(0xff, 0xd9)
        val file = jpeg(exif, picture)
        assertContentEquals(picture, check(file).copyOfRange(file.size - picture.size, file.size))

        val iinf = box("iinf", bytes(0, 0, 0, 0, 0, 1) + box("infe", bytes(2, 0, 0, 0, 0, 1, 0, 0) + ascii("Exif") + bytes(0)))
        val ftyp = box("ftyp", ascii("heicmif1"))
        val item = bytes(0, 0, 0, 6) + exif
        fun meta(offset: Int) = box("meta", bytes(0, 0, 0, 0) + iinf + box("iloc", bytes(0, 0, 0, 0, 0x44, 0, 0, 1, 0, 1, 0, 0, 0, 1) + be32(offset) + be32(item.size)))
        check(ftyp + meta(ftyp.size + meta(0).size + 8 + 4096) + box("mdat", ByteArray(4096) { 7 } + item))

        val xmp = ascii("<x:xmpmeta>\r\n<rdf:RDF><rdf:Description exif:GPSLatitude=\"34,58.0N\" exif:GPSLatitudeRef=\"N\"/></rdf:RDF></x:xmpmeta>")
        assertTrue("exif:GPSLatitude=\"        \"" in String(check(jpeg(xmp, bytes(0xff, 0xda, 0, 2, 0xff, 0xd9))), Charsets.ISO_8859_1))
    }

    @Test fun rawFiles() {
        val gps = bytes(0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0)
        check(tiff, strict = true)
        check(ascii("MMOR") + tiff.copyOfRange(4, tiff.size), strict = true)
        check(box("ftyp", ascii("crx 0001")) + box("moov", box("uuid", ByteArray(16) { 9 } + box("CMT4", gps))) + box("mdat", bytes(1, 2, 3)), strict = true)
        assertNull(PlaceStrip.photo(ByteArray(40) { 3 }, strict = true))
    }

    @Test fun clipsAndVideos() {
        check(jpeg(ascii("<x:xmpmeta GCamera:MotionPhoto=\"1\"></x:xmpmeta>"), bytes(0xff, 0xda, 0, 2, 5, 0xff, 0xd9) + clip))
        check(box("ftyp", ascii("heicmif1")) + box("mdat", bytes(4)) + box("mpvd", clip))
        // An iPhone's, in its metadata keys.
        val keys = box("keys", bytes(0, 0, 0, 0, 0, 0, 0, 1) + box("mdta", ascii("com.apple.quicktime.location.ISO6709")))
        val value = box("data", bytes(0, 0, 0, 1, 0, 0, 0, 0) + ascii(shot))
        val mov = box("ftyp", ascii("qt  ")) + box("moov", box("meta", box("hdlr", bytes(0, 0, 0, 0)) + keys + box("ilst", be32(8 + value.size) + be32(1) + value)))
        // 64-bit extended moov box and 64-bit extended ilst item.
        fun box64(type: String, body: ByteArray) = be32(1) + ascii(type) + be32(0) + be32(16 + body.size) + body
        val clip64 = box("ftyp", ascii("mp42")) + box("mdat", bytes(1, 2, 3)) + box64("moov", box("udta", box("©xyz", bytes(0, shot.length, 0, 0) + ascii(shot))))
        val ilstItem64 = be32(1) + be32(1) + be32(0) + be32(16 + value.size) + value
        val mov64 = box("ftyp", ascii("qt  ")) + box64("moov", box("meta", box("hdlr", bytes(0, 0, 0, 0)) + keys + box("ilst", ilstItem64)))
        for (file in listOf(clip, mov, clip64, mov64)) {
            val out = assertNotNull(PlaceStrip.video(file.copyOf()))
            assertFalse(shot in String(out.data, Charsets.ISO_8859_1))
            assertContentEquals(file, PlaceStrip.restore(out.data, out.patch))
        }
        // Out-of-range / zero ilst key index does not crash and leaves no patch.
        val badKeyMov = box("ftyp", ascii("qt  ")) + box("moov", box("meta", box("hdlr", bytes(0, 0, 0, 0)) + keys + box("ilst", be32(8 + value.size) + be32(0) + value)))
        assertEquals(emptyList(), assertNotNull(PlaceStrip.video(badKeyMov.copyOf())).patch)
        assertNull(PlaceStrip.video(box("ftyp", ascii("mp42"))))
    }

    /** Whatever the bytes, it answers rather than stopping the app. */
    @Test fun brokenFiles() {
        val random = Random(7)
        val good = listOf(jpeg(exif, bytes(0xff, 0xda, 0, 2)), tiff, clip, box("ftyp", ascii("crx ")) + clip)
        repeat(4000) {
            val b = good.random(random).copyOf()
            repeat(random.nextInt(6)) { b[random.nextInt(b.size)] = random.nextInt(256).toByte() }
            val file = b.copyOf(random.nextInt(b.size + 1))
            PlaceStrip.photo(file)?.let { assertContentEquals(file, PlaceStrip.restore(it.data, it.patch)) }
            PlaceStrip.video(file)
        }
    }

    @Test fun records() {
        val record = PlaceRecord(PhotoPlace(35.5, 135.0), mapOf("p-original" to listOf(PlaceRun(3, byteArrayOf(1, 2)))))
        assertEquals(record, PlaceRecord.parse(record.jsonString))
        // As the web app writes one without a point.
        assertEquals(PlaceRecord(null, mapOf("p" to listOf(PlaceRun(3, byteArrayOf(1, 2))))), PlaceRecord.parse("""{"patches":{"p":[[3,"AQI="]]}}"""))
    }
}
