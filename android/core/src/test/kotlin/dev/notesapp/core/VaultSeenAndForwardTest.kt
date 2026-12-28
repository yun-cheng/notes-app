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
        val hiddenLocked = Vault(id = "hlock", name = "Secret", owner_id = "me", lock = "pin", hidden = true, members = 2)
        val withheldVault = Vault(id = "held", name = "Withheld", owner_id = "other", lock = "none", withheld = true)

        val cards = listOf(
            card("c1", "shared", 100L, "other", "Sam"),
            card("c2", "shared", 200L, "me", "Me"),
            card("c3", "tg1", 500L, "other", "Bob"),
            card("c4", "tg2", 500L, "other", "Bob"),
            card("c5", "tg3", 500L, "other", "Bob"),
            card("c6", "hlock", 900L, "other", "Sam"),
        )
        val index = CardIndex(cards, setOf("lock", "hlock"))
        val seen = mapOf(
            "shared" to SeenEntry(50L),
            "tg1" to SeenEntry(400L),
            "tg3" to SeenEntry(400L),
            "pers" to SeenEntry(100L, unread = true),
            "lock" to SeenEntry(100L, unread = true),
            "hlock" to SeenEntry(100L, unread = true),
            "held" to SeenEntry(100L, unread = true),
        )
        val counts = VaultSeen.unreadBySpace(index, emptyMap(), listOf(shared, tgVisited, tgFresh, tgSaved, personal, lockedVault, hiddenLocked, withheldVault), setOf("lock", "hlock"), "me", seen)
        assertEquals(1, counts["shared"])
        assertEquals(1, counts["tg1"])
        assertNull(counts["tg2"]) // fresh archive import stays calm
        assertNull(counts["tg3"]) // Saved Messages doesn't badge
        assertEquals(1, counts["pers"]) // manually marked unread
        assertEquals(1, counts["lock"]) // locked space keeps unread badge
        assertNull(counts["hlock"]) // locked hidden space never inflates unread counts
        assertNull(counts["held"]) // withheld space omitted
    }

    @Test
    fun `LockedDisplay normalizes fields, round-trips wire style key, and resolves hidden neutrally`() {
        val raw = LockedDisplay(style = "disguise", name = "  Groceries\nList  ", icon = "🛒", preview = "Milk\tand\r\neggs")
        val norm = raw.normalized()!!
        assertEquals("disguise", norm.style)
        assertEquals("Groceries List", norm.name)
        assertEquals("🛒", norm.icon)
        assertEquals("Milk and eggs", norm.preview)
        val encoded = json.encodeToString(LockedDisplay.serializer(), norm)
        assert(encoded.contains("\"style\":\"disguise\"")) { "Expected wire key 'style', got: $encoded" }
        assertEquals(norm, json.decodeFromString(LockedDisplay.serializer(), encoded))

        val overLimit = LockedDisplay(style = "disguise", name = "a".repeat(80), icon = "b".repeat(30), preview = "c".repeat(120)).normalized()!!
        assertEquals(60, overLimit.name?.length)
        assertEquals(16, overLimit.icon?.length)
        assertEquals(80, overLimit.preview?.length)

        val disguised = Vault(
            id = "v1", name = "Private Diary", owner_id = "me", lock = "pin",
            chat = VaultChatSettings(icon = "📓"),
            locked_display = LockedDisplay(style = "disguise", name = "Groceries", preview = "Milk"),
        )
        val resolvedDisguise = disguised.resolveLockedDisplay(true)
        assertEquals("Groceries", resolvedDisguise.name)
        assertEquals("📓", resolvedDisguise.icon) // falls back to chat icon when disguise icon omitted
        assertEquals("Milk", resolvedDisguise.preview)
        assertEquals(false, resolvedDisguise.showLockIcon)

        val hidden = disguised.copy(hidden = true, locked_display = LockedDisplay(style = "locked"))
        val resolvedHidden = hidden.resolveLockedDisplay(true)
        assertEquals("discreet", resolvedHidden.style)
        assertEquals("Notes", resolvedHidden.name)
        assertNull(resolvedHidden.icon)
        assertEquals("", resolvedHidden.preview)
        assertEquals(false, resolvedHidden.showLockIcon)

        val padlock = disguised.copy(locked_display = LockedDisplay(style = "locked"))
        val resolvedPadlock = padlock.resolveLockedDisplay(true)
        assertEquals("locked", resolvedPadlock.style)
        assertEquals("Private Diary", resolvedPadlock.name)
        assertNull(resolvedPadlock.icon)
        assertEquals("Locked", resolvedPadlock.preview)
        assertEquals(true, resolvedPadlock.showLockIcon)
    }

    @Test
    fun `CardIndex updating refreshes lockedLastAt and lockedActivity when a locked card changes`() {
        val c1 = card("c1", "lock", 100L, "other", "Sam")
        val initial = CardIndex(listOf(c1), setOf("lock"))
        assertEquals(100L, initial.lockedLastAt["lock"])
        assertEquals(1, initial.lockedActivity["lock"]?.size)

        // Updating timestamp on an existing locked card must invalidate cached locked metadata.
        val c1Updated = c1.copy(updatedAt = 500L, sealed = true)
        val next = initial.updating(listOf(c1Updated), setOf("lock"))
        assertEquals(500L, next.lockedLastAt["lock"])
        assertEquals(500L, next.lockedActivity["lock"]?.firstOrNull()?.at)

        // Deleting a locked card removes it from lockedLastAt/lockedActivity.
        val c1Deleted = c1Updated.copy(deleted = true)
        val afterDelete = next.updating(listOf(c1Deleted), setOf("lock"))
        assertNull(afterDelete.lockedLastAt["lock"])
        assertNull(afterDelete.lockedActivity["lock"])
    }

    @Test
    fun `VaultOps apply marks non-owner E2EE member as withheld when clearing PIN and keeps lock none while awaiting grant`() {
        val memberVault = Vault(
            id = "e2ee", name = "Shared Secret", owner_id = "owner", lock = "pin", role = "editor",
            encryption = jobj("version" to j(1), "member" to jobj("public" to j("pk"), "grant" to j("g"))),
        )
        val updated = VaultOps.apply(VaultChanges(clearPin = true), memberVault)
        assertEquals("none", updated.lock)
        assertEquals(true, updated.withheld)
        assertEquals(true, updated.encryption.obj?.get("member").isNull)

        val waiting = updated.copy(withheld = true)
        val requested = VaultOps.apply(
            VaultChanges(encryption = jobj("version" to j(1), "member" to jobj("public" to j("pk2")))),
            waiting,
        )
        assertEquals("none", requested.lock)
        assertEquals(true, requested.withheld)

        val localE2ee = VaultOps.newLocalVault(
            id = "v-new",
            ownerId = "me",
            changes = VaultChanges(name = "Vault", pin = jobj("hash" to j("h")), encryption = jobj("version" to j(1), "wrapped" to j("w"))),
            now = 1000L,
        )
        assertNull(localE2ee.pin)
        assertEquals("pin", localE2ee.lock)
    }

    @Test
    fun `VaultKeys pinKey rejects excessive Argon2id memory or memory times iterations`() {
        val hugeMemory = jobj("name" to j("argon2id"), "salt" to j("c2FsdA=="), "memory" to j(300_000L), "iterations" to j(2L), "parallelism" to j(1L))
        assertNull(VaultKeys.pinKey("1234", hugeMemory))
        val hugeProduct = jobj("name" to j("argon2id"), "salt" to j("c2FsdA=="), "memory" to j(262_144L), "iterations" to j(4L), "parallelism" to j(1L))
        assertNull(VaultKeys.pinKey("1234", hugeProduct))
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
        val div = VaultSeen.unreadDivider(items, prevSeen = SeenEntry(150L), isShared = true, accountId = "me")
        assertEquals(UnreadDivider("c4", 2), div)
        assertEquals("2 unread messages", div?.label)
        assertNull(VaultSeen.unreadDivider(items, prevSeen = null, isShared = false, accountId = "me"))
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
