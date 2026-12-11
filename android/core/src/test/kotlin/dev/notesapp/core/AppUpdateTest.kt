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

    @Test fun picksMatchingAbiArtifactWithUniversalFallback() {
        val armSum = "b".repeat(64)
        val raw = """{
            "version":"2026.12.11","code":1210,"url":"https://x.test/univ.apk","size":100,"sha256":"$sum",
            "abis":{
                "arm64-v8a":{"url":"https://x.test/arm64.apk","size":50,"sha256":"$armSum"},
                "broken":{"url":"http://bad.test/x.apk","size":10,"sha256":"$armSum"}
            }
        }"""
        val parsed = AppUpdate.parse(raw)!!
        assertEquals(setOf("arm64-v8a"), parsed.abis.keys)
        val pickedArm = parsed.resolve(listOf("arm64-v8a", "armeabi-v7a"))
        assertEquals("https://x.test/arm64.apk", pickedArm.url)
        assertEquals(50L, pickedArm.size)
        assertEquals(armSum, pickedArm.sha256)
        val fallback = parsed.resolve(listOf("x86_64"))
        assertEquals("https://x.test/univ.apk", fallback.url)
        assertEquals(100L, fallback.size)
    }

    @Test fun looksOnceADay() {
        assertTrue(AppUpdate.dayPast(0, 100 * AppUpdate.DAY))
        assertFalse(AppUpdate.dayPast(100, 100 + AppUpdate.DAY - 1))
        assertTrue(AppUpdate.dayPast(500, 400))
    }
}
