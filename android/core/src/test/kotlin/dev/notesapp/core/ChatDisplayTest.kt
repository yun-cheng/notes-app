package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ChatDisplayTest {
    @Test fun senderColorMatchesTelegramAndGeneralHash() {
        assertEquals(0, SenderColors.index("telegram:user7"))
        assertEquals(3, SenderColors.index("telegram:user10"))
        assertEquals(2, SenderColors.index("telegram:channel9"))
        // Large Telegram IDs don't overflow 32-bit/64-bit signed ints.
        val big = SenderColors.index("telegram:user12345678901234567890")
        assertTrue(big in 0 until SenderColors.COUNT)
        val regular = SenderColors.index("user-abc")
        assertTrue(regular in 0 until SenderColors.COUNT)
        assertEquals(regular, SenderColors.index("user-abc"))
    }

    @Test fun reactionAttributionFormatsPeople() {
        val names = mapOf("u2" to "Sam", "u3" to "Leo", "u4" to "Maya", "u5" to "Zoe")
        assertEquals("You", ReactionAttribution.reactedBy(listOf("u1"), "u1") { names[it] })
        assertEquals("You and Sam", ReactionAttribution.reactedBy(listOf("u1", "u2"), "u1") { names[it] })
        assertEquals("You, Sam, Leo and 2 others", ReactionAttribution.reactedBy(listOf("u1", "u2", "u3", "u4", "u5"), "u1") { names[it] })
        assertEquals("Sam, Leo and 1 other", ReactionAttribution.reactedBy(listOf("u2", "u3", "unknown"), "u1") { names[it] })
        assertEquals("2 people", ReactionAttribution.reactedBy(listOf("x1", "x2"), "u1") { names[it] })
    }

    @Test fun oneOnOneDetectionMatchesWeb() {
        val twoPeople = Vault("v1", "DM", "u1", members = 2)
        assertTrue(twoPeople.isOneOnOne(1))
        val group = Vault("v2", "Crew", "u1", members = 3)
        assertFalse(group.isOneOnOne(2))
        val tgDm = Vault("v3", "Sam", "u1", members = 1, chat = VaultChatSettings(telegram = TelegramSpaceLink("42", personal = true)))
        assertTrue(tgDm.isOneOnOne(0))
        val tgGroup = Vault("v4", "Group", "u1", members = 1, chat = VaultChatSettings(telegram = TelegramSpaceLink("43", personal = false)))
        assertFalse(tgGroup.isOneOnOne(1))
        val tgSaved = Vault("v5", "Saved Messages", "u1", members = 1, chat = VaultChatSettings(telegram = TelegramSpaceLink("99", saved = true)))
        assertFalse(tgSaved.isOneOnOne(0))
        assertTrue(tgSaved.isSavedMessages)
    }

    @Test fun spaceEventsMergeAndFormatLines() {
        val me = "u1"
        val created = SpaceEvent("e1", 100L, EventPerson("u1", "Me"), "created")
        val added = SpaceEvent("e2", 200L, EventPerson("u2", "Ann"), "added", who = EventPerson("u1", "Me"))
        val renamed = SpaceEvent("e3", 300L, EventPerson("u2", "Ann"), "renamed", name = "Home")
        assertEquals("You created the space", SpaceEvents.eventLine(created, me))
        assertEquals("Ann added you", SpaceEvents.eventLine(added, me))
        assertEquals("Ann renamed the space to “Home”", SpaceEvents.eventLine(renamed, me))
        assertEquals("You pinned “Hello world”", SpaceEvents.pinLine("You", "Hello   world"))

        val entry = Card("c1", "v1", 250L, false, 1, jobj("type" to j("note"), "title" to j("Hi"), "content" to Doc.empty, "createdAt" to j(250L)))
        val merged = SpaceEvents.withEvents(listOf(StreamItem(entry, "2026-12-10", 250L)), listOf(created, added, renamed), me)
        assertEquals(listOf("space-event:e1", "space-event:e2", "c1", "space-event:e3"), merged.map { it.card.id })

        // Created event is omitted if the first entry is older than the space creation.
        val olderEntry = Card("c0", "v1", 50L, false, 1, jobj("type" to j("note"), "title" to j("Old"), "content" to Doc.empty, "createdAt" to j(50L)))
        val mergedOlder = SpaceEvents.withEvents(listOf(StreamItem(olderEntry, "2026-12-10", 50L)), listOf(created, added), me)
        assertEquals(listOf("c0", "space-event:e2"), mergedOlder.map { it.card.id })
    }
}
