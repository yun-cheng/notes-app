package dev.notesapp.core

import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChatWaveTest {
    private fun entry(
        id: String,
        vaultId: String = "v1",
        createdAt: Long = 1_000_000L,
        title: String = "Secret text",
        extra: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap(),
    ): Card {
        val base = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "type" to j("note"),
            "title" to j(title),
            "content" to Doc.of(listOf(jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j("Body words"))))))),
            "tags" to jarr(emptyList()),
            "createdAt" to j(createdAt),
        )
        base.putAll(extra)
        return Card(id, vaultId, createdAt, false, 1L, JsonObject(base))
    }

    @Test
    fun `effectiveExpiresAt uses minimum of per-entry and vault auto-delete deadlines`() {
        val c = entry("c1", createdAt = 10_000L, extra = mapOf("expiresAt" to j(20_000L)))
        val slowVault = VaultChatSettings(autoDeleteSeconds = 300) // 310_000
        val fastVault = VaultChatSettings(autoDeleteSeconds = 5)   // 15_000
        assertEquals(20_000L, c.effectiveExpiresAt(slowVault))
        assertEquals(15_000L, c.effectiveExpiresAt(fastVault))
        assertTrue(c.isExpired(fastVault, now = 15_000L))
        assertFalse(c.isExpired(fastVault, now = 14_999L))
        // Service lines never inherit vault auto-delete.
        val service = entry("c2", createdAt = 10_000L, extra = mapOf("service" to j("joined")))
        assertNull(service.effectiveExpiresAt(fastVault))
    }

    @Test
    fun `viewOnce masks displayTitle, reply previews, search, contains, map points, and scheduling`() {
        val loc = CardLocation(lat = 37.77, lng = -122.41, label = "SF")
        val c = entry(
            "v1",
            title = "Top Secret",
            extra = mapOf("viewOnce" to j(true), "location" to loc.json),
        )
        assertTrue(c.viewOnce)
        assertEquals("View-once message", c.displayTitle)
        assertEquals("View-once message", CardReply.of(c).preview)
        assertFalse(Stream.contains(c, StreamFilter.Contains.location))

        val index = CardIndex(listOf(c))
        val search = CardSearch(index)
        assertTrue(search.search("Secret").isEmpty())
        assertTrue(search.search("Body").isEmpty())

        assertTrue(MapPoints.of(listOf(c)).isEmpty())

        val v = Vault(id = "v1", name = "Room", owner_id = "me", members = 2)
        assertFalse(EntryReminders.canScheduleExistingCard(c, v, emptySet(), canManage = true, viewOnly = false))
    }

    @Test
    fun `live location produces live map points while active and stops when ended`() {
        val now = 100_000L
        val loc = CardLocation(lat = 37.77, lng = -122.41, label = "Live location")
        val live = LiveLocation(expiresAt = 200_000L, active = true, updatedAt = 95_000L)
        val activeCard = entry("live1", extra = mapOf("location" to loc.json, "liveLocation" to live.json))
        assertTrue(activeCard.isActiveLiveLocation(now))
        val pts = MapPoints.of(listOf(activeCard), now = now)
        assertEquals(1, pts.size)
        assertTrue(pts[0].isLive)

        val stoppedCard = entry("live2", extra = mapOf("location" to loc.json, "liveLocation" to live.copy(active = false).json))
        assertFalse(stoppedCard.isActiveLiveLocation(now))
        val ptsStopped = MapPoints.of(listOf(stoppedCard), now = now)
        assertEquals(1, ptsStopped.size)
        assertFalse(ptsStopped[0].isLive)
    }

    @Test
    fun `VaultOps applies and clears archived_at and VaultSeen keeps archived spaces quiet`() {
        val v0 = VaultOps.newLocalVault("v1", "me", VaultChanges(name = "Room"), now = 1_000L)
        assertFalse(v0.isArchived)
        val v1 = VaultOps.apply(VaultChanges(archived_at = 5_000L), v0)
        assertTrue(v1.isArchived)
        assertEquals(5_000L, v1.archived_at)
        val v2 = VaultOps.apply(VaultChanges(clearArchivedAt = true), v1)
        assertFalse(v2.isArchived)
        assertNull(v2.archived_at)

        val archivedShared = v1.copy(members = 2)
        val msg = entry("m1", vaultId = "v1", createdAt = 2_000L, extra = mapOf("author" to CardAuthor("other", "Bob").json))
        val idx = CardIndex(listOf(msg))
        val unread = VaultSeen.unreadBySpace(idx, emptyMap(), listOf(archivedShared), emptySet(), "me", emptyMap())
        assertTrue(unread.isEmpty())
    }

    @Test
    fun `cardToScheduledPayload strips ephemeral fields`() {
        val loc = CardLocation(lat = 1.0, lng = 2.0)
        val live = LiveLocation(expiresAt = 200L, active = true, updatedAt = 150L)
        val c = entry(
            "c1",
            extra = mapOf(
                "expiresAt" to j(999L),
                "viewOnce" to j(true),
                "liveLocation" to live.json,
                "location" to loc.json,
            ),
        )
        val payload = EntryReminders.cardToScheduledPayload(c, sendAt = 5000L)
        assertNull(payload["expiresAt"])
        assertNull(payload["viewOnce"])
        assertNull(payload["liveLocation"])
        assertNotNull(payload["location"])
    }

    @Test
    fun aFolderLinkSaysWhatItAllowsAndWhatIsLeft() {
        assertEquals("Can view and comment", FolderInviteWords.role("viewer"))
        assertEquals("Can edit", FolderInviteWords.role("editor"))
        assertEquals("Used 1/5 time", FolderInviteWords.used(FolderInviteLink(token = "t", name = "n", maxUses = 5, uses = 1)))
        assertEquals("Used 0 times", FolderInviteWords.used(FolderInviteLink(token = "t", name = "n")))
        val zone = java.time.ZoneId.of("UTC")
        val limited = FolderInvitePreview(name = "n", expiresAt = 1_799_064_000_000, remainingUses = 1)
        assertEquals("Expires Jan 4, 2027 · 1 use left", FolderInviteWords.limits(limited, java.util.Locale.US, zone))
        assertEquals(null, FolderInviteWords.limits(FolderInvitePreview(name = "n"), java.util.Locale.US, zone))
    }
}
