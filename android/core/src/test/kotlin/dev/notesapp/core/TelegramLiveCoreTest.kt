package dev.notesapp.core

import java.math.BigInteger
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TelegramLiveCoreTest {
    @Test fun convertsCardFormattingListsTodosAndDropsStandIns() {
        val doc = jobj(
            "type" to j("doc"),
            "content" to jarr(
                listOf(
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(
                            listOf(
                                jobj("type" to j("text"), "text" to j("Hello "), "marks" to jarr(listOf(jobj("type" to j("bold"))))),
                                jobj("type" to j("text"), "text" to j("world"), "marks" to jarr(listOf(jobj("type" to j("bold")), jobj("type" to j("italic"))))),
                            ),
                        ),
                    ),
                    jobj(
                        "type" to j("paragraph"),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("📎 Photo (in Telegram)")))),
                    ),
                    jobj(
                        "type" to j("codeBlock"),
                        "attrs" to jobj("language" to j("kt")),
                        "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("val x = 1")))),
                    ),
                ),
            ),
        )
        val card = Card("c1", "v1", 1000L, false, 1L, jobj("type" to j("note"), "title" to j(""), "content" to doc, "tags" to jarr(emptyList())))
        val out = TelegramToText.fromCard(card)
        assertEquals("Hello world\nval x = 1", out.text)
        // Adjacent bold runs merge into one entity spanning "Hello world" (0..11).
        val bold = out.entities.first { it.type == "messageEntityBold" }
        assertEquals(0, bold.offset)
        assertEquals(11, bold.length)
        val italic = out.entities.first { it.type == "messageEntityItalic" }
        assertEquals(6, italic.offset)
        assertEquals(5, italic.length)
        val pre = out.entities.first { it.type == "messageEntityPre" }
        assertEquals("kt", pre.language)
        assertEquals(12, pre.offset)
        assertEquals(9, pre.length)

        // Todo prefixes checkbox + title.
        val todo = Card("c2", "v1", 1000L, false, 1L, jobj("type" to j("todo"), "title" to j("Buy milk"), "status" to j("done"), "content" to Doc.empty, "tags" to jarr(emptyList())))
        assertEquals("☑ Buy milk", TelegramToText.fromCard(todo).text)
        assertEquals(TelegramToText.randomIdLong("550e8400-e29b-41d4-a716-446655440000"), TelegramToText.randomIdLong("550e8400-e29b-41d4-a716-446655440000"))
    }

    @Test fun prioritizesOnScreenComingFilesThenNewest() {
        val coming = mapOf(
            "c1" to ComingChatQueue("c1", "user", 1L, 0L, "A", "v1", listOf(100L, 90L, 80L)),
            "c2" to ComingChatQueue("c2", "user", 2L, 0L, "B", "v2", listOf(200L, 150L)),
        )
        val want = TelegramFileOrder.Want("c1", listOf(80L, 90L), at = 10_000L)
        val pick1 = TelegramFileOrder.nextFiles(coming, want, now = 15_000L, busy = emptySet())
        assertNotNull(pick1)
        assertEquals("c1", pick1.chatId)
        assertEquals(listOf(80L, 90L), pick1.ids)
        assertTrue(pick1.onScreen)

        // Expired want falls back to chat with highest newest message ID (c2: 200).
        val pick2 = TelegramFileOrder.nextFiles(coming, want, now = 90_000L, busy = setOf("c2:200"))
        assertNotNull(pick2)
        assertEquals("c2", pick2.chatId)
        assertEquals(listOf(150L), pick2.ids)
        assertTrue(!pick2.onScreen)
    }

    @Test fun reconstructsStrippedJpgAndSplitsOverlappingEntities() {
        val stripped = byteArrayOf(1, 24, 32, 10, 20, 30)
        val jpg = TelegramLiveMapper.strippedPhotoToJpg(stripped)
        assertNotNull(jpg)
        assertEquals(0xff.toByte(), jpg[0])
        assertEquals(0xd8.toByte(), jpg[1])
        assertEquals(24.toByte(), jpg[164])
        assertEquals(32.toByte(), jpg[166])
        assertEquals(0xff.toByte(), jpg[jpg.size - 2])
        assertEquals(0xd9.toByte(), jpg[jpg.size - 1])
        assertNull(TelegramLiveMapper.strippedPhotoToJpg(byteArrayOf(0, 10, 10)))

        val entities = listOf(
            TlObject("messageEntityBold", mapOf("offset" to 0, "length" to 6)),
            TlObject("messageEntityItalic", mapOf("offset" to 3, "length" to 6)),
        )
        val out = TelegramLiveMapper.exportEntities("abcdefghi", entities)
        assertEquals(3, out.size)
        assertEquals("bold", out[0]["type"].str)
        assertEquals("abc", out[0]["text"].str)
        assertEquals("def", out[1]["text"].str)
        assertEquals(listOf("bold", "italic"), out[1]["types"].arr?.mapNotNull { it.str })
        assertEquals("italic", out[2]["type"].str)
        assertEquals("ghi", out[2]["text"].str)
    }

    @Test fun roundTripsTlObjectsAesIgeAndPqFactorization() {
        assertEquals(236, TelegramTl.layer)
        val req = TlObject(
            "messages.sendMessage",
            mapOf(
                "peer" to TlObject("inputPeerUser", mapOf("user_id" to 42L, "access_hash" to 999L)),
                "message" to "Hi!",
                "random_id" to 123456789L,
                "entities" to listOf(TlObject("messageEntityBold", mapOf("offset" to 0, "length" to 2))),
            ),
        )
        val encoded = TelegramTl.encode(req)
        val decoded = TelegramTl.decode(encoded) as TlObject
        assertEquals("messages.sendMessage", decoded.name)
        assertEquals("Hi!", decoded.str("message"))
        assertEquals(123456789L, decoded.long("random_id"))
        assertEquals(42L, decoded.obj("peer")?.long("user_id"))
        assertEquals(1, decoded.objList("entities").size)

        // AES-256-IGE round-trip
        val key = ByteArray(32) { (it * 7 + 1).toByte() }
        val iv = ByteArray(32) { (it * 11 + 3).toByte() }
        val plain = ByteArray(48) { (it + 5).toByte() }
        val enc = AesIge.encrypt(plain, key, iv)
        assertContentEquals(plain, AesIge.decrypt(enc, key, iv))

        // PQ factorization of two real primes
        val pExpected = BigInteger.valueOf(1000000007L)
        val qExpected = BigInteger.valueOf(1000000009L)
        val pqBytes = MtProtoCrypto.toFixedBytes(pExpected.multiply(qExpected), 8)
        val (p, q) = MtProtoCrypto.factorizePq(pqBytes)
        assertEquals(pExpected, MtProtoCrypto.fromUnsignedBytes(p))
        assertEquals(qExpected, MtProtoCrypto.fromUnsignedBytes(q))
    }
}
