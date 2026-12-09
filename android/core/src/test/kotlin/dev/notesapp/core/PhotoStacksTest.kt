package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The web's `photoStacks.test.ts`, run against the Kotlin port. */
class PhotoStacksTest {
    private data class Shot(val id: String, val facts: PhotoFacts, val video: Boolean = false)

    private fun shot(id: String, taken: String?, favorite: Boolean = false, video: Boolean = false) = Shot(id, PhotoFacts(taken = taken, favorite = favorite), video)

    private fun sig(h: ULong, v: ULong, rgb: IntArray) = PhotoSignature(h, v, ByteArray(48) { rgb[it % 3].toByte() })

    private fun group(items: List<Shot>, sigs: Map<String, PhotoSignature?>? = null, enabled: Boolean = true, unstacked: Set<String> = emptySet(), topPicks: Map<String, String> = emptyMap()) =
        PhotoStacks.groupDay(
            items, enabled, { it.id }, { it.facts }, { it.video }, unstacked, topPicks,
            visuallySimilar = { a, b -> sigs != null && PhotoStacks.looksAlike(a.id, b.id, sigs) },
        )

    @Test fun signaturesIgnoreExposureButTellScenesApart() {
        val bright = IntArray(324)
        val dark = IntArray(324)
        val orange = IntArray(324)
        for (y in 0 until 9) for (x in 0 until 9) {
            val p = (y * 9 + x) * 4
            val sky = y < 4
            bright[p] = if (sky) 140 else 40; bright[p + 1] = if (sky) 190 else 100; bright[p + 2] = if (sky) 240 else 170; bright[p + 3] = 255
            for (k in 0 until 3) dark[p + k] = Math.round(bright[p + k] * 0.6).toInt()
            dark[p + 3] = 255
            orange[p] = if (x < 4) 220 else 120; orange[p + 1] = if (x < 4) 110 else 60; orange[p + 2] = 40; orange[p + 3] = 255
        }
        val sBright = PhotoSignature.fromRgba9x9(bright)
        val sDark = PhotoSignature.fromRgba9x9(dark)
        val sOrange = PhotoSignature.fromRgba9x9(orange)
        assertEquals(0, sBright.distance(sDark).first)
        assertTrue(sBright.isSimilar(sDark))
        assertFalse(sBright.isSimilar(sOrange))
        val back = PhotoSignature.decode(sOrange.encode())!!
        assertEquals(0, back.distance(sOrange).first)
        assertEquals(0.0, back.distance(sOrange).second)
    }

    @Test fun averagesEachCellOfABiggerPicture() {
        // 18×18, each 2×2 block one gray: the same as those grays at 9×9.
        val nine = IntArray(324)
        val big = IntArray(324) { i -> val g = (i / 18 / 2 * 9 + i % 18 / 2) * 3; (0xff shl 24) or (g shl 16) or (g shl 8) or g }
        for (i in 0 until 81) { val g = i * 3; nine[i * 4] = g; nine[i * 4 + 1] = g; nine[i * 4 + 2] = g; nine[i * 4 + 3] = 255 }
        val a = PhotoSignature.fromPixels(18, 18, big)
        val b = PhotoSignature.fromRgba9x9(nine)
        assertEquals(0, a.distance(b).first)
        assertEquals(0.0, a.distance(b).second)
    }

    @Test fun chainsAlikeShotsAndPicksTheFavorite() {
        val days = listOf(
            shot("p3", "2026-12-01T10:00:26Z"), shot("p2", "2026-12-01T10:00:12Z", favorite = true),
            shot("p1", "2026-12-01T10:00:00Z"), shot("p0", "2026-12-01T09:58:00Z"),
        )
        assertEquals(listOf("p3", "p2", "p1"), PhotoStacks.burstCandidates(days, { it.facts }, { it.video }).map { it.id })
        val sigs = mapOf(
            "p1" to sig(0b1111uL, 0b1010uL, intArrayOf(80, 120, 180)),
            "p2" to sig(0b1110uL, 0b1010uL, intArrayOf(82, 118, 178)),
            "p3" to sig(0b1101uL, 0b1011uL, intArrayOf(78, 122, 182)),
        )
        val slots = group(days, sigs)
        assertEquals(2, slots.size)
        assertEquals("p2", slots[0].top.id)
        assertEquals(listOf("p1", "p2", "p3"), slots[0].items.map { it.id })
        assertEquals("p0", slots[1].top.id)
    }

    @Test fun neverOnTimeAloneAndSplitsDrift() {
        val days = listOf(shot("t3", "2026-12-01T10:00:06Z"), shot("t2", "2026-12-01T10:00:03Z"), shot("t1", "2026-12-01T10:00:00Z"))
        assertEquals(3, group(days).size)
        val train = mapOf(
            "t1" to sig(0uL, 0uL, intArrayOf(40, 140, 220)),
            "t2" to sig((1uL shl 20) - 1uL, (1uL shl 20) - 1uL, intArrayOf(190, 90, 50)),
            "t3" to sig((1uL shl 40) - 1uL, (1uL shl 40) - 1uL, intArrayOf(40, 180, 70)),
        )
        assertEquals(3, group(days, train).size)
        val drift = mapOf(
            "t3" to sig(0uL, 0uL, intArrayOf(100, 100, 100)),
            "t2" to sig((1uL shl 16) - 1uL, 0uL, intArrayOf(100, 100, 100)),
            "t1" to sig((1uL shl 32) - 1uL, 0uL, intArrayOf(100, 100, 100)),
        )
        assertEquals(2, group(days, drift).size)
    }

    @Test fun noTimeVideosOrOffStaySeparate() {
        val days = listOf(shot("u1", null), shot("u2", null), shot("v1", "2026-12-01T10:00:05Z", video = true), shot("v2", "2026-12-01T10:00:00Z", video = true))
        assertEquals(4, group(days, emptyMap()).size)
        assertEquals(0, PhotoStacks.burstCandidates(days, { it.facts }, { it.video }).size)
        val same = sig(0uL, 0uL, intArrayOf(100, 120, 140))
        val burst = listOf(shot("b2", "2026-12-01T10:00:04Z"), shot("b1", "2026-12-01T10:00:00Z"))
        assertEquals(2, group(burst, mapOf("b1" to same, "b2" to same), enabled = false).size)
    }

    @Test fun keepsUnstackAndTopPick() {
        val burst = listOf(shot("b2", "2026-12-01T10:00:04Z"), shot("b1", "2026-12-01T10:00:00Z"))
        val same = sig(0uL, 0uL, intArrayOf(100, 120, 140))
        val sigs = mapOf("b1" to same, "b2" to same)
        val key = PhotoStacks.stackKeyOf(listOf("b1", "b2"))
        assertEquals("b2", group(burst, sigs, topPicks = mapOf(key to "b2"))[0].top.id)
        assertEquals(2, group(burst, sigs, unstacked = setOf(key)).size)
    }
}
