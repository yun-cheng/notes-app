package dev.notesapp.app

import android.app.Application
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class ShareSheetLinksAndCopyTest {
    @Test
    fun activeWikiLinkQueryDetectsOpenSpanAndIgnoresClosedOrCodeFence() {
        val q1 = activeWikiLinkQuery("Check [[Proj", 12)
        assertNotNull(q1)
        assertEquals(6, q1!!.start)
        assertEquals(12, q1.end)
        assertEquals("Proj", q1.query)

        val qEmpty = activeWikiLinkQuery("[[", 2)
        assertNotNull(qEmpty)
        assertEquals("", qEmpty!!.query)

        assertNull(activeWikiLinkQuery("Done [[Proj]] next", 18))
        assertNull(activeWikiLinkQuery("Line 1 [[\nLine 2", 16))
        assertNull(activeWikiLinkQuery("```\n[[InsideCode", 16))
        assertNotNull(activeWikiLinkQuery("```\ncode\n```\n[[Outside", 22))
    }

    @Test
    fun hasCopyFormatChoiceSkipsPlainText() {
        assertFalse(hasCopyFormatChoice("Just plain words", "Just plain words"))
        assertTrue(hasCopyFormatChoice("**Bold** words", "Bold words"))
        assertTrue(hasCopyFormatChoice("- [ ] Buy milk", "Buy milk"))
    }

    @Test
    fun extractSharedUrisHandlesSingleMultipleAndClipData() {
        val u1 = Uri.parse("content://media/photo/1")
        val u2 = Uri.parse("content://media/photo/2")

        val single = Intent(Intent.ACTION_SEND).apply {
            type = "image/jpeg"
            putExtra(Intent.EXTRA_STREAM, u1)
        }
        assertEquals(listOf(u1), extractSharedUris(single))

        val multi = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
            type = "image/*"
            putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(u1, u2, u1))
        }
        assertEquals(listOf(u1, u2), extractSharedUris(multi))

        val viaClip = Intent(Intent.ACTION_SEND).apply {
            type = "application/pdf"
            clipData = ClipData.newRawUri("doc", u2)
        }
        assertEquals(listOf(u2), extractSharedUris(viaClip))
    }

    @Test
    fun isVisualMediaMimeClassifiesImagesAndVideos() {
        assertTrue(isVisualMediaMime("image/jpeg"))
        assertTrue(isVisualMediaMime("image/png"))
        assertTrue(isVisualMediaMime("video/mp4"))
        assertFalse(isVisualMediaMime("image/svg+xml"))
        assertFalse(isVisualMediaMime("application/pdf"))
        assertFalse(isVisualMediaMime("audio/ogg"))
    }
}
