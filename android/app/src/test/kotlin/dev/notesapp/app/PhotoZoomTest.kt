package dev.notesapp.app

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntSize
import org.junit.Assert.assertEquals
import org.junit.Test

class PhotoZoomTest {
    @Test
    fun aZoomedPhotoStaysWithinTheScreen() {
        val zoom = PhotoZoom().apply { size = IntSize(400, 800) }
        zoom.toggle(Offset(100f, 400f))
        assertEquals(2.5f, zoom.scale)
        assertEquals("Closer to where it was tapped", Offset(150f, 0f), zoom.offset)
        zoom.by(1f, Offset(5_000f, -5_000f))
        assertEquals(Offset(300f, -600f), zoom.offset)
        zoom.by(0.1f, Offset.Zero)
        assertEquals(1f to Offset.Zero, zoom.scale to Offset(zoom.offset.x + 0f, zoom.offset.y + 0f))
        zoom.toggle(Offset.Zero)
        zoom.toggle(Offset.Zero)
        assertEquals(1f, zoom.scale)
    }
}
