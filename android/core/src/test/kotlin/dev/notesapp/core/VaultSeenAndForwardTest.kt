package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class VaultSeenAndForwardTest {
    private fun card(
        id: String,
        vaultId: String,
        createdAt: Long,
        authorId: String? = null,
        authorName: String? = null,
        title: String = "Hello",
        forwardedFrom: String? = null,
        service: String? = null,
    ): Card {
        val fields = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "type" to j("note"),
            "title" to j(title),
            "content" to Doc.empty,
            "tags" to jarr(emptyList()),
            "createdAt" to j(createdAt),
        )
        if (authorId != null) fields["author"] = CardAuthor(authorId, authorName ?: authorId).json
        if (forwardedFrom != null) fields["forwardedFrom"] = j(forwardedFrom)
        if (service != null) fields["service"] = j(service)
        return Card(id, vaultId, createdAt, false, 1L, JsonObject(fields))
    }

    @Test
    fun `SeenEntry parses numeric and object forms`() {
        assertEquals(SeenEntry(1234L, false), SeenEntry.parse(j(1234L)))
        assertEquals(SeenEntry(5678L, true), SeenEntry.parse(jobj("at" to j(5678L), "unread" to j(true))))
        assertEquals(SeenEntry(5678L, false), SeenEntry.parse(jobj("at" to j(5678L))))
        assertNull(SeenEntry.parse(null))
    }

    @Test
    fun `mergeRemote advances watermarks and respects manual unread without regressing`() {
        assertEquals(SeenEntry(200L, false), VaultSeen.mergeRemote(SeenEntry(100L), SeenEntry(200L)))
        assertNull(VaultSeen.mergeRemote(SeenEntry(200L), SeenEntry(100L)))
        assertEquals(SeenEntry(200L, true), VaultSeen.mergeRemote(SeenEntry(200L), SeenEntry(150L, unread = true)))
        assertNull(VaultSeen.mergeRemote(SeenEntry(200L, true), SeenEntry(200L, unread = true)))
        assertEquals(SeenEntry(300L, false), VaultSeen.mergeRemote(SeenEntry(200L, true), SeenEntry(300L, unread = false)))
    }

    @Test
    fun `unreadBySpace counts shared spaces, visited Telegram chats, and manually unread spaces`() {
        val shared = Vault(id = "shared", name = "Shared", owner_id = "me", members = 2)
        val tgVisited = Vault(id = "tg1", name = "TG Visited", owner_id = "me", chat = VaultChatSettings(telegram = TelegramSpaceLink("101")))
        val tgFresh = Vault(id = "tg2", name = "TG Fresh", owner_id = "me", chat = VaultChatSettings(telegram = TelegramSpaceLink("102")))
        val tgSaved = Vault(id = "tg3", name = "Saved", owner_id = "me", chat = VaultChatSettings(telegram = TelegramSpaceLink("103", saved = true)))
        val personal = Vault(id = "pers", name = "Personal", owner_id = "me")
        val lockedVault = Vault(id = "lock", name = "Locked", owner_id = "me", lock = "pin")
        val withheldVault = Vault(id = "held", name = "Withheld", owner_id = "other", lock = "none", withheld = true)

        val cards = listOf(
            card("c1", "shared", 100L, "other", "Sam"),
            card("c2", "shared", 200L, "me", "Me"),
            card("c3", "tg1", 500L, "other", "Bob"),
            card("c4", "tg2", 500L, "other", "Bob"),
            card("c5", "tg3", 500L, "other", "Bob"),
        )
        val index = CardIndex(cards, setOf("lock"))
        val seen = mapOf(
            "shared" to SeenEntry(50L),
            "tg1" to SeenEntry(400L),
            "tg3" to SeenEntry(400L),
            "pers" to SeenEntry(100L, unread = true),
            "lock" to SeenEntry(100L, unread = true),
            "held" to SeenEntry(100L, unread = true),
        )
        val counts = VaultSeen.unreadBySpace(index, emptyMap(), listOf(shared, tgVisited, tgFresh, tgSaved, personal, lockedVault, withheldVault), setOf("lock"), "me", seen)
        assertEquals(1, counts["shared"])
        assertEquals(1, counts["tg1"])
        assertNull(counts["tg2"]) // fresh archive import stays calm
        assertNull(counts["tg3"]) // Saved Messages doesn't badge
        assertEquals(1, counts["pers"]) // manually marked unread
        assertEquals(1, counts["lock"]) // locked space keeps unread badge
        assertNull(counts["held"]) // withheld space omitted
    }

    @Test
    fun `unreadDivider finds first unread message from others skipping service lines`() {
        val items = listOf(
            StreamItem(card("c1", "v", 100L, "other"), "2026-12-12", 100L),
            StreamItem(card("c2", "v", 200L, "other", service = "pinned"), "2026-12-12", 200L),
            StreamItem(card("c3", "v", 250L, "me"), "2026-12-12", 250L),
            StreamItem(card("c4", "v", 300L, "other"), "2026-12-12", 300L),
            StreamItem(card("c5", "v", 400L, "other"), "2026-12-12", 400L),
        )
        val div = VaultSeen.unreadDivider(items, prevSeen = 150L, isShared = true, accountId = "me")
        assertEquals(UnreadDivider("c4", 2), div)
        assertEquals("2 unread messages", div?.label)
        assertNull(VaultSeen.unreadDivider(items, prevSeen = 0L, isShared = false, accountId = "me"))
    }

    @Test
    fun `CardReply normalizes quote and preserves round-trip serialization`() {
        val target = card("orig", "v", 100L, "sam", "Sam", title = "Full entry title")
        val reply = CardReply.of(target, "  selected\n   passage  ")
        assertEquals("selected passage", reply.quote)
        assertEquals("selected passage", reply.preview)
        assertEquals(reply, CardReply.from(reply.json))

        val plain = CardReply.of(target, "   ")
        assertNull(plain.quote)
        assertEquals("Full entry title", plain.preview)
    }

    @Test
    fun `ForwardEntry attribution and doc preparation`() {
        val c1 = card("1", "v1", 100L, "sam", "Sam", forwardedFrom = "Alice")
        assertEquals("Alice", ForwardEntry.attribution(c1, "Team"))
        val c2 = card("2", "v1", 100L, "sam", "Sam")
        assertEquals("Sam", ForwardEntry.attribution(c2, "Team"))
        val c3 = card("3", "v1", 100L)
        assertEquals("Team", ForwardEntry.attribution(c3, "Team"))

        val photo = jobj(
            "type" to j("photo"),
            "attrs" to jobj("id" to j("p1"), "tgFileId" to j("tg123"), "original" to jobj("id" to j("p1-orig"))),
        )
        val doc = Doc.of(listOf(photo))
        val prepared = ForwardEntry.prepareDoc(doc, mapOf("p1" to "p2", "p1-orig" to "p2-orig"), stripTelegramIds = true)
        val attrs = prepared["content"].arr!![0]["attrs"].obj!!
        assertEquals("p2", attrs["id"].str)
        assertEquals("p2-orig", attrs["original"]["id"].str)
        assertNull(attrs["tgFileId"])
    }
}
