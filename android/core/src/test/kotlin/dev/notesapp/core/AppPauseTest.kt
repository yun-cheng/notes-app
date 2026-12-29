package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppPauseTest {
    @AfterTest fun clear() { AppPause.app = null; AppPause.heard(null) }

    @Test fun saysItsVersionAndHearsThatItIsPaused() = runBlocking<Unit> {
        AppPause.app = "android 2026.12.29.6"
        var asked: HttpRequest? = null
        var answer = HttpResponse(503, """{"error":"version_paused"}""".toByteArray(), paused = "It%20posted%20old%20photos%20%2B%20more.")
        val api = ServerApi("https://x", "t", transport = { asked = it; answer })
        // A refusal the sync engine keeps the changes for, never one it drops them for (400 to 499).
        assertEquals(503, assertFailsWith<ApiError.Status> { api.push(emptyList()) }.code)
        assertEquals("android 2026.12.29.6", asked?.headers?.get("X-App-Version"))
        assertTrue("It posted old photos + more. What you write is safe" in AppPause.words.value!!)

        answer = HttpResponse(200, """{"results":[]}""".toByteArray(), paused = "1")
        api.push(emptyList())
        assertTrue("because of a problem. What" in AppPause.words.value!!)

        answer = HttpResponse(200, """{"results":[]}""".toByteArray())
        api.push(emptyList())
        assertNull(AppPause.words.value)
    }
}
