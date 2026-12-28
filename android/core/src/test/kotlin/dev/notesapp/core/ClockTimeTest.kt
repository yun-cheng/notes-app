package dev.notesapp.core

import java.time.LocalDateTime
import java.util.Locale
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

class ClockTimeTest {
    @AfterTest
    fun reset() {
        ClockTime.pattern = null
    }

    @Test
    fun timesFollowThePhonesClock() {
        val at = LocalDateTime.of(2026, 3, 5, 15, 45)
        assertEquals("3:45 PM", at.format(ClockTime.formatter(Locale.US)))
        ClockTime.pattern = "HH:mm"
        assertEquals("15:45", at.format(ClockTime.formatter(Locale.US)))
        assertEquals("Mar 5, 15:45", at.format(ClockTime.formatter(Locale.US, day = "MMM d")))
        assertEquals("15:45", TimeKey.format("15:45", Locale.US))
    }
}
