package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** `spec/vectors/feed-passes.json`, which the web and NotesKit run too. */
class FeedPassesTest {
    @Serializable
    private data class Taken(val delta: Int, val text: String)

    @Serializable
    private data class CaseSpec(val name: String, val pass: FeedPass, val feed: JsonElement, val expected: Taken?)

    @Serializable
    private data class Vectors(val cases: List<CaseSpec>)

    private val json = Json { ignoreUnknownKeys = true }

    private fun source(raw: JsonElement): CardFeedSource? =
        Card("c", "v", 1, false, 1, jobj("type" to j("note"), "createdAt" to j(1L), "feed" to raw)).feed

    @Test
    fun takesOffWhatTheWebDoes() {
        val cases = json.decodeFromString<Vectors>(SpecVectorsTest.vectorText("feed-passes.json")).cases
        assertTrue(cases.isNotEmpty())
        for (c in cases) assertEquals(c.expected, FeedPasses.penalty(c.pass, source(c.feed))?.let { Taken(it.delta, it.text) }, c.name)
        assertNull(FeedPasses.penalty(null, source(cases.first().feed)))
    }

    @Test
    fun aServerThatCountsNoPassesSaysNothingOfThem() {
        assertNull(json.decodeFromString<FeedDigestStateResponse>("""{"votes":{}}""").passes)
        val told = json.decodeFromString<FeedDigestStateResponse>("""{"passes":{"b":{"times":2,"comments":null},"a":{"times":1,"comments":7}}}""")
        assertEquals(listOf("b" to FeedPass(2), "a" to FeedPass(1, 7)), told.passes?.toList())
    }
}
