package dev.notesapp.core

import java.io.ByteArrayOutputStream
import java.util.zip.GZIPOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

class RichMediaTest {
    private fun noteWithText(text: String, extra: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap()): Card {
        val doc = jobj("type" to j("doc"), "content" to jarr(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(text))))))))
        return Card("c1", "v1", 1L, false, 1L, kotlinx.serialization.json.JsonObject(mapOf("type" to j("note"), "title" to j(""), "content" to doc) + extra))
    }

    @Test fun bigEmojiCountsOneToThreeOnly() {
        assertEquals(1, BigEmoji.emojiOnlyCount("🔥"))
        assertEquals(2, BigEmoji.emojiOnlyCount("👍🏽 🎉"))
        assertEquals(3, BigEmoji.emojiOnlyCount("👨‍👩‍👧 🇯🇵 1️⃣"))
        assertEquals(0, BigEmoji.emojiOnlyCount("🔥 🔥 🔥 🔥"))
        assertEquals(0, BigEmoji.emojiOnlyCount("hello 🔥"))
        assertEquals(0, BigEmoji.emojiOnlyCount("©"))
        assertEquals(0, BigEmoji.emojiOnlyCount(""))
        for (mod in listOf("\uFE0F", "\u20E3", "\u200D", "\u200D\uFE0F", "\uD83C\uDDEF")) {
            assertFalse(BigEmoji.isWholeEmoji(mod), "standalone modifier should not count as emoji")
            assertEquals(0, BigEmoji.emojiOnlyCount(mod))
        }

        val m = BigEmoji.bigEmojiOf(noteWithText("🎉🔥"))
        assertEquals(BigEmoji.Match("🎉🔥", 2), m)
        assertNull(BigEmoji.bigEmojiOf(noteWithText("🎉", mapOf("title" to j("Has title")))))
        assertNull(BigEmoji.bigEmojiOf(noteWithText("🎉", mapOf("forwardedFrom" to j("Sam")))))
        assertNull(BigEmoji.bigEmojiOf(noteWithText("🎉", mapOf("service" to j("pinned")))))
    }

    @Test fun stickerFileReadsGzippedLottieAndRejectsBombsOrNonLottie() {
        val validJson = """{"w":512,"h":512,"fr":60,"ip":0,"op":60,"layers":[]}"""
        val gzipped = ByteArrayOutputStream().also { baos ->
            GZIPOutputStream(baos).use { it.write(validJson.toByteArray()) }
        }.toByteArray()
        assertEquals(validJson, StickerFile.readSticker(gzipped))
        assertEquals(validJson, StickerFile.readSticker(validJson.toByteArray()))
        // Oversized payload is rejected.
        assertNull(StickerFile.readSticker(gzipped, most = 10))
        // Non-Lottie JSON is rejected.
        assertNull(StickerFile.readSticker("""{"hello":"world"}""".toByteArray()))
        // Sticker motion is not treated as a Live Photo.
        val stickerFacts = PhotoFacts(motion = PhotoMotion("m1", StickerFile.MIME, 1024L))
        assertNull(PhotoMeta.liveMotion(stickerFacts))
    }
}
