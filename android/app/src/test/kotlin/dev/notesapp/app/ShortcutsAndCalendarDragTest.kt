package dev.notesapp.app

import android.app.Application
import android.view.KeyEvent
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Today
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class ShortcutsAndCalendarDragTest {
    @Test
    fun classifyGlobalShortcutDistinguishesModifiedAndUnmodifiedKeys() {
        assertEquals(
            GlobalShortcut.TogglePalette,
            classifyGlobalShortcut(KeyEvent.KEYCODE_K, ctrlOrMeta = true, shift = false, unicodeChar = 'k'.code, outsideTextInput = false),
        )
        assertEquals(
            GlobalShortcut.ToggleSidebar,
            classifyGlobalShortcut(KeyEvent.KEYCODE_BACKSLASH, ctrlOrMeta = true, shift = false, unicodeChar = '\\'.code, outsideTextInput = false),
        )
        assertEquals(
            GlobalShortcut.Escape,
            classifyGlobalShortcut(KeyEvent.KEYCODE_ESCAPE, ctrlOrMeta = false, shift = false, unicodeChar = 0, outsideTextInput = false),
        )
        // Undo/Redo and single-char shortcuts must not hijack focused text inputs (outsideTextInput = false).
        assertNull(classifyGlobalShortcut(KeyEvent.KEYCODE_Z, ctrlOrMeta = true, shift = false, unicodeChar = 'z'.code, outsideTextInput = false))
        assertNull(classifyGlobalShortcut(KeyEvent.KEYCODE_SLASH, ctrlOrMeta = false, shift = true, unicodeChar = '?'.code, outsideTextInput = false))

        assertEquals(
            GlobalShortcut.Undo,
            classifyGlobalShortcut(KeyEvent.KEYCODE_Z, ctrlOrMeta = true, shift = false, unicodeChar = 'z'.code, outsideTextInput = true),
        )
        assertEquals(
            GlobalShortcut.Redo,
            classifyGlobalShortcut(KeyEvent.KEYCODE_Z, ctrlOrMeta = true, shift = true, unicodeChar = 'Z'.code, outsideTextInput = true),
        )
        assertEquals(
            GlobalShortcut.Redo,
            classifyGlobalShortcut(KeyEvent.KEYCODE_Y, ctrlOrMeta = true, shift = false, unicodeChar = 'y'.code, outsideTextInput = true),
        )
        assertEquals(
            GlobalShortcut.ShowShortcuts,
            classifyGlobalShortcut(KeyEvent.KEYCODE_SLASH, ctrlOrMeta = false, shift = true, unicodeChar = '?'.code, outsideTextInput = true),
        )
        assertEquals(
            GlobalShortcut.ReportBug,
            classifyGlobalShortcut(KeyEvent.KEYCODE_1, ctrlOrMeta = false, shift = true, unicodeChar = '!'.code, outsideTextInput = true),
        )
        assertEquals(
            GlobalShortcut.TogglePalette,
            classifyGlobalShortcut(KeyEvent.KEYCODE_SLASH, ctrlOrMeta = false, shift = false, unicodeChar = '/'.code, outsideTextInput = true),
        )
    }

    @Test
    fun matchesPaletteCommandMatchesAllWordsAcrossFields() {
        val cmd = PaletteCommand("go-today", "Go to", "Today", icon = Icons.Outlined.Today, keywords = "due tasks todos") {}
        assertTrue(matchesPaletteCommand(cmd, emptyList()))
        assertTrue(matchesPaletteCommand(cmd, listOf("go", "today")))
        assertTrue(matchesPaletteCommand(cmd, listOf("due", "tasks")))
        assertFalse(matchesPaletteCommand(cmd, listOf("today", "calendar")))
    }

    @Test
    fun calendarDayAtHitTestsDayCells() {
        val bounds = mapOf(
            "2026-12-13" to Rect(0f, 0f, 100f, 100f),
            "2026-12-14" to Rect(103f, 0f, 203f, 100f),
        )
        assertEquals("2026-12-13", calendarDayAt(bounds, Offset(50f, 50f)))
        assertEquals("2026-12-14", calendarDayAt(bounds, Offset(150f, 20f)))
        assertNull(calendarDayAt(bounds, Offset(250f, 50f)))
    }
}
