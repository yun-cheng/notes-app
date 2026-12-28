package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedBoardDiscovery
import dev.notesapp.core.FeedBriefing
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The morning briefing, taste check-in and suggested board above For You. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FeedTopCardsUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
        server = FakeNotesHttpServer()
        server.feedAiAvailable = true
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
    }

    /** Opens the feed "PTT boards" with one post of [author], or all feeds. [lock] has a second, private feed locked. */
    private fun open(allFeeds: Boolean = false, author: String = "alice", lock: Boolean = false) {
        val settings = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, defaultMode = "for-you"))
        val space = Vault(id = "v-ptt", name = "PTT boards", owner_id = "u-demo", created_at = 2_000L, chat = settings)
        server.vaults.add(space)
        if (lock) server.vaults.add(Vault(id = "v-private", name = "Private feed", owner_id = "u-demo", created_at = 1_000L, lock = "pin", chat = settings))
        server.putRecord(
            "a", space.id,
            jobj(
                "type" to j("note"), "title" to j("Alpha"), "createdAt" to j(System.currentTimeMillis() - 60_000L), "tags" to jarr(emptyList()),
                "content" to Doc.fromText("Body"),
                "feed" to CardFeedSource(platform = "ptt", source = "Stock", author = author, url = "https://www.ptt.cc/bbs/Stock/M.1.A.1.html").json,
            ).toString(),
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { model.card("a") != null }
        model.page = if (allFeeds) Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest, across = true)) else Page.forSpace(space, locked = false)
        composeRule.setContent {
            NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } }
        }
        waitFor("Alpha")
    }

    private fun shown(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
    private fun waitFor(text: String) = NotesUiTestEnv.waitUntilUi(composeRule) { shown(text) }
    private fun waitForToast(text: String) = NotesUiTestEnv.waitUntilUi(composeRule) { model.toast?.message == text }
    private fun press(text: String) = composeRule.onNodeWithText(text).performSemanticsAction(SemanticsActions.OnClick)

    private fun briefing() = FeedBriefing(headline = "Chips again", summary = "A quiet day.", lang = "en", generatedAt = System.currentTimeMillis())
    private val nba = FeedBoardDiscovery("NBA", "NBA", "Matches topics you read (nba)", listOf(FeedBoardDiscovery.Sample("Game thread", "https://www.ptt.cc/bbs/NBA/M.2.A.2.html", "爆")))

    @Test
    fun theMorningBriefingShowsOverAllFeedsOnlyAndCanBePutAway() {
        server.feedMorningBriefing = briefing()
        open(allFeeds = true)
        waitFor("Chips again")
        composeRule.onNodeWithContentDescription("Dismiss morning briefing banner").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Chips again") }
    }

    @Test
    fun readBriefingOpensIt() {
        server.feedMorningBriefing = briefing()
        open(allFeeds = true)
        waitFor("Read briefing →")
        press("Read briefing →")
        waitFor("A quiet day.")
        // It's the one written this morning, not a new one.
        assertTrue(server.briefingRequests.isEmpty())
    }

    @Test
    fun oneSpaceHasNoMorningBriefing() {
        server.feedMorningBriefing = briefing()
        server.feedDiscoveries = listOf(nba)
        open()
        waitFor("Discover a board you might like")
        assertFalse(shown("Chips again"))
    }

    @Test
    fun aCheckInSavesOneOrAllAndSaysSo() {
        server.feedTasteProfile = FeedTasteProfile(learnedLabels = mapOf("nba" to 1.2), learnedAuthors = mapOf("bob" to -0.9), labelWeights = mapOf("ai" to 1.0))
        open()
        waitFor("Boost #nba")
        press("Boost #nba")
        waitForToast("Locked in boost for #nba")
        assertEquals(mapOf("ai" to 1.0, "nba" to 2.0), server.feedTasteProfile.labelWeights)
        assertEquals("one is left to answer", 0L, server.feedTasteProfile.checkinDismissedAt)
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Boost #nba") }
        press("Apply all")
        waitForToast("Locked in less for @bob")
        assertEquals(mapOf("bob" to -2.0), server.feedTasteProfile.authorWeights)
        assertTrue(server.feedTasteProfile.checkinDismissedAt > 0)
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Taste check-in") }
    }

    @Test
    fun notNowPutsTheCheckInOff() {
        server.feedTasteProfile = FeedTasteProfile(learnedLabels = mapOf("nba" to 1.2))
        open()
        waitFor("Not now")
        press("Not now")
        waitForToast("Taste check-in snoozed for 7 days")
        assertTrue(server.feedTasteProfile.labelWeights.isEmpty())
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Taste check-in") }
    }

    @Test
    fun whileAPrivateFeedIsLockedNothingLearnedThereIsNamed() {
        server.feedTasteProfile = FeedTasteProfile(learnedLabels = mapOf("secret" to 1.2), learnedAuthors = mapOf("alice" to 1.0))
        server.feedDiscoveries = listOf(nba)
        open(lock = true)
        waitFor("Boost @alice")
        assertFalse(shown("Boost #secret"))
        assertTrue(shown("Posts similar to what you read"))
        assertFalse(shown("Matches topics you read (nba)"))
    }

    @Test
    fun followingASuggestedBoardAddsItToThisSpace() {
        server.feedDiscoveries = listOf(nba)
        open()
        waitFor("+ Follow NBA")
        assertTrue(shown("Game thread"))
        press("+ Follow NBA")
        NotesUiTestEnv.waitUntilUi(composeRule) { model.toast?.message?.startsWith("Following PTT NBA in “PTT boards”") == true }
        assertEquals("https://www.ptt.cc/bbs/NBA/index.html", server.feedsByVault["v-ptt"]?.single()?.url)
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Discover a board you might like") }
    }

    @Test
    fun dismissingABoardShowsTheNext() {
        server.feedDiscoveries = listOf(nba, nba.copy(board = "Stock", label = "Stock 股板", samplePosts = emptyList()))
        open()
        waitFor("+ Follow NBA")
        press("Dismiss")
        waitFor("+ Follow Stock 股板")
        press("Dismiss")
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Discover a board you might like") }
    }

    @Test
    fun feedsIsUnderMore() {
        open()
        Settings.sidebarTabAs("views")
        model.page = Page.Journal()
        waitFor("Feeds")
        press("Feeds")
        NotesUiTestEnv.waitUntilUi(composeRule) { (model.page as? Page.Journal)?.filter?.feeds == true }
        Settings.sidebarTabAs("vaults")
    }
}
