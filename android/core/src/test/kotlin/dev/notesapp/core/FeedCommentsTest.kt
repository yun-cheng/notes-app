package dev.notesapp.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FeedCommentsTest {
    private fun line(floor: Int, tag: String, user: String, content: String, endFloor: Int = floor) =
        MergedPttComment(floor, endFloor, tag, user, content, "", endFloor - floor + 1)

    private val ptt = listOf(
        line(1, "推", "alice", "Good read"),
        line(2, "→", "op_dev", "Thanks, 12 more to come", endFloor = 4),
        line(5, "噓", "Bob", "No"),
        line(12, "推", "noisy", "good good"),
    )

    @Test
    fun blockedNamesMatchWithoutTheAtSignOrNickname() {
        assertEquals("alice", FeedComments.authorMatchKey(" @Alice (小愛) "))
        assertEquals("(only)", FeedComments.authorMatchKey("(only)"))
        assertEquals(setOf("alice"), FeedComments.blockedKeys(listOf("@ALICE", "alice (x)", " ")))
        assertEquals(listOf("bob"), FeedComments.withBlocked(listOf("bob", "Alice (x)"), "alice", block = false))
        assertEquals(listOf("bob", "Alice"), FeedComments.withBlocked(listOf("bob"), "@Alice", block = true))
        assertEquals(emptyList(), FeedComments.withBlocked(listOf("ming"), "大明", "persona:ming", block = false))
    }

    @Test
    fun onDcardOnlyOnePersonsNameCanBeBlocked() {
        val blocked = setOf("ming", "國立臺灣大學")
        assertTrue(FeedComments.isDcardBlocked("大明", "persona:ming", blocked))
        assertTrue(FeedComments.isDcardBlocked("@ming", "persona:other", blocked))
        assertFalse(FeedComments.isDcardBlocked("國立臺灣大學", null, blocked))
        assertFalse(FeedComments.isDcardBlocked("@ming", "op", blocked))
        assertFalse(FeedComments.canBlockDcard("匿名", "persona:x"))
    }

    @Test
    fun pttCommentsFilterAndSearch() {
        fun floors(filter: PttCommentFilter = PttCommentFilter.ALL, onlyBy: String? = null, query: String = "", blocked: Set<String> = emptySet()) =
            FeedComments.filterPtt(ptt, filter, "OP_dev", onlyBy, query, blocked).map { it.floor }
        assertEquals(listOf(1, 12), floors(PttCommentFilter.UP))
        assertEquals(listOf(5), floors(PttCommentFilter.DOWN))
        assertEquals(listOf(2), floors(PttCommentFilter.OP))
        assertEquals(emptyList(), FeedComments.filterPtt(ptt, PttCommentFilter.OP, "").map { it.floor })
        assertEquals(listOf(5), floors(onlyBy = "bob"))
        assertEquals(listOf(1, 12), floors(query = "GOOD"))
        assertEquals(listOf(1), floors(query = "good", blocked = setOf("noisy")))
        // A number said as a floor finds only that floor; a bare one, words with it too.
        assertEquals(listOf(12), floors(query = "#12"))
        assertEquals(listOf(12), floors(query = "12樓"))
        assertEquals(listOf(2, 12), floors(query = "12", blocked = setOf("noisy")))
        assertEquals(listOf(2), floors(query = "3F"))
    }

    @Test
    fun dcardCommentsFilterAndSearch() {
        val comments = listOf(
            DcardComment(floor = 1, author = "國立臺灣大學", content = "B2 is right", likeCount = 5),
            DcardComment(
                floor = 2, author = "@ming", content = "hello",
                subComments = listOf(DcardSubComment(1, "原PO", "yes", isHost = true), DcardSubComment(2, "@mei", "Why?")),
            ),
        )
        fun floors(filter: DcardCommentFilter = DcardCommentFilter.ALL, onlyBy: String? = null, query: String = "", blocked: Set<String> = emptySet()) =
            FeedComments.filterDcard(comments, filter, onlyBy, query, blocked).map { it.floor }
        assertEquals(listOf(1), floors(DcardCommentFilter.POPULAR))
        assertEquals(listOf(2), floors(DcardCommentFilter.HOST))
        assertEquals(listOf(2), floors(onlyBy = "persona:mei"))
        assertEquals(listOf(1, 2), floors(query = "b2"))
        assertEquals(listOf(2), floors(query = "B2-2"))
        assertEquals(emptyList(), floors(query = "B2-9"))
        assertEquals(listOf(2), floors(query = "why"))
        assertEquals(emptyList(), floors(query = "why", blocked = setOf("mei")))
    }

    @Test
    fun thePostSaysHowManyCommentsAsItsVotesDo() {
        val res = PttCommentsResponse("b", "a", "u", pushCount = 3, booCount = 1, arrowCount = 2, comments = listOf(PttComment("推", "a", "x", "")))
        assertEquals(6, FeedComments.pttTotal(res))
        assertEquals(1, FeedComments.pttTotal(res.copy(pushCount = 0, booCount = 0, arrowCount = 0)))
    }

    @Test
    fun theLikelyPasswordForALinkOpenedOutside() {
        val posted = 1_797_847_800_000L // 2026-12-21 in Taipei
        fun likely(unlocked: String? = null, typed: String = "", uploaded: String? = null) =
            ShortMediaLink.likelyPassword(unlocked, typed, uploaded, posted, posted + 86_400_000L)
        assertEquals("77", likely("77", typed = "88"))
        assertEquals("88", likely(typed = " 88 ", uploaded = "2026/1/4"))
        assertEquals("0104", likely(uploaded = "2026/1/4"))
        assertEquals("1221", likely(uploaded = "2026/13/40"))
        assertEquals("1221", likely())
    }
}
