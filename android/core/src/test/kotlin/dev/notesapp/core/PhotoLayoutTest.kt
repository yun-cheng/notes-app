package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PhotoLayoutTest {
    @Test fun aloneShapeKeepsWholeWithinBounds() {
        assertEquals(PhotoLayout.AloneShape(420, null), PhotoLayout.aloneShape(null))
        // Landscape 4:3 stays at max width 420.
        val wide = PhotoLayout.aloneShape(4.0 / 3.0)
        assertEquals(420, wide.width)
        assertEquals(4.0 / 3.0, wide.ratio!!, 1e-6)
        // Portrait 3:4 narrows so height doesn't exceed 440.
        val tall = PhotoLayout.aloneShape(0.75)
        assertEquals(330, tall.width)
        assertEquals(0.75, tall.ratio!!, 1e-6)
        // Extreme vertical clips to LEAST_WIDE / MOST_TALL.
        val extremeTall = PhotoLayout.aloneShape(0.1)
        assertEquals(PhotoLayout.LEAST_WIDE, extremeTall.width)
        assertEquals(PhotoLayout.TALLEST, extremeTall.ratio!!, 1e-6)
        // Extreme panorama clips to WIDEST.
        val pano = PhotoLayout.aloneShape(10.0)
        assertEquals(PhotoLayout.MOST_WIDE, pano.width)
        assertEquals(PhotoLayout.WIDEST, pano.ratio!!, 1e-6)
    }

    @Test fun albumLayoutPreservesOrderAndBalancesRows() {
        val empty = PhotoLayout.albumLayout(emptyList())
        assertTrue(empty.rows.isEmpty())

        val pair = PhotoLayout.albumLayout(listOf(4.0 / 3.0, 4.0 / 3.0))
        assertEquals(listOf(listOf(0, 1)), pair.rows)
        assertEquals(PhotoLayout.MOST_WIDE, pair.width)

        val six = PhotoLayout.albumLayout(listOf(1.5, 0.75, 1.0, 1.33, 0.8, 1.5))
        assertEquals(listOf(0, 1, 2, 3, 4, 5), six.rows.flatten())
        assertTrue(six.rows.all { it.size in 1..3 })
        assertTrue(six.width in 240..PhotoLayout.MOST_WIDE)
    }
}
