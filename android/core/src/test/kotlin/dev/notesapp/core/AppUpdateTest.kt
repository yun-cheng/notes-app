package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppUpdateTest {
    private val sum = "a".repeat(64)
    private fun text(url: String = "https://x.test/a.apk", sha: String = sum) = """{"version":"2026.12.09","code":900,"url":"$url","size":5,"sha256":"$sha","later":true}"""

    @Test fun readsARelease() {
        assertEquals(AppUpdate("2026.12.09", 900, "https://x.test/a.apk", 5, sum), AppUpdate.parse(text()))
        assertNull(AppUpdate.parse("<html>"))
        assertNull(AppUpdate.parse(text(sha = "")))
        assertNull(AppUpdate.parse(text(url = "http://x.test/a.apk")))
        assertTrue(AppUpdate.parse(text(url = "http://localhost/a.apk"), local = true) != null)
    }

    @Test fun looksOnceADay() {
        assertTrue(AppUpdate.dayPast(0, 100 * AppUpdate.DAY))
        assertFalse(AppUpdate.dayPast(100, 100 + AppUpdate.DAY - 1))
        assertTrue(AppUpdate.dayPast(500, 400))
    }
}
