package dev.notesapp.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PhotoRowsTest {

    @Test
    fun doesNotMergeNextDayOntoMultiRowContinuation() {
        val opts = PhotoRows.options(960f)
        // Day 0 fills row 0 with 4 photos and spills photo #4 onto a continuation row;
        // Day 1 has 2 photos narrow enough to fit beside photo #4 if merged.
        val (tiles, heads, _) = PhotoRows.layout(
            days = listOf(
                listOf(0.8f, 1.8f, 0.8f, 1.4f, 0.9f),
                listOf(1.6f, 1.4f),
            ),
            o = opts,
        )
        val day0First = tiles[0].first()
        val day0Last = tiles[0].last()
        val day1Head = heads[1]
        val day1First = tiles[1].first()

        assertTrue("Expected Day 0 to wrap onto a second row", day0Last.y > day0First.y)
        assertEquals(0f, day1Head.x, 0.01f)
        assertTrue("Day 1 heading must start below Day 0's last row", day1Head.y >= day0Last.y + day0Last.h)
        assertTrue("Day 1 photos must sit below their heading", day1First.y >= day1Head.y + day1Head.h)
    }

    @Test
    fun mergesShortSingleRowDaysSideBySide() {
        val opts = PhotoRows.options(960f)
        val (tiles, heads, _) = PhotoRows.layout(
            days = listOf(
                listOf(1.0f),
                listOf(1.2f),
            ),
            o = opts,
        )
        assertEquals(tiles[0][0].y, tiles[1][0].y, 0.01f)
        assertEquals(heads[0].y, heads[1].y, 0.01f)
        assertTrue("Day 1 must sit to the right of Day 0 with a day gap", heads[1].x >= tiles[0][0].x + tiles[0][0].w + opts.dayGap - 0.01f)
    }

    @Test
    fun handlesEmptyDaysInvalidRatiosAndUltraWidePhoto() {
        val opts = PhotoRows.options(600f)
        val (tiles, heads, totalH) = PhotoRows.layout(
            days = listOf(
                emptyList(),
                listOf(0f, Float.NaN, Float.POSITIVE_INFINITY),
                listOf(10f),
            ),
            o = opts,
        )
        assertTrue(tiles[0].isEmpty())
        assertEquals(3, tiles[1].size)
        for (t in tiles[1]) assertEquals("invalid ratio should fall back to 1:1", t.h, t.w, 0.01f)
        val wide = tiles[2].single()
        assertEquals(opts.width, wide.w, 0.5f)
        assertTrue("ultra-wide day must start below the previous row", heads[2].y >= tiles[1].last().y + tiles[1].last().h)
        assertTrue("total height must include the last row", totalH >= wide.y + wide.h)
    }
}
