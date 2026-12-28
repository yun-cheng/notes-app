package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** What the open space marks as seen (`SpaceVisit`). */
class SpaceVisitTest {
    private val opened = 1_000_000L
    private var visit = SpaceVisit()

    private fun step(
        vaultId: String = "feed", at: Long = 400L, feedAt: Long = 0L, writtenAt: Long = 0L,
        counts: Boolean = true, unread: Boolean = false, refreshes: Int = 0, revisitedAt: Long = 0L, now: Long,
    ): Newest? {
        val (next, seen) = visit.update(vaultId, Newest(at, feedAt, writtenAt), counts, unread, refreshes, revisitedAt, now)
        visit = next
        return seen
    }

    /** A feed opened with a post that came at 500. */
    private fun openFeed() = assertEquals(Newest(400L, 500L), step(feedAt = 500L, now = opened))

    @Test
    fun whatTheOpeningSyncBringsBelongsToTheVisit() {
        openFeed()
        assertEquals(Newest(400L, 900L), step(feedAt = 900L, now = opened + 14_999L))
    }

    @Test
    fun aFeedLeftOpenDoesNotKeepMarkingPostsSeen() {
        openFeed()
        assertNull(step(at = 800L, feedAt = 900L, now = opened + 15_000L))
    }

    @Test
    fun refreshingOrClickingAgainIsAVisit() {
        openFeed()
        assertEquals(Newest(400L, 900L), step(feedAt = 900L, refreshes = 1, now = opened + 60_000L))
        assertNull(step(feedAt = 950L, refreshes = 1, now = opened + 120_000L))
        assertEquals(Newest(400L, 960L), step(feedAt = 960L, refreshes = 1, revisitedAt = opened + 120_000L, now = opened + 121_000L))
    }

    @Test
    fun messagesAreSeenAsTheyComeInWithoutTheFeedsPosts() {
        openFeed()
        assertEquals(Newest(700L), step(at = 990L, feedAt = 900L, writtenAt = 700L, now = opened + 60_000L))
        assertNull(step(at = 990L, feedAt = 900L, writtenAt = 700L, now = opened + 61_000L))
    }

    @Test
    fun markedUnreadWhileOpenItStaysSoUntilOpenedAgain() {
        openFeed()
        assertNull(step(writtenAt = 700L, unread = true, now = opened + 1_000L))
        assertNull(step(vaultId = "other", counts = false, now = opened + 2_000L))
        assertEquals(Newest(400L), step(unread = true, now = opened + 3_000L))
    }

    @Test
    fun anEmptySpaceMarkedUnreadIsSeenNow() {
        assertEquals(Newest(opened), step(at = 0L, counts = false, unread = true, now = opened))
    }
}
