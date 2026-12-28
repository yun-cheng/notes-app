package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.DcardComment
import dev.notesapp.core.DcardSubComment
import dev.notesapp.core.PttComment
import dev.notesapp.core.PttCommentsResponse
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A post's comments, as `spec/ui/feed-post.md` has them. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h1600dp")
class FeedCommentsUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val space get() = Vault(
        id = "v-feed", name = "Boards", owner_id = server.account.id, created_at = 2_000L,
        chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, summaryLang = "en")),
    )

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    private fun open(feed: CardFeedSource) {
        server.vaults.add(space)
        server.putRecord(
            "c-post", space.id,
            jobj(
                "type" to j("note"), "title" to j("A post"), "createdAt" to j(System.currentTimeMillis() - 600_000L),
                "tags" to jarr(emptyList()), "content" to jobj("type" to j("doc")), "feed" to feed.json,
            ).toString(),
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { model.card("c-post") != null }
        model.page = Page.FeedPost("c-post", space.id)
        composeRule.setContent { NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } } }
    }

    private fun shows(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
    private fun waitFor(text: String) = NotesUiTestEnv.waitUntilUi(composeRule) { shows(text) }
    private fun press(text: String) = composeRule.onNodeWithText(text).performSemanticsAction(SemanticsActions.OnClick)

    private fun menuOf(person: String) = composeRule.onNodeWithContentDescription("Comment actions for $person").performScrollTo().performClick()

    private val ptt = CardFeedSource(
        platform = "ptt", pttBoard = "Soft_Job", author = "op_dev", url = "https://www.ptt.cc/bbs/Soft_Job/M.1700000000.A.001.html",
    )

    private fun pttAnswer(first: String = "Good read") = PttCommentsResponse(
        board = "Soft_Job", articleId = "M.1700000000.A.001", url = ptt.url!!, authorId = "op_dev",
        pushCount = 3, booCount = 2, arrowCount = 1, fetchedAt = System.currentTimeMillis(),
        comments = listOf(
            PttComment("推", "alice", first, "12/21 10:00"),
            PttComment("噓", "bob", "Not for me", "12/21 10:05"),
            PttComment("→", "op_dev", "Thanks all", "12/21 10:10"),
            PttComment("推", "carol", "Saved", "12/21 10:15"),
            PttComment("噓", "dave", "Too long", "12/21 10:20"),
            PttComment("推", "erin", "Nice", "12/21 10:25"),
        ),
    )

    @Test
    fun pttCommentsFilterSearchAndBlock() {
        server.pttCommentsByCard["c-post"] = pttAnswer()
        open(ptt)
        waitFor("Comments (6)")

        press("Filter")
        waitFor("Downvoted (↓)")
        press("Downvoted (↓)")
        waitFor("Downvoted")
        assertEquals(false, shows("Good read"))
        composeRule.onNodeWithText("Too long").assertExists()
        press("Downvoted")
        waitFor("All comments")
        press("All comments")
        waitFor("Good read")

        // Pressing a name picks out theirs, and hides nobody's.
        press("alice")
        composeRule.onNodeWithText("alice").assertIsSelected()
        composeRule.onNodeWithText("Not for me").assertExists()
        menuOf("alice")
        press("Only comments by alice")
        waitFor("Author: alice ×")
        assertEquals(false, shows("Not for me"))
        press("Author: alice ×")

        composeRule.onNodeWithContentDescription("Search comments").performClick()
        composeRule.onNodeWithText("Search comments or author…").performTextInput("#2")
        waitFor("Not for me")
        assertEquals(false, shows("Good read"))
        composeRule.onNodeWithContentDescription("Search comments").performClick()
        waitFor("Good read")

        // The post's author can be blocked on PTT too.
        menuOf("op_dev")
        press("Block op_dev")
        NotesUiTestEnv.waitUntilUi(composeRule) { model.vault(space.id)?.chat?.feed?.mutedAuthors == listOf("op_dev") }
        assertEquals("en", model.vault(space.id)?.chat?.feed?.summaryLang)
        waitFor("This comment is blocked")
        assertEquals(false, shows("Thanks all"))
        press("Show")
        waitFor("Thanks all")
        press("Hide")
        menuOf("op_dev")
        press("Unblock op_dev")
        NotesUiTestEnv.waitUntilUi(composeRule) { model.vault(space.id)?.chat?.feed?.mutedAuthors == null }
        waitFor("Thanks all")
    }

    @Test
    fun aRefreshThatFailsKeepsWhatWasThere() {
        server.pttCommentsByCard["c-post"] = pttAnswer()
        open(ptt)
        waitFor("Good read")
        val asked = server.requests.count { it.second.contains("/api/feeds/ptt/comments") }

        // Coming back within 3 minutes shows them without asking again.
        model.page = Page.forSpace(space, locked = false)
        composeRule.waitForIdle()
        model.page = Page.FeedPost("c-post", space.id)
        composeRule.waitForIdle()
        assertEquals(true, shows("Good read"))
        assertEquals(asked, server.requests.count { it.second.contains("/api/feeds/ptt/comments") })

        server.failPttComments = true
        press("Refresh")
        waitFor("Retry")
        composeRule.onNodeWithText("Good read").assertExists()

        server.failPttComments = false
        server.pttCommentsByCard["c-post"] = pttAnswer("Even better now")
        press("Retry")
        waitFor("Even better now")
        assertEquals(false, shows("Retry"))
    }

    @Test
    fun keptPttCommentsGoWithTheirSpaceAndTheOldestFirst() {
        server.pttCommentsByCard["c-post"] = pttAnswer()
        open(ptt)
        waitFor("Good read")
        val card = model.card("c-post")!!
        val kept = FeedPttComments()
        kept.put(card, pttAnswer(), now = 1_000)
        assertEquals(true, kept.of(card.id)!!.isFresh(1_000 + FeedPttComments.FRESH_MS - 1))
        assertEquals(false, kept.of(card.id)!!.isFresh(1_000 + FeedPttComments.FRESH_MS))
        for (i in 1..FeedPttComments.MAX_KEPT) kept.put(card.copy(id = "c-$i"), pttAnswer())
        assertNull(kept.of(card.id))
        kept.dropVaults(setOf(space.id))
        assertNull(kept.of("c-1"))
    }

    @Test
    fun dcardRepliesOpenAndSchoolNamesCannotBePicked() {
        val replies = (1..5).map { DcardSubComment(it, "@mei", "Reply $it", authorKey = "persona:mei") }
        open(
            CardFeedSource(
                platform = "dcard", source = "Dcard 科技業", author = "匿名", url = "https://www.dcard.tw/f/tech_job/p/255999001",
                externalId = "dcard:255999001", dcardForum = "tech_job", dcardCommentCount = 9,
                dcardComments = listOf(
                    DcardComment(floor = 1, author = "國立臺灣大學", content = "First", subCommentCount = 7, subComments = replies),
                    DcardComment(floor = 2, author = "原PO", content = "Second", isHost = true, likeCount = 3),
                ),
            ),
        )
        waitFor("Comments (9)")
        composeRule.onNodeWithContentDescription("Comment actions for 國立臺灣大學").assertDoesNotExist()
        composeRule.onNodeWithText("Reply 3").assertDoesNotExist()
        press("View 5 more replies")
        waitFor("Reply 5")
        composeRule.onNodeWithText("View all 7 replies on Dcard ↗").assertExists()
        press("Hide replies")
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Reply 3").assertDoesNotExist()

        // OP can be picked out, never blocked.
        menuOf("原PO")
        composeRule.onNodeWithText("Highlight comments by 原PO").assertIsDisplayed()
        composeRule.onNodeWithText("Block 原PO").assertDoesNotExist()
        press("Highlight comments by 原PO")

        press("Sort")
        waitFor("Oldest (B1…)")
        press("Newest")
        NotesUiTestEnv.waitUntilUi(composeRule) { shows("Newest") && !shows("Sort") }
    }
}
