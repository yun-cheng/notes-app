package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.FeedReadFilter
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Coming back to a feed: its filters and sort are kept while the app is open, but not Sensitive, a topic or the search. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h900dp")
class KeptFeedFiltersTest {
    @get:Rule
    val composeRule = createComposeRule()

    private val server = FakeNotesHttpServer()
    private var model: AppModel? = null

    @After
    fun tearDown() {
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
    }

    @Test
    fun aTopicIsNotKeptAndLockingForgetsAll() {
        val kept = KeptFeedFilters()
        val filters = FeedFilters(read = FeedReadFilter.ALL, quick = FeedQuickFilter("v", FeedQuickFilter.Kind.TOPIC, "AI", "#AI"))
        kept.keep("v", filters)
        assertEquals(FeedFilters(read = FeedReadFilter.ALL), kept.of("v"))
        assertEquals(FeedFilters(), kept.of("other"))
        kept.clear()
        assertEquals(FeedFilters(), kept.of("v"))
    }

    @Test
    fun backFromAPostFindsTheFiltersAsTheyWere() {
        val space = Vault(
            id = "v-feed", name = "Boards", owner_id = server.account.id, created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, defaultMode = "latest")),
        )
        server.vaults.add(space)
        for (n in 1..12) {
            server.putRecord(
                "c-$n", space.id,
                jobj(
                    "type" to j("note"), "title" to j("Post $n"), "createdAt" to j(System.currentTimeMillis() - n * 60_000L),
                    "tags" to jarr(emptyList()), "content" to jobj("type" to j("doc")),
                    "feed" to CardFeedSource(platform = "ptt", pttBoard = "Soft_Job", author = "dev$n", externalId = "p$n").json,
                ).toString(),
            )
        }
        val model = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext<Context>(), server).also { model = it }
        NotesUiTestEnv.waitUntil { model.card("c-12") != null }
        model.markFeedCardRead("c-1")
        model.page = Page.forSpace(space, locked = false)
        composeRule.setContent { NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } } }
        fun shows(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        NotesUiTestEnv.waitUntilUi(composeRule) { shows("Post 2") }
        assertEquals(false, shows("Post 1"))

        composeRule.onNodeWithContentDescription("Filter by read status: Unread").performClick()
        composeRule.onNodeWithText("All posts").performClick()
        // The post it let in is at the top, in view.
        NotesUiTestEnv.waitUntilUi(composeRule) { shows("Post 1") }
        composeRule.onNodeWithText("Post 1").assertIsDisplayed()

        val feed = model.page
        model.page = Page.FeedPost("c-3", space.id)
        composeRule.waitForIdle()
        model.page = feed
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Filter by read status: All posts").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Post 1").assertExists()
    }
}
