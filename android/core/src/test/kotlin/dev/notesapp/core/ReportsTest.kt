package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import java.nio.file.Files
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ReportsTest {
    private val id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    private fun report(name: String) = NewReport("report-$name", ReportKind.bug, "Hm", null, "Android", "1", emptyList())

    @BeforeTest fun start() = Trail.clear()

    @Test fun trailHoldsTheLatestEachOnce() {
        Trail.note("page", "a", 1000)
        Trail.note("page", "a", 2000)
        for (what in listOf("PUT /x", "PUT /y", "PUT /x")) Trail.note("request", what, 2500)
        assertEquals(listOf("a", "PUT /y", "PUT /x"), Trail.steps(5000).map { it.what })
        repeat(80) { Trail.note("page", "p$it", 3000) }
        assertEquals(60, Trail.steps(5000).size)
        assertEquals(TrailStep(2, "page", "p79"), Trail.steps(5000).last())
        // Strings >900 chars sharing the same 900-char prefix deduplicate after truncation.
        Trail.clear()
        val prefix = "x".repeat(900)
        Trail.note("page", prefix + "A", 1000)
        Trail.note("page", prefix + "B", 2000)
        assertEquals(1, Trail.steps(5000).size)
        assertEquals(900, Trail.steps(5000).single().what.length)
        Trail.note("request", prefix + "1", 3000)
        Trail.note("request", "GET /other", 3500)
        Trail.note("request", prefix + "2", 4000)
        assertEquals(listOf(prefix, "GET /other", prefix), Trail.steps(5000).map { it.what })
    }

    @Test fun trailNamesNothingPrivate() {
        assertEquals("/cards/0f8fad5b…/comments", Trail.plainRequest("/cards/$id/comments?q=secret"))
        assertEquals("space 0f8fad5b…, type todo, sort newest", Trail.plainFilter(StreamFilter(vaultId = id, type = StreamFilter.EntryType.todo, sort = StreamFilter.Sort.Newest)))
        assertEquals("Mail …@… at https://x.test/a?…", Trail.plainWords("Mail ann@example.com at https://x.test/a?b=c"))
        val error = runCatching { json.decodeFromString(NewReport.serializer(), """{"client_id": "my secret
diary", oops""") }.exceptionOrNull()!!
        val said = Trail.plainError(error)
        assertTrue(said.contains("Exception") && said.contains("at "), said)
        assertFalse(said.contains("secret") || said.contains("diary"), said)
        assertTrue(Trail.plainError(IllegalStateException("x", RuntimeException("behind"))).contains("from java.lang.RuntimeException: behind"))
    }

    @Test fun detailsReadAsTheWebsDo() {
        val d = ReportDetails(mapOf("App" to mapOf("version" to JsonPrimitive("1"), "dark" to JsonPrimitive(true))), listOf(TrailStep(5400, "page", "a"), TrailStep(90, "error", "b\nc"), TrailStep(3, "page", "d")))
        assertEquals("App\n  version: 1\n  dark: true\n\nWhat happened before\n  1.5h before, page: a\n  2m before, error: b\n    c\n  3s before, page: d", d.text)
    }

    @Test fun waitsWithoutAConnection() = runBlocking {
        val waiting = ReportsWaiting(Files.createTempDirectory("reports").toFile())
        assertFalse(Reports.sendOrKeep(report("one"), waiting) { throw ApiError.Offline() })
        assertFalse(Reports.sendOrKeep(report("two"), waiting) { throw ApiError.Status(503) })
        assertFailsWith<ApiError.Status> { Reports.sendOrKeep(report("three"), waiting) { throw ApiError.Status(400, "No") } }
        assertEquals(0, Reports.sendWaiting(waiting) { throw ApiError.Status(429) })
        assertEquals(2, waiting.files().size)
        // One turned down for good doesn't hold up the other.
        assertEquals(1, Reports.sendWaiting(waiting) { if (it.client_id == "report-one") throw ApiError.Status(400) })
        assertEquals(0, waiting.files().size)
        waiting.forget()
    }

    @Test fun readsAReport() {
        val r = json.decodeFromString(Report.serializer(), """{"id":3,"kind":"idea","body":"B","status":"open","created_at":1,"updated_at":2,"from":{"name":"A","email":"a@b.c"},"details":{"facts":{"App":{"n":1}},"trail":[]},"messages":[{"id":1,"author":"owner","app":null,"body":"Hi","created_at":2,"shots":[]}]}""")
        assertEquals("Received", r.statusLabel)
        assertEquals("App\n  n: 1", r.details!!.text)
        assertEquals("Hi", r.messages.single().body)
    }
}
