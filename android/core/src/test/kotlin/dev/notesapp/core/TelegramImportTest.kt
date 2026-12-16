package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class TelegramImportTest {
    @Test fun parsesFullExportFormatsEntitiesAlbumsPinsAndDeterministicIds() {
        val json = """
            {
              "personal_information": { "user_id": 100 },
              "chats": {
                "list": [
                  {
                    "id": 200,
                    "name": "Sam",
                    "type": "personal_chat",
                    "messages": [
                      {
                        "id": 1, "type": "message", "date_unixtime": "1700000000",
                        "from": "Me", "from_id": "user100",
                        "text_entities": [
                          {"type": "bold", "text": "Hello"},
                          {"type": "plain", "text": " "},
                          {"type": "spoiler", "text": "secret"}
                        ]
                      },
                      {
                        "id": 2, "type": "message", "date_unixtime": "1700000000",
                        "from": "Sam", "from_id": "user200",
                        "photo": "photos/a.jpg", "width": 1200, "height": 900, "text": "Cap"
                      },
                      {
                        "id": 3, "type": "message", "date_unixtime": "1700000000",
                        "from": "Sam", "from_id": "user200",
                        "photo": "photos/b.jpg", "width": 800, "height": 1000, "text": ""
                      },
                      {
                        "id": 4, "type": "service", "date_unixtime": "1700000010",
                        "actor": "Me", "actor_id": "user100",
                        "action": "pin_message", "message_id": 1
                      },
                      {
                        "id": 5, "type": "message", "date_unixtime": "1700000020",
                        "from": "Sam", "from_id": "user200",
                        "media_type": "sticker", "file": "stickers/wave.tgs", "thumbnail": "stickers/wave.webp", "sticker_emoji": "👋"
                      }
                    ]
                  },
                  {
                    "id": 300, "name": "News", "type": "public_channel",
                    "messages": [{"id": 1, "type": "message", "date_unixtime": "1700000005", "text": "Post"}]
                  }
                ]
              }
            }
        """.trimIndent()

        val ex = TelegramImport.readExport(json, "export")
        assertNotNull(ex)
        assertEquals("user100", ex.me)
        assertEquals(2, ex.chats.size)

        val tabs = TelegramImport.chatKindTabs(ex.chats.map { it.type })
        assertEquals(listOf(TelegramChatKind.All, TelegramChatKind.Chats, TelegramChatKind.Channels), tabs.map { it.kind })
        assertTrue(TelegramImport.canBringIn("personal_chat"))
        assertFalse(TelegramImport.canBringIn("public_channel"))

        val dm = ex.chats[0]
        val msgs = TelegramImport.messages(dm, ex.me, CardAuthor("acc-1", "Owner"))
        assertEquals(5, msgs.size)
        // Same-second messages preserve order with +1ms increments.
        assertTrue(msgs[0].at < msgs[1].at && msgs[1].at < msgs[2].at)
        assertEquals("acc-1", msgs[0].author.id)
        assertEquals("telegram:user200", msgs[1].author.id)
        // Photos in same second from same sender form an album keyed by the first message ID.
        assertEquals(2L, msgs[1].album)
        assertEquals(2L, msgs[2].album)
        // Pin service line targets message 1.
        assertTrue(msgs[3].service)
        assertEquals(1L, msgs[3].pins)
        // Animated .tgs sticker keeps animation path and thumbnail path.
        assertEquals("sticker", msgs[4].media?.look)
        assertEquals("export/stickers/wave.tgs", msgs[4].media?.animation)
        assertEquals("export/stickers/wave.webp", msgs[4].media?.path)

        // Deterministic cardId is stable and UUID-shaped.
        val id1 = TelegramImport.cardId("v1", "200", 1L)
        assertEquals(id1, TelegramImport.cardId("v1", "200", 1L))
        assertEquals(36, id1.length)
        assertTrue(TelegramImport.chatMatches("Zoë Lee", "lee zoe"))
    }

    @Test fun streamDeduplicatesSameTelegramMessageAcrossLocalAndEchoCards() {
        fun note(id: String, vault: String, createdAt: Long, tg: TelegramSource?, media: String? = null): Card {
            var p = jobj("type" to j("note"), "title" to j(""), "content" to Doc.fromText("hi"), "tags" to jstrings(emptyList()), "createdAt" to j(createdAt))
            if (media != null) p = p.with("media", j(media))
            val base = Card(id = id, vaultId = vault, updatedAt = createdAt, deleted = false, seq = 1L, payload = p)
            return if (tg != null) base.withTelegram(tg) else base
        }

        val local = note("local-uuid", "v1", 10_000L, TelegramSource("200", 42L))
        val echo = note("tg-det-id", "v1", 10_500L, TelegramSource("200", 42L))
        val comingDup = note("tg-coming", "v1", 20_000L, TelegramSource("200", 43L, coming = TelegramComing("photo")))
        val richDup = note("local-photo", "v1", 20_100L, TelegramSource("200", 43L), media = "photo")
        val otherVault = note("other-vault", "v2", 10_600L, TelegramSource("200", 42L))

        val index = CardIndex(listOf(local, echo, comingDup, richDup, otherVault))
        val v1Items = Stream.items(index, StreamFilter(vaultId = "v1"))
        assertEquals(listOf("local-uuid", "local-photo"), v1Items.map { it.card.id })

        // Same Telegram message in a different vault is NOT collapsed with v1.
        val allItems = Stream.items(index, StreamFilter())
        assertEquals(listOf("local-uuid", "other-vault", "local-photo"), allItems.map { it.card.id })
    }
}
