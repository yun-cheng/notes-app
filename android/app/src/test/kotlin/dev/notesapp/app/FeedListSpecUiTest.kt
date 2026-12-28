package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.DcardComment
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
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

/** The feed's list as spec/ui/feed-list.md has it: a post's menu, what it says, its sorts and its empty states. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FeedListSpecUiTest {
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
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
    }

    private fun post(title: String, minutesAgo: Int, forum: String = "tech_job", comments: Int? = null, synced: Boolean = false) = jobj(
        "type" to j("note"), "title" to j(title), "createdAt" to j(System.currentTimeMillis() - minutesAgo * 60_000L),
        "tags" to jarr(emptyList()), "content" to Doc.fromText("Body of $title"),
        "feed" to CardFeedSource(
            platform = "dcard", dcardForum = forum, dcardAuthorGender = "M", author = "Someone",
            dcardCommentCount = comments,
            dcardComments = if (synced) listOf(DcardComment(floor = 1, author = "B1", content = "First comment")) else emptyList(),
            url = "https://www.dcard.tw/f/$forum/p/${title.hashCode().toUInt()}",
        ).json,
    ).toString()

    /** Opens a feed space holding [posts] (id to payload), after [before] has run. */
    private fun open(
        posts: Map<String, String>,
        settings: SpaceFeedSettings = SpaceFeedSettings(enabled = true, defaultMode = "latest"),
        spaceId: String = "v-list",
        before: (AppModel) -> Unit = {},
    ) {
        val space = Vault(id = spaceId, name = "Feeds", owner_id = "u-demo", created_at = 2_000L, chat = VaultChatSettings(feed = settings))
        server.vaults.add(space)
        for ((id, payload) in posts) server.putRecord(id, space.id, payload)
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { posts.keys.all { model.card(it) != null } }
        before(model)
        model.page = Page.forSpace(space, locked = false)
        composeRule.setContent {
            NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } }
        }
    }

    private fun shown(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
    private fun waitFor(text: String) = NotesUiTestEnv.waitUntilUi(composeRule) { shown(text) }
    private fun waitForToast(text: String) = NotesUiTestEnv.waitUntilUi(composeRule) { model.toast?.message == text }
    private fun top(text: String) = composeRule.onNodeWithText(text).fetchSemanticsNode().positionInRoot.y

    private val forYou = SpaceFeedSettings(enabled = true, defaultMode = "for-you")

    /** From ⋯, or in Latest, which has none, from a long press on [longPressed]. */
    private fun pickFromMenu(item: String, longPressed: String? = null) {
        if (longPressed == null) composeRule.onNodeWithContentDescription("Post actions").performClick()
        else composeRule.onNodeWithText(longPressed).performTouchInput { longClick() }
        waitFor(item)
        composeRule.onNodeWithText(item).performClick()
        composeRule.waitForIdle()
    }

    /** Under More, as the Feeds pill above the spaces only filters those. */
    @Test
    fun feedsHasEveryFeedSpaceWhateverFolderIsPicked() {
        server.vaults.add(Vault(id = "v-shared", name = "Family", owner_id = "u-demo", created_at = 3_000L, members = 2))
        open(mapOf("p-1" to post("One", 5))) { Settings.chatFolderAs(dev.notesapp.core.FolderTab.PERSONAL) }
        composeRule.runOnIdle {
            assertEquals("Personal is picked", dev.notesapp.core.FolderTab.PERSONAL, model.pickedFolder.id)
            model.page = Page.Journal(dev.notesapp.core.StreamFilter(feeds = true))
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { shown("One") && (model.page as? Page.Journal)?.filter?.feeds == true }
        composeRule.runOnIdle { Settings.chatFolderAs(dev.notesapp.core.FolderTab.ALL) }
    }

    @Test
    fun aSaveDoesNotWaitForALikeStillBeingSent() {
        open(mapOf("p-1" to post("One", 5)))
        waitFor("One")
        val gate = java.util.concurrent.CountDownLatch(1).also { server.voteGate = it }
        try {
            val card = model.card("p-1")!!
            composeRule.runOnUiThread {
                model.scope.launch { FeedInteractionsStore.setVote(model.accountId, card, model.vault(card.vaultId), false, 1, model.api) }
                model.scope.launch { FeedInteractionsStore.setSaved(model.accountId, card, model.vault(card.vaultId), false, true, model.api) }
            }
            NotesUiTestEnv.waitUntil { server.feedbackRequests.any { (it["signal"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "save" } }
        } finally {
            gate.countDown()
        }
        NotesUiTestEnv.waitUntil { server.feedVotesByCard["p-1"] == 1 && server.feedSavedByCard.containsKey("p-1") }
    }

    @Test
    fun refreshIsAtHandWhileReadPostsWaitToGo() {
        open(mapOf("p-1" to post("One", 5), "p-2" to post("Two", 10)))
        waitFor("One")
        assertFalse(says("Refresh feed & scroll to top"))
        composeRule.runOnUiThread { model.markFeedCardRead("p-1") }
        waitToSay("Refresh feed & hide 1 read post")
        assertTrue(shown("One"))
        press("Refresh feed & hide 1 read post")
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("One") && !says("Refresh feed & hide 1 read post") }
        assertTrue(shown("Two"))
    }

    @Test
    fun aPostsMenuMarksItReadAndUnreadAndTheReadPostStaysInPlace() {
        open(mapOf("a" to post("Alpha", 5)))
        waitFor("Alpha")
        pickFromMenu("Mark as read", longPressed = "Alpha")
        assertTrue("a" in model.readFeedIds)
        assertTrue(shown("Alpha"))
        pickFromMenu("Mark as unread", longPressed = "Alpha")
        assertFalse("a" in model.readFeedIds)
    }

    @Test
    fun moreAndLessLikeThisSayWhatTheyDidInLatest() {
        open(mapOf("a" to post("Alpha", 5)))
        waitFor("Alpha")
        fun vote() = FeedInteractionsStore.voteOf(model.accountId, "a")
        pickFromMenu("More like this", longPressed = "Alpha")
        waitForToast("Liked · boosts similar topics & author")
        assertEquals(1, vote())
        pickFromMenu("More like this", longPressed = "Alpha")
        waitForToast("Removed like")
        assertEquals(0, vote())
        pickFromMenu("Less like this", longPressed = "Alpha")
        waitForToast("Dialed down similar topics & author")
        assertEquals(-1, vote())
        pickFromMenu("Less like this", longPressed = "Alpha")
        waitForToast("No longer shown less")
        assertEquals(0, vote())
    }

    @Test
    fun aCardInLatestHasItsLinksAndNoSummary() {
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-list", summary = "Short of it")
        val links = (1..4).map { "https://example.com/page-$it" }
        val linked = Json.parseToJsonElement(post("Alpha", 5)).jsonObject + ("content" to Doc.fromText("Worth reading\n" + links.joinToString("\n")))
        open(mapOf("a" to JsonObject(linked).toString()))
        waitFor("and 1 more link")
        // An address with a card isn't in the text as well.
        assertTrue(shown("Worth reading\n${links.last()}"))
        assertFalse(shown("Short of it"))
        composeRule.onNodeWithContentDescription("Open original post").assertExists()
        composeRule.onNodeWithContentDescription("Post actions").assertDoesNotExist()
    }

    @Test
    fun latestOfOneSpaceGoesByNewestHotOrOldest() {
        val hot = post("Hot post", 60).replace("\"platform\":", "\"dcardLikeCount\":900,\"platform\":")
        open(mapOf("old" to post("Older post", 90), "hot" to hot, "new" to post("Newer post", 5)))
        waitFor("Older post")
        assertTrue(top("Newer post") < top("Hot post") && top("Hot post") < top("Older post"))
        fun sort(from: String, to: String) {
            composeRule.onNodeWithContentDescription("Sort posts: $from").performClick()
            waitFor(to)
            composeRule.onNodeWithText(to).performClick()
            NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithContentDescription("Sort posts: $to").fetchSemanticsNodes().isNotEmpty() }
        }
        sort("Newest", "Oldest")
        assertTrue(top("Older post") < top("Hot post") && top("Hot post") < top("Newer post"))
        sort("Oldest", "Hot")
        assertTrue(top("Hot post") < top("Newer post"))
    }

    @Test
    fun selectingKeepsThePostsAsTheyLook() {
        open(mapOf("a" to post("Alpha", 5), "b" to post("Beta", 9)))
        waitFor("Beta")
        pickFromMenu("Select", longPressed = "Alpha")
        waitFor("1 selected")
        assertEquals(2, composeRule.onAllNodesWithContentDescription("Open original post").fetchSemanticsNodes().size)
        composeRule.onAllNodesWithContentDescription("Select post")[1].performClick()
        waitFor("2 selected")
        assertTrue(model.page !is Page.FeedPost)
    }

    @Test
    fun forYouSaysNothingWhenALikeIsTakenBack() {
        open(mapOf("a" to post("Alpha", 5)), forYou)
        waitFor("Alpha")
        pickFromMenu("More like this")
        waitForToast("Liked · boosts similar topics & author")
        composeRule.runOnIdle { model.say("Something else") }
        pickFromMenu("More like this")
        NotesUiTestEnv.waitUntilUi(composeRule) { server.feedVotesByCard["a"] == null }
        composeRule.waitForIdle()
        assertEquals("Something else", model.toast?.message)
    }

    @Test
    fun readPostsGoByWhenTheyWereReadOrByRank() {
        open(mapOf("old" to post("Older post", 90), "new" to post("Newer post", 5))) {
            it.markFeedCardRead("new")
            Thread.sleep(5)
            it.markFeedCardRead("old")
        }
        waitFor("You’re all caught up (2 read posts).")
        assertTrue(composeRule.onAllNodesWithContentDescription("Sort read posts: Read time").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithText("Show read posts").performClick()
        waitFor("Older post")
        // Read last, so it's first, though it's the older post.
        assertTrue(top("Older post") < top("Newer post"))
        composeRule.onNodeWithContentDescription("Sort read posts: Read time").performClick()
        waitFor("Rank")
        composeRule.onNodeWithText("Rank").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Sort read posts: Rank").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(top("Newer post") < top("Older post"))
    }

    @Test
    fun savedPostsGoByWhenTheyWereSaved() {
        open(mapOf("old" to post("Older post", 90), "new" to post("Newer post", 5)))
        waitFor("Older post")
        val saves = composeRule.onAllNodes(hasContentDescription("Bookmark post"))
        saves[0].performScrollTo().performClick()
        waitForToast("Saved post")
        Thread.sleep(5)
        composeRule.onAllNodes(hasContentDescription("Bookmark post"))[0].performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { FeedInteractionsStore.savedIds(model.accountId).size == 2 }
        composeRule.onNodeWithContentDescription("Filter saved posts").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Sort saved posts: Saved time").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(top("Older post") < top("Newer post"))
    }

    @Test
    fun refreshingOfflineSaysWhatsShownIsFromThisDevice() {
        open(mapOf("a" to post("Alpha", 5)))
        waitFor("Alpha")
        server.close()
        composeRule.onNodeWithContentDescription("Refresh feed").performClick()
        waitForToast("Couldn't check for new posts. Showing what's on this device.")
        assertTrue(shown("Alpha"))
    }

    @Test
    fun onlySensitivePostsLeftSaysHowMany() {
        open(
            mapOf("a" to post("Alpha", 5, forum = "sex")),
            SpaceFeedSettings(enabled = true, defaultMode = "latest", sensitiveSources = listOf("dcard:sex")),
        )
        waitFor("1 post from sensitive boards is hidden.")
        composeRule.onNodeWithText("Show sensitive").performClick()
        waitFor("Alpha")
    }

    private fun openSummary(payload: String) {
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-list", summary = "Short of it", detailSummary = "Long of it")
        open(mapOf("a" to payload), forYou)
        waitFor("Short of it")
        assertFalse("a" in model.readFeedIds)
        composeRule.onNodeWithContentDescription("Expand AI summary").performClick()
        waitFor("Long of it")
    }

    private val summaryRequests get() = server.requests.count { it.second.endsWith("/comments/summarize") }

    @Test
    fun openingASummaryMarksThePostReadInPlaceAndItsCommentsCanBeSummarized() {
        openSummary(post("Alpha", 5, comments = 12, synced = true))
        assertTrue("a" in model.readFeedIds)
        val readAt = model.feedReadTimes["a"]
        composeRule.onNodeWithText("Summarize comments").performScrollTo().performClick()
        waitFor("Comments (12)")
        assertTrue(shown("Most commenters agree on the core takeaway."))
        assertEquals(1, summaryRequests)

        // Closed and opened again, it's still there, and the post keeps the time it was read.
        composeRule.onNodeWithContentDescription("Collapse AI summary").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithContentDescription("Expand AI summary").performClick()
        waitFor("Comments (12)")
        assertEquals(1, summaryRequests)
        assertEquals(readAt, model.feedReadTimes["a"])

        // The post's page shows the same one without asking for it again.
        composeRule.runOnIdle { model.openFeedPost(model.card("a")!!) }
        waitFor("Comment summary")
        assertEquals(1, summaryRequests)

        composeRule.runOnIdle { model.commentSummaries.dropVaults(setOf("v-list")) }
        NotesUiTestEnv.waitUntilUi(composeRule) { !shown("Comment summary") }
    }

    @Test
    fun aDcardPostNotOpenedYetOffersToLoadItsComments() {
        openSummary(post("Alpha", 5, comments = 12))
        assertFalse(shown("Summarize comments"))
        composeRule.onNodeWithText("Open post to load comments").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { model.page is Page.FeedPost && model.feedPostAtComments == null }
        assertEquals(0, summaryRequests)
    }

    @Test
    fun aPostWithoutCommentsHasNothingToSummarize() {
        openSummary(post("Alpha", 5))
        assertFalse(shown("Summarize comments"))
        assertFalse(shown("Open post to load comments"))
    }

    @Test
    fun anEmptyFeedSaysWhatToDoAndNoReadPostsSaysSo() {
        open(emptyMap())
        waitFor("No feed posts yet. Add or sync a feed source in this space’s settings to start reading.")
        composeRule.onNodeWithContentDescription("Filter by read status: Unread").performClick()
        waitFor("Read")
        composeRule.onNodeWithText("Read").performClick()
        waitFor("No read posts yet.")
        assertFalse(shown("Manage feed sources"))
        composeRule.onNodeWithText("Clear all").performClick()
        waitFor("Manage feed sources")
        composeRule.onNodeWithText("Manage feed sources").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { model.page == Page.SpaceSettings("v-list", SpaceSettingsSection.Feeds) }
    }

    private fun says(description: String) = composeRule.onAllNodesWithContentDescription(description).fetchSemanticsNodes().isNotEmpty()
    private fun waitToSay(description: String) = NotesUiTestEnv.waitUntilUi(composeRule) { says(description) }
    private fun press(description: String) = composeRule.onNodeWithContentDescription(description).performSemanticsAction(SemanticsActions.OnClick)

    @Test
    fun aCategoryPressedOnAPostFiltersByItsBoardAndPressedAgainClears() {
        open(mapOf("a" to ptt("[新聞] Alpha", 5), "b" to ptt("[心得] Beta", 6), "c" to post("Gamma", 7)))
        waitFor("Gamma")
        assertEquals("Alpha", model.vaultPreviews()["v-list"]?.preview)
        composeRule.onNodeWithText("新聞").performClick()
        waitToSay("Clear category filter: PTT Stock › 新聞")
        assertTrue(shown("Alpha"))
        assertFalse(shown("Beta"))
        assertFalse(shown("Gamma"))
        composeRule.onNodeWithText("新聞").performClick()
        waitFor("Gamma")
        assertFalse(says("Clear category filter: PTT Stock › 新聞"))

        // Another board's posts can't be in it.
        composeRule.onNodeWithText("新聞").performClick()
        waitToSay("Clear category filter: PTT Stock › 新聞")
        press("Filter by source: All")
        composeRule.onNodeWithText("2").assertExists()
        composeRule.onAllNodesWithText("Dcard", substring = true)[0].performSemanticsAction(SemanticsActions.OnClick)
        waitFor("Gamma")
        assertFalse(says("Clear category filter: PTT Stock › 新聞"))
        assertFalse(shown("Alpha"))
    }

    @Test
    fun topicsAreTheSummariesAndSayHowTheyDo() {
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-list", summary = "Short of it", labels = listOf("AI"), kind = "deep-dive")
        open(mapOf("a" to post("Alpha", 5), "b" to post("Beta", 6)), forYou)
        waitToSay("Filter by topic: All topics")
        assertTrue(shown("Deep dive"))
        press("Filter by topic: All topics")
        composeRule.onAllNodesWithText("#AI").onLast().performSemanticsAction(SemanticsActions.OnClick)
        waitToSay("Filter by topic: #AI")
        assertTrue(shown("Alpha"))
        assertFalse(shown("Beta"))
        press("Filter by read status: Unread")
        composeRule.onNodeWithText("Read").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("No read posts yet.")
    }

    @Test
    fun allFeedsFiltersBySiteAndHasNoTimeOrPinned() {
        val pinned = Json.parseToJsonElement(post("Gamma", 7)).jsonObject + ("pinnedAt" to j(1_000L))
        open(mapOf("a" to ptt("[新聞] Alpha", 5), "c" to JsonObject(pinned).toString()))
        waitToSay("Filter by time: All time")
        assertTrue(says("Filter pinned posts"))
        composeRule.runOnIdle { model.page = Page.Journal(StreamFilter(feeds = true)) }
        waitToSay("Filter by platform: All")
        waitFor("Gamma")
        assertFalse(says("Filter by time: All time"))
        assertFalse(says("Filter pinned posts"))
        // A board pressed on a post picks its site.
        composeRule.onNodeWithText("PTT Stock").performClick()
        waitToSay("Filter by platform: PTT")
        assertTrue(shown("Alpha"))
        assertFalse(shown("Gamma"))
    }

    private fun ptt(title: String, minutesAgo: Int, images: List<String> = emptyList()) = jobj(
        "type" to j("note"), "title" to j(title), "createdAt" to j(System.currentTimeMillis() - minutesAgo * 60_000L),
        "tags" to jarr(emptyList()), "content" to Doc.fromText("Body of $title"),
        "feed" to CardFeedSource(
            platform = "ptt", pttBoard = "Stock", author = "writer$minutesAgo", images = images,
            url = "https://www.ptt.cc/bbs/Stock/M.${title.hashCode().toUInt()}.html",
        ).json,
    ).toString()

    private fun pickView(from: String, to: String) {
        composeRule.onNodeWithContentDescription("Feed view: $from").performClick()
        waitFor(to)
        composeRule.onNodeWithText(to).performClick()
        composeRule.waitForIdle()
    }

    @Test
    fun forYouHasTheSummaryAboveTheTitleAndPostsFromEdgeToEdge() {
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-list", summary = "Short of it")
        open(mapOf("a" to post("Alpha", 5), "b" to post("Beta", 10)), forYou)
        waitFor("Short of it")
        fun bounds(text: String) = composeRule.onAllNodesWithText(text, useUnmergedTree = true).fetchSemanticsNodes().first().boundsInRoot
        assertTrue(bounds("Short of it").bottom <= bounds("Alpha").top)
        // Icons alone, with a number only where Dcard has one.
        assertTrue(says("Like post") && says("Bookmark post"))
        assertFalse(shown("Like") || shown("Save") || shown("Comments"))
        // Its words start 58 dp from the edge of the screen: 16, the 32 dp face and 10.
        assertEquals(58f, bounds("Alpha").left / context.resources.displayMetrics.density, 0.5f)
    }

    @Test
    fun summariesThatCannotLoadSayWhyUntilRetried() {
        // A space of its own: what another test's summaries left on the device, written late, would count as kept here.
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-down", summary = "Short of it")
        server.failFeedDigest = true
        open(mapOf("a" to post("Alpha", 5)), forYou, spaceId = "v-down")
        waitFor("Summaries are down.")
        assertTrue(shown("Alpha"))
        server.failFeedDigest = false
        composeRule.onNodeWithText("Retry").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("Short of it")
        assertFalse(shown("Summaries are down."))
    }

    @Test
    fun refreshBringsTheSummariesWrittenSince() {
        open(mapOf("a" to post("Alpha", 5)), forYou)
        waitFor("Alpha")
        NotesUiTestEnv.waitUntil { server.requests.any { it.second.contains("/api/feeds/digest") } }
        server.feedCardAiByCard["a"] = FeedCardAi(cardId = "a", vaultId = "v-list", summary = "Short of it")
        press("Refresh feed")
        waitFor("Short of it")
    }

    @Test
    fun postsOnOneStoryShareACardThatOpensAndCloses() {
        open(mapOf("a" to ptt("[新聞] 台積電法說會", 30), "b" to ptt("Re: [新聞] 台積電法說會", 5)), SpaceFeedSettings(enabled = true))
        waitFor("Story cluster · 2 posts (PTT)")
        val more = { composeRule.onAllNodesWithText("Show 1 more take", substring = true).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(more())
        composeRule.onNodeWithText("Show 1 more take", substring = true).performClick()
        waitFor("Hide 1 related post")
        assertEquals(2, composeRule.onAllNodesWithContentDescription("Post actions").fetchSemanticsNodes().size)
        composeRule.onNodeWithText("Hide 1 related post").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { more() }
        // Latest has each post on its own.
        pickView("For You", "Latest")
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithContentDescription("Open original post").fetchSemanticsNodes().size == 2 }
        assertFalse(shown("Story cluster · 2 posts (PTT)"))
    }

    @Test
    fun eachViewShowsItsPostsOrSaysWhyThereAreNone() {
        open(
            mapOf("a" to ptt("Plain words", 30), "b" to ptt("With a picture", 5, listOf("https://i.imgur.com/abcdefg.jpg"))),
            SpaceFeedSettings(enabled = true),
        )
        waitFor("Plain words")
        pickView("For You", "High Signal")
        waitFor(dev.notesapp.core.FeedNewsroomMode.HIGH_SIGNAL.nothingFound!!)
        pickView("High Signal", "Visual Wall")
        waitFor("With a picture")
        assertFalse(shown("Plain words"))
        pickView("Visual Wall", "Explore")
        waitFor("Plain words")
        assertTrue(composeRule.onAllNodesWithText("Explore mode:", substring = true).fetchSemanticsNodes().isNotEmpty())
    }
}
