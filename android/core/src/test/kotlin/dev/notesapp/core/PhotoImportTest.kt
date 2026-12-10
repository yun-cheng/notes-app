package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PhotoImportTest {
    @Test fun parsesGoogleTakeoutSidecarAndIgnoresZeroCoords() {
        val json = """
            {
              "title": "IMG_1001.JPG",
              "description": "Kyoto temple",
              "photoTakenTime": { "timestamp": "1714746130" },
              "geoData": { "latitude": 35.011636, "longitude": 135.768029 },
              "favorited": true
            }
        """.trimIndent()
        val meta = PhotoImport.parseTakeoutJson(json)
        assertNotNull(meta)
        assertEquals("2024-05-03T14:22:10Z", meta.taken)
        assertEquals(35.011636, meta.lat)
        assertEquals(135.768029, meta.lng)
        assertEquals("Kyoto temple", meta.description)
        assertTrue(meta.favorite)

        val zeroGeo = """{"photoTakenTime":{"timestamp":"1714746130"},"geoData":{"latitude":0.0,"longitude":0.0}}"""
        val meta2 = PhotoImport.parseTakeoutJson(zeroGeo)!!
        assertNull(meta2.lat)
        assertNull(meta2.lng)
        assertFalse(meta2.favorite)
    }

    @Test fun matchesSidecarNamingQuirksAndPairsLivePhotos() {
        val sidecar = """{"title":"IMG_1234.HEIC","photoTakenTime":{"timestamp":"1700000000"},"favorited":true}"""
        val dupSidecar = """{"title":"IMG_1234.jpg","photoTakenTime":{"timestamp":"1700000100"}}"""
        val jsonFiles = mapOf(
            "Takeout/Google Photos/Japan Trip/IMG_1234.HEIC.supplemental-metadata.json" to sidecar,
            "Takeout/Google Photos/Photos from 2024/IMG_1234.jpg(1).json" to dupSidecar,
        )
        val entries = listOf(
            ImportSourceEntry("Takeout/Google Photos/Japan Trip/IMG_1234.HEIC", "IMG_1234.HEIC", 2_000_000L, "image/heic") to "p1",
            ImportSourceEntry("Takeout/Google Photos/Japan Trip/IMG_1234.MOV", "IMG_1234.MOV", 3_000_000L, "video/quicktime") to "m1",
            ImportSourceEntry("Takeout/Google Photos/Photos from 2024/IMG_1234(1).jpg", "IMG_1234(1).jpg", 1_500_000L, "image/jpeg") to "p2",
            ImportSourceEntry("Takeout/Google Photos/Photos from 2024/clip.mp4", "clip.mp4", 8_000_000L, "video/mp4") to "v1",
        )
        val plan = PhotoImport.buildPlan(entries, jsonFiles)
        assertEquals(3, plan.items.size)
        assertEquals(2, plan.photos)
        assertEquals(1, plan.videos)
        assertEquals(1, plan.livePhotos)
        assertEquals(2, plan.withSidecar)

        val live = plan.items.first { it.payload == "p1" }
        assertEquals("m1", live.motionPayload)
        assertEquals("Japan Trip", live.meta?.album)
        assertTrue(live.meta?.favorite == true)

        val dup = plan.items.first { it.payload == "p2" }
        assertEquals("2023-11-14T22:15:00Z", dup.meta?.taken)
        assertNull(dup.meta?.album)

        assertTrue(PhotoImport.isJunkPath("__MACOSX/._IMG_1.jpg"))
        assertFalse(PhotoImport.isJunkPath("Photos/IMG_1.jpg"))
    }
}
