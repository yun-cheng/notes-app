package dev.notesapp.core

import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ConflictCopyTest {
    private val android = parseJson("""{"content":[{"attrs":{"height":960.0,"id":"p","width":1280.0},"type":"photo"}],"type":"doc"}""")!!
    private val web = parseJson("""{"type":"doc","content":[{"type":"photo","attrs":{"id":"p","width":1280,"height":960}}]}""")!!

    @Test
    fun `the same photo as each app writes it is the same`() {
        assertTrue(ConflictCopy.sameJson(android, web))
        assertFalse(ConflictCopy.sameJson(android, parseJson("""{"type":"doc","content":[{"type":"photo","attrs":{"id":"p","width":1280,"height":961}}]}""")))
        assertFalse(ConflictCopy.sameJson(parseJson("""{"a":1}"""), parseJson("""{"b":1}""")))
        assertFalse(ConflictCopy.sameJson(parseJson("""{"a":1}"""), parseJson("""{"a":"1"}""")))
        assertFalse(ConflictCopy.sameJson(parseJson("""{"a":null}"""), parseJson("""{"a":1}""")))
        assertFalse(ConflictCopy.sameJson(parseJson("[1,2]"), parseJson("[2,1]")))
    }

    @Test
    fun `a Telegram message two devices each brought in makes no copy, and one that does differ is known as one`() = runBlocking {
        val repo = Repository(MemoryStore())
        repo.putVaults(listOf(Vault(id = "v1", name = "Kim", owner_id = "u1", created_at = 1_000L)))
        fun record(content: kotlinx.serialization.json.JsonElement, at: Long, seq: Long) = CardRecord(
            "tg", "v1", at, false, seq,
            jobj("type" to j("note"), "title" to j(""), "content" to content, "createdAt" to j(1_000L), "telegram" to TelegramSource("42", 9L).json).toString(),
        )
        repo.saveConflictCopy(record(android, 2_000L, 0L), record(web, 3_000L, 5L))
        assertEquals(emptyList(), repo.allCards())

        repo.saveConflictCopy(record(Doc.fromText("What was typed here"), 2_000L, 0L), record(web, 3_000L, 5L))
        assertTrue(ConflictCopy.isOne(repo.allCards().single()))
    }
}
