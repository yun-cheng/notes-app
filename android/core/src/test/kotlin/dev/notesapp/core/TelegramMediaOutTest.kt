package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TelegramMediaOutTest {
    private fun cardWith(content: kotlinx.serialization.json.JsonElement, authorId: String? = "me", tgChat: String? = "100", tgId: Long? = 1L): Card {
        val fields = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "type" to j("note"),
            "title" to j(""),
            "content" to content,
            "tags" to jarr(emptyList()),
            "createdAt" to j(1000L),
        )
        if (authorId != null) fields["author"] = CardAuthor(authorId, authorId).json
        if (tgChat != null && tgId != null) fields["telegram"] = TelegramSource(tgChat, tgId).json
        return Card("c1", "v1", 1000L, false, 1L, JsonObject(fields))
    }

    @Test
    fun `extract prefers edited photo copy and identifies stickers, videos, voice, and files`() {
        val photo = jobj("type" to j("photo"), "attrs" to jobj("id" to j("p1"), "edited" to j("p1-ed")))
        val sticker = jobj(
            "type" to j("photo"),
            "attrs" to jobj(
                "id" to j("s1"),
                "look" to j("sticker"),
                "emoji" to j("🔥"),
                "motion" to jobj("id" to j("s1-mot"), "mime" to j(StickerFile.MIME), "size" to j(1024L)),
            ),
        )
        val voice = jobj(
            "type" to j("file"),
            "attrs" to jobj("id" to j("a1"), "name" to j("v.ogg"), "mime" to j("audio/ogg"), "duration" to j(3.5), "peaks" to jarr(listOf(j(0.2), j(0.8)))),
        )
        val vid = jobj(
            "type" to j("file"),
            "attrs" to jobj("id" to j("vid1"), "name" to j("clip.mp4"), "mime" to j("video/mp4"), "width" to j(640), "height" to j(480), "duration" to j(12.0), "look" to j("round")),
        )
        val card = cardWith(Doc.of(listOf(photo, sticker, voice, vid)))
        val media = TelegramMediaOut.extract(card)
        assertEquals(4, media.size)
        assertEquals(OutgoingTelegramMedia.Photo("p1-ed"), media[0])
        assertEquals(OutgoingTelegramMedia.Sticker("s1", motionId = "s1-mot", emoji = "🔥"), media[1])
        val v = media[2] as OutgoingTelegramMedia.Voice
        assertEquals("a1", v.id)
        assertEquals(2, v.peaks.size)
        val mVid = media[3] as OutgoingTelegramMedia.Video
        assertEquals("round", mVid.look)
    }

    @Test
    fun `packWaveform5Bit encodes 5-bit samples cleanly`() {
        val packed = TelegramMediaOut.packWaveform5Bit(listOf(1.0, 0.0, 1.0))
        assertEquals(2, packed.size)
        assertEquals(31, packed[0].toInt() and 0x1F)
        assertEquals(0, (packed[0].toInt() ushr 5) and 0x07)
    }

    @Test
    fun `isNewFromMe takes only what this account wrote since linking, never a kept copy or an entry with no author`() {
        val mine = cardWith(Doc.fromText("Lunch?"), tgChat = null)
        fun isNew(card: Card) = TelegramMediaOut.isNewFromMe(card, "me", since = 1000L)
        assertTrue(isNew(mine))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("author", null))))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("author", CardAuthor("telegram:user7", "Kim").json))))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("title", j("Untitled (conflict copy)")))))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("title", j("Untitled (rescued copy)")))))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("createdAt", j(999L)))))
        assertFalse(isNew(mine.copy(payload = mine.payload.with("telegram", TelegramSource("42", 9L).json))))
    }

    @Test
    fun `canDeleteInTelegram allows own messages everywhere and peer messages in 1-on-1 chats`() {
        val dm = Vault("v1", "DM", "me", chat = VaultChatSettings(telegram = TelegramSpaceLink("100", personal = true)))
        val group = Vault("v2", "Group", "me", chat = VaultChatSettings(telegram = TelegramSpaceLink("100", personal = false)))
        val own = cardWith(Doc.empty, authorId = "me")
        val other = cardWith(Doc.empty, authorId = "other")
        assertTrue(TelegramMediaOut.canDeleteInTelegram(own, dm, "me"))
        assertTrue(TelegramMediaOut.canDeleteInTelegram(other, dm, "me"))
        assertTrue(TelegramMediaOut.canDeleteInTelegram(own, group, "me"))
        assertFalse(TelegramMediaOut.canDeleteInTelegram(other, group, "me"))
    }
}
