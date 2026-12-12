package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import java.time.ZoneOffset

class SpacePresenceTest {
    @Test
    fun `isImageAvatar distinguishes URLs and data images from emoji`() {
        assertTrue(SpacePresence.isImageAvatar("https://example.com/a.jpg"))
        assertTrue(SpacePresence.isImageAvatar("data:image/webp;base64,AAAA"))
        assertFalse(SpacePresence.isImageAvatar("🦊"))
        assertFalse(SpacePresence.isImageAvatar(null))
        assertFalse(SpacePresence.isImageAvatar(""))
    }

    @Test
    fun `formatLastSeen formats relative times cleanly`() {
        val now = 1_700_000_000_000L
        assertEquals("", SpacePresence.formatLastSeen(null, now))
        assertEquals("Last seen just now", SpacePresence.formatLastSeen(now - 30_000L, now))
        assertEquals("Last seen 5m ago", SpacePresence.formatLastSeen(now - 5 * 60_000L, now))
        assertEquals("Last seen 3h ago", SpacePresence.formatLastSeen(now - 3 * 3_600_000L, now))
        assertEquals("Last seen yesterday", SpacePresence.formatLastSeen(now - 26 * 3_600_000L, now, ZoneOffset.UTC))
    }

    @Test
    fun `seenByForEntry and formatSeenBy respect isYou and reader counts`() {
        val members = listOf(
            SpaceMemberPresence("me", "Me", isYou = true, readAt = 999L),
            SpaceMemberPresence("a", "Alice", readAt = 500L),
            SpaceMemberPresence("b", "Bob", readAt = 600L),
            SpaceMemberPresence("c", "Cara", readAt = 700L),
            SpaceMemberPresence("d", "Dan", readAt = 100L),
        )
        val readers = SpacePresence.seenByForEntry(500L, members)
        assertEquals(listOf("Alice", "Bob", "Cara"), readers.map { it.name })
        assertEquals("Seen by Alice, Bob and 1 other", SpacePresence.formatSeenBy(readers))
        assertEquals("Seen by Alice", SpacePresence.formatSeenBy(readers.take(1)))
        assertEquals("Seen by Alice and Bob", SpacePresence.formatSeenBy(readers.take(2)))
    }

    @Test
    fun `formatTyping handles 1, 2, and 3+ typers`() {
        assertEquals("", SpacePresence.formatTyping(emptyList()))
        assertEquals("Sam is typing…", SpacePresence.formatTyping(listOf(TypingMember("1", "Sam"))))
        assertEquals(
            "Sam and Alex are typing…",
            SpacePresence.formatTyping(listOf(TypingMember("1", "Sam"), TypingMember("2", "Alex"))),
        )
        assertEquals(
            "Sam, Alex and 2 others are typing…",
            SpacePresence.formatTyping(listOf(TypingMember("1", "Sam"), TypingMember("2", "Alex"), TypingMember("3", "Jo"), TypingMember("4", "Pat"))),
        )
    }

    @Test
    fun `headerPresence shows Online, Last seen, N online, or member count`() {
        val dm = Vault("v1", "DM", "me", members = 2)
        val onlineResp = SpacePresenceResponse(
            members = listOf(
                SpaceMemberPresence("me", "Me", isYou = true, online = true),
                SpaceMemberPresence("sam", "Sam", online = true),
            ),
        )
        assertEquals("Online" to true, SpacePresence.headerPresence(dm, onlineResp))

        val now = 1_700_000_000_000L
        val offlineResp = SpacePresenceResponse(
            members = listOf(
                SpaceMemberPresence("me", "Me", isYou = true, online = true),
                SpaceMemberPresence("sam", "Sam", online = false, lastSeenAt = now - 120_000L),
            ),
        )
        assertEquals("Last seen 2m ago" to false, SpacePresence.headerPresence(dm, offlineResp, now))

        val group = Vault("v2", "Team", "me", members = 4)
        val groupResp = SpacePresenceResponse(
            members = listOf(
                SpaceMemberPresence("me", "Me", isYou = true, online = true),
                SpaceMemberPresence("a", "A", online = true),
                SpaceMemberPresence("b", "B", online = true),
            ),
        )
        assertEquals("2 online · 4 members" to true, SpacePresence.headerPresence(group, groupResp))
    }

    @Test
    fun `telegram presence and typing labels format cleanly`() {
        val now = 1_700_000_000_000L
        val p = TelegramChatPresence(peerId = 42L, readOutboxMaxId = 10, status = TelegramOnlineStatus.online, nextOfflineAt = now + 60_000L)
        assertEquals("Online" to true, SpacePresence.telegramPresenceLabel(p, now))
        val rec = listOf(TelegramTypingEntry("42", "Sam", TelegramTypingAction.recording, now + 5000L))
        assertEquals("Sam is recording…", SpacePresence.formatTelegramTyping(rec, now))
    }
}
