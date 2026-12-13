package dev.notesapp.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ExternalImportersTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test fun whatsappVaultChatSettingsAndTelegramAttachmentId() {
        val dm = Vault(
            id = "v-wa",
            name = "Alex",
            owner_id = "u1",
            chat = VaultChatSettings(whatsapp = WhatsAppSpaceLink(chat = "whatsapp:alex", personal = true)),
        )
        assertTrue(dm.isChatSpace)
        assertTrue(dm.isOneOnOne(0))
        assertTrue(dm.isOneOnOne(5))

        val group = Vault(
            id = "v-wag",
            name = "Trip",
            owner_id = "u1",
            chat = VaultChatSettings(whatsapp = WhatsAppSpaceLink(chat = "whatsapp:trip", personal = false)),
        )
        assertTrue(group.isChatSpace)
        assertFalse(group.isOneOnOne(0))

        val a1 = TelegramImport.attachmentId("v1", "user200", 42L)
        val a2 = TelegramImport.attachmentId("v1", "user200", 42L)
        val a3 = TelegramImport.attachmentId("v1", "user200", 43L)
        assertEquals(a1, a2)
        assertNotEquals(a1, a3)
        assertTrue(a1.startsWith("tgatt-") && a1.length == 26)
    }

    @Test fun parsesIosAndAndroidWhatsAppExportsWithUnicodeSendersAndDeterministicIds() {
        val ios = """
            [12/25/23, 9:15:00 AM] Alex: Messages and calls are end-to-end encrypted.
            [12/25/23, 9:16:05 AM] Alex: Morning! <This message was edited>
            [12/25/23, 9:17:10 AM] 田中太郎: <attached: 00000001-PHOTO-2023-12-25.jpg>
            Check out https://maps.google.com/?q=35.6812,139.7671
            [12/25/23, 9:18:00 AM] Alex: You deleted this message
        """.trimIndent()
        val parsed = WhatsAppImport.parse(ios, "WhatsApp Chat with Alex.txt", ZoneId.of("UTC"))
        assertEquals("Alex", parsed.name)
        assertTrue(parsed.personal)
        assertEquals(2, parsed.messages.size)
        assertTrue(parsed.messages[0].edited)
        assertEquals("Morning!", parsed.messages[0].text)
        assertEquals("00000001-PHOTO-2023-12-25.jpg", parsed.messages[1].attachment?.filename)
        assertEquals(WhatsAppImport.MediaKind.photo, parsed.messages[1].attachment?.kind)
        assertNotNull(parsed.messages[1].location)
        assertEquals(35.6812, parsed.messages[1].location!!.lat, 1e-4)

        val unicodeAuthor = WhatsAppImport.author("田中太郎", "Alex", CardAuthor("me-1", "Me"))
        assertTrue(unicodeAuthor.id.startsWith("wa:"))
        assertNotEquals("wa:", unicodeAuthor.id)
        val otherUnicode = WhatsAppImport.author("佐藤花子", "Alex", CardAuthor("me-1", "Me"))
        assertNotEquals(unicodeAuthor.id, otherUnicode.id)

        val selfAuthor = WhatsAppImport.author("Alex", "Alex", CardAuthor("me-1", "Me"))
        assertEquals("me-1", selfAuthor.id)

        val id1 = WhatsAppImport.cardId("v1", parsed.chatKey, parsed.messages[0], 0)
        val id2 = WhatsAppImport.cardId("v1", parsed.chatKey, parsed.messages[0], 0)
        val id3 = WhatsAppImport.cardId("v1", parsed.chatKey, parsed.messages[0], 1)
        assertEquals(id1, id2)
        assertNotEquals(id1, id3)
        assertTrue(id1.startsWith("wa-") && id1.length == 27)

        val androidLatAm = """
            24/12/2023, 3:45 p. m. - Maria: IMG-20231224-WA0001.webp (file attached)
            Sticker!
        """.trimIndent()
        val parsedAndroid = WhatsAppImport.parse(androidLatAm, "WhatsApp Chat with Maria.txt", ZoneId.of("UTC"))
        assertEquals(1, parsedAndroid.messages.size)
        assertEquals(WhatsAppImport.MediaKind.sticker, parsedAndroid.messages[0].attachment?.kind)
        assertEquals("Sticker!", parsedAndroid.messages[0].text)
    }

    @Test fun parsesGoogleKeepChecklistsLabelsColorsAndArchive() {
        val raw = json.parseToJsonElement(
            """
            {
              "title": "Groceries",
              "textContent": "Before dinner",
              "listContent": [
                {"text": "Milk", "isChecked": true},
                {"text": "Eggs", "isChecked": false}
              ],
              "labels": [{"name": "Errands"}, {"name": "Home"}],
              "color": "TEAL",
              "isPinned": true,
              "isArchived": true,
              "isTrashed": false,
              "createdTimestampUsec": 1700000000000000,
              "userEditedTimestampUsec": 1700000100000000,
              "attachments": [{"filePath": "receipt.jpg", "mimetype": "image/jpeg"}]
            }
            """.trimIndent(),
        )
        assertTrue(ExternalImporters.isKeepNoteJson(raw))
        val note = ExternalImporters.parseKeepNote(raw, now = 1800000000000L)
        assertNotNull(note)
        assertEquals("Groceries", note.title)
        assertEquals(listOf("Errands", "Home"), note.tags)
        assertEquals("blue", note.color)
        assertTrue(note.archived)
        assertFalse(note.trashed)
        assertNotNull(note.pinnedAt)
        assertEquals(1, note.attachments.size)
        assertEquals(1700000000000L, note.createdAt)
        assertEquals(1700000100000L, note.editedAt)
        val cid = ExternalImporters.keepCardId("v1", note.dedupSeed)
        assertTrue(cid.startsWith("keep-") && cid.length == 29)
    }

    @Test fun parsesDayOneWithSingleSlashMomentAndLocation() {
        val raw = json.parseToJsonElement(
            """
            {
              "entries": [
                {
                  "uuid": "ABC-123",
                  "creationDate": "2024-05-01T10:00:00Z",
                  "modifiedDate": "2024-05-01T12:00:00Z",
                  "text": "# Kyoto Walk\n\n![](dayone-moment:/photo/abc)\nGreat tea\\.",
                  "starred": true,
                  "tags": ["travel", "japan"],
                  "location": {
                    "latitude": 35.0116,
                    "longitude": 135.7681,
                    "placeName": "Gion",
                    "localityName": "Kyoto"
                  },
                  "photos": [{"md5": "deadbeef", "type": "jpeg"}]
                }
              ]
            }
            """.trimIndent(),
        )
        assertTrue(ExternalImporters.isDayOneJson(raw))
        val entries = ExternalImporters.parseDayOneExport(raw, now = 1800000000000L)
        assertEquals(1, entries.size)
        val e = entries[0]
        assertEquals("Kyoto Walk", e.title)
        assertEquals(listOf("travel", "japan"), e.tags)
        assertNotNull(e.pinnedAt)
        assertEquals("Gion, Kyoto", e.location?.label)
        assertEquals(1, e.media.size)
        assertEquals("deadbeef", e.media[0].md5)
        val text = Doc.plainText(e.content)
        assertFalse(text.contains("dayone-moment"))
        assertTrue(text.contains("Great tea."))
        val cid = ExternalImporters.dayOneCardId("v1", e.uuid)
        assertTrue(cid.startsWith("do-") && cid.length == 27)
    }

    @Test fun convertsNotionBlocksRespectingTipTapCodeExclusivityAndDeterministicIds() {
        val blocks = listOf(
            json.parseToJsonElement(
                """
                {
                  "type": "paragraph",
                  "paragraph": {
                    "rich_text": [
                      {
                        "plain_text": "codeLink",
                        "href": "https://example.com",
                        "annotations": {"code": true, "bold": true}
                      }
                    ]
                  }
                }
                """.trimIndent(),
            ) as JsonObject,
            json.parseToJsonElement(
                """{"type": "table_row", "table_row": {"cells": [[{"plain_text": "A"}], [{"plain_text": "B"}]]}}""",
            ) as JsonObject,
            json.parseToJsonElement(
                """{"type": "equation", "equation": {"expression": "E = mc^2"}}""",
            ) as JsonObject,
            json.parseToJsonElement(
                """{"type": "child_page", "child_page": {"title": "Subpage"}}""",
            ) as JsonObject,
            json.parseToJsonElement(
                """{"type": "image", "image": {"type": "external", "external": {"url": "https://cdn.example.com/pic.png"}}}""",
            ) as JsonObject,
        )
        val res = ExternalImporters.notionBlocksToDoc(blocks)
        assertEquals(1, res.media.size)
        assertEquals("pic.png", res.media[0].name)
        assertEquals("photo", res.media[0].kind)

        val firstParagraph = res.content.obj?.get("content").arr?.firstOrNull()?.obj
        val firstMarks = firstParagraph?.get("content").arr?.firstOrNull()?.obj?.get("marks").arr
        assertEquals(1, firstMarks?.size)
        assertEquals("code", firstMarks?.first()?.obj?.get("type").str)

        val plain = Doc.plainText(res.content)
        assertTrue(plain.contains("A | B"))
        assertTrue(plain.contains("E = mc^2"))
        assertTrue(plain.contains("Subpage"))

        val cid = ExternalImporters.notionCardId("v1", "11111111-2222-3333-4444-555555555555")
        val cidNoHyphen = ExternalImporters.notionCardId("v1", "11111111222233334444555555555555")
        assertEquals(cid, cidNoHyphen)
        assertTrue(cid.startsWith("ntn-") && cid.length == 28)

        val aid = ExternalImporters.notionAttachmentId("v1", "11111111-2222-3333-4444-555555555555", 0, "Pic.PNG")
        val aidLower = ExternalImporters.notionAttachmentId("v1", "11111111222233334444555555555555", 0, "pic.png")
        assertEquals(aid, aidLower)
        assertTrue(aid.startsWith("ntnatt-") && aid.length == 27)

        val gpCid = ExternalImporters.googlePhotoCardId("v1", "item-1")
        val gpAid = ExternalImporters.googlePhotoAttachmentId("v1", "item-1")
        assertTrue(gpCid.startsWith("gp-") && gpCid.length == 27)
        assertTrue(gpAid.startsWith("gpatt-") && gpAid.length == 26)
    }

    @Test fun markdownUuidStripAndLocalMediaRefExtraction() {
        assertEquals("Roadmap", ExternalImporters.stripNotionUuid("Roadmap 0123456789abcdef0123456789abcdef"))
        assertTrue(ExternalImporters.hasNotionUuid("Export/Roadmap 0123456789abcdef0123456789abcdef.md"))
        assertFalse(ExternalImporters.hasNotionUuid("Export/Roadmap.md"))

        val md = """
            ![cover](images/a (1).png "Title")
            ![already](attachment:att-123)
            `![inline](ignored.png)`
            ```
            ![fenced](ignored2.png)
            ```
            ![[diagram.png|200]]
            ![[Other Note.md]]
        """.trimIndent()
        val (cleaned, refs) = ExternalImporters.extractLocalMediaRefs(md, "notes/sub/page.md")
        assertEquals(2, refs.size)
        assertEquals("notes/sub/images/a (1).png", refs[0].resolved)
        assertEquals("notes/sub/diagram.png", refs[1].resolved)
        assertTrue(cleaned.contains("attachment:att-123"))
        assertTrue(cleaned.contains("![inline](ignored.png)"))
        assertTrue(cleaned.contains("![fenced](ignored2.png)"))
        assertTrue(cleaned.contains("![[Other Note.md]]"))
    }

    @Test fun reconcilesNotionAndTelegramSyncedLinks() {
        val localNotion = listOf(
            ExternalImporters.LinkedNotionSource("p-local", "page", "Local Only", "v1", 100L, 100L),
            ExternalImporters.LinkedNotionSource("p-del", "page", "Will Delete", "v1", 100L, 100L),
        )
        val remoteNotion = listOf(
            SyncedIntegrationLink("notion", "p-del", "page", "Will Delete", "v1", lastSyncedAt = 100L, deleted = true, updatedAt = 200L),
            SyncedIntegrationLink("notion", "p-remote", "database", "Tasks DB", "v2", lastSyncedAt = 300L, deleted = false, updatedAt = 300L),
        )
        val nRes = ExternalImporters.reconcileNotionLinks(localNotion, remoteNotion)
        assertTrue(nRes.changed)
        assertEquals(listOf("p-remote", "p-local"), nRes.next.map { it.id })
        assertEquals(listOf("p-local"), nRes.pushToServer.map { it.id })

        val vaults = listOf(
            Vault(id = "v-tg", name = "Sam", owner_id = "u1", chat = VaultChatSettings(telegram = TelegramSpaceLink(chat = "user200", personal = true))),
        )
        val cards = listOf(
            Card(
                id = "tg-1",
                vaultId = "v-tg",
                updatedAt = 100L,
                deleted = false,
                seq = 1L,
                payload = jobj("telegram" to TelegramSource("user200", 99L).json),
            ),
        )
        val localTg = mapOf(
            "user100" to TelegramLocalLink(chatId = "user100", vaultId = "v-old", mode = "all", since = 100L),
            "user300" to TelegramLocalLink(chatId = "user300", vaultId = "v-local", mode = "all", since = 100L),
        )
        val remoteTg = listOf(
            SyncedTelegramLink("user100", 100L, "v-old", "Old", "all", since = 100L, deleted = true, updatedAt = 200L),
            SyncedTelegramLink("user200", 200L, "v-tg", "Sam", "scroll", since = 50L, deleted = false, updatedAt = 150L),
        )
        val tRes = ExternalImporters.reconcileTelegramLinks(localTg, remoteTg, vaults, cards, me = "user1")
        assertTrue(tRes.changed)
        assertNull(tRes.next["user100"])
        assertEquals(listOf("user200"), tRes.adoptedChatIds)
        assertEquals(99L, tRes.next["user200"]?.newestId)
        assertEquals(true, tRes.next["user200"]?.complete)
        assertEquals("scroll", tRes.next["user200"]?.mode)
        assertEquals(listOf("user300"), tRes.pushToServer.map { it.chatId })
    }
}
