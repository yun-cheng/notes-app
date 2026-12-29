package dev.notesapp.app

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Card
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedPass
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.arr
import dev.notesapp.core.bool
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.obj
import dev.notesapp.core.str
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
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

/** Posts scrolled past unopened going lower in For You, as spec/ui/feed-list.md has it. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FeedPassesUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var server: FakeNotesHttpServer
    private var model: AppModel? = null
    private val context: Context get() = ApplicationProvider.getApplicationContext()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var clock = 10_000_000L

    private val feed = SpaceFeedSettings(enabled = true, defaultMode = "for-you")
    private val open = Vault(id = "v-open", name = "Feeds", owner_id = "u-demo", created_at = 2_000L, chat = VaultChatSettings(feed = feed))
    private val other = open.copy(id = "v-other", name = "Other feeds")
    private val locked = open.copy(id = "v-pin", name = "Quiet feeds", lock = "pin")
    private val me = "u-demo"

    @Before
    fun setUp() {
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.init(context)
        FeedInteractionsStore.clear(forgetDisk = true)
        KeptPlaces.clearForTest()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        FeedInteractionsStore.nowMsProvider = { System.currentTimeMillis() }
        listOf(server.digestGate, server.feedbackBatchGate).forEach { it?.countDown() }
        scope.cancel()
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
        FeedInteractionsStore.clear(forgetDisk = true)
        FeedAutoSummarizeCache.clear()
    }

    private fun payload(title: String, minutesAgo: Int, comments: Int? = null, pinned: Boolean = false) = jobj(
        *listOfNotNull(
            "type" to j("note"), "title" to j(title), "createdAt" to j(System.currentTimeMillis() - minutesAgo * 60_000L),
            "tags" to jarr(emptyList()), "content" to Doc.fromText("Body of $title"),
            ("pinnedAt" to j(1L)).takeIf { pinned },
            "feed" to CardFeedSource(platform = "dcard", dcardForum = "tech_job", author = "Someone", dcardCommentCount = comments, url = "https://www.dcard.tw/f/tech_job/p/${title.hashCode().toUInt()}").json,
        ).toTypedArray(),
    )

    private fun card(id: String, comments: Int? = null, pinned: Boolean = false, vault: Vault = open) =
        Card(id, vault.id, 1, false, 1, payload(id, 5, comments, pinned))

    private fun note(id: String, vault: Vault = open, stored: Boolean = true, comments: Int? = null) =
        FeedPassStore.note(me, id, comments, vault.id, stored)

    private fun passes() = FeedPassStore.toRank(me, emptySet(), emptySet(), emptyMap())
    private fun times() = passes().mapValues { it.value.times }

    /** What's on the device, once written. */
    private fun written(): String {
        FeedPassStore.write(me)
        return context.getSharedPreferences("feed_passes", Context.MODE_PRIVATE).getString(me, null).orEmpty()
    }

    /** As the app started again: only what's on the device is left. */
    private fun restart() = FeedInteractionsStore.clear()

    private fun answer(passes: Map<String, FeedPass>?, vaultId: String? = null, private: List<String> = emptyList(), during: () -> Unit = {}) {
        server.feedPasses = passes
        val spaces = mapOf("a" to open.id, "b" to open.id, "o" to other.id, "p" to locked.id)
        val api = dev.notesapp.core.ServerApi(server.baseUrl, "t")
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                me, api, vaultId, force = true, vaultIdOfCard = { spaces[it] }, isVaultAllowed = { true },
                mayPersist = { it != locked.id }, privateSpaces = { during(); private },
            )
        }
    }

    // The store

    @Test
    fun aPassIsCountedUpToThreeWithItsCommentsAndOutlastsTheApp() {
        note("a", comments = 5)
        assertEquals(mapOf("a" to FeedPass(1, 5)), passes())
        repeat(4) { note("a", comments = 9) }
        restart()
        assertEquals(mapOf("a" to FeedPass(3, 9)), passes())
    }

    @Test
    fun postsReadSavedOrLikedAreLeftOutOfWhatIsRankedWith() {
        listOf("read", "saved", "liked", "disliked").forEach { note(it) }
        val ranked = FeedPassStore.toRank(me, setOf("read"), setOf("saved"), mapOf("liked" to 1, "disliked" to -1))
        assertEquals(setOf("disliked"), ranked.keys)
    }

    @Test
    fun theLatestSixHundredAreKept() {
        for (i in 1..601) note("c$i")
        assertEquals(600, passes().size)
        assertFalse("c1" in passes())
        assertTrue("c601" in passes())
    }

    @Test
    fun nothingOfAPrivateSpaceIsWrittenAndLockingItForgetsIt() {
        note("a")
        note("p", locked, stored = false)
        assertEquals(setOf("a", "p"), passes().keys)
        val onDevice = written()
        assertTrue("\"a\"" in onDevice)
        assertFalse("\"p\"" in onDevice || locked.id in onDevice)
        FeedInteractionsStore.evictVaults(me, setOf(locked.id))
        assertEquals(setOf("a"), passes().keys)
    }

    @Test
    fun aPrivateSpacesPostsFromTheServerAreNotWritten() {
        answer(mapOf("a" to FeedPass(1), "p" to FeedPass(2)), private = listOf(locked.id))
        assertEquals(mapOf("a" to 1, "p" to 2), times())
        assertFalse(written().let { "\"p\"" in it || locked.id in it })
    }

    @Test
    fun aSpaceGivenAPinLosesWhatWasWritten() {
        note("a")
        note("o", other)
        written()
        restart()
        FeedInteractionsStore.prunePersistedScopes(me, setOf(open.id))
        assertEquals(setOf("a"), passes().keys)
        assertFalse(other.id in written())
    }

    @Test
    fun signingOutForgetsThemOnTheDeviceToo() {
        note("a")
        written()
        FeedInteractionsStore.clear(me, forgetDisk = true)
        assertEquals("", written())
        assertTrue(passes().isEmpty())
    }

    @Test
    fun doingSomethingWithAPostForgetsItsPass() {
        note("a")
        note("b")
        FeedSignalCollector.markEngaged(me, "a")
        FeedSignalCollector.track(me, card("b"), open, false, "expand_summary", dev.notesapp.core.ServerApi(server.baseUrl, "t"), scope)
        assertTrue(passes().isEmpty())
    }

    // The server's answer

    @Test
    fun theServersAnswerDropsWhatItDoesNotHaveUnlessPassedInTheLastMinute() {
        FeedInteractionsStore.nowMsProvider = { clock }
        note("a")
        clock += 60_001
        note("b")
        answer(emptyMap())
        assertEquals(mapOf("b" to 1), times())
        clock += 60_001
        answer(emptyMap())
        assertTrue(passes().isEmpty())
    }

    @Test
    fun theHigherCountHereWins() {
        note("a")
        note("a")
        answer(mapOf("a" to FeedPass(1, 4), "b" to FeedPass(3, 7)))
        assertEquals(mapOf("a" to FeedPass(2), "b" to FeedPass(3, 7)), passes())
        answer(mapOf("a" to FeedPass(3, 4)))
        assertEquals(FeedPass(3, 4), passes()["a"])
    }

    @Test
    fun aServerThatDoesNotCountThemChangesNothing() {
        FeedInteractionsStore.nowMsProvider = { clock }
        note("a")
        clock += 120_000
        answer(null)
        assertEquals(mapOf("a" to 1), times())
    }

    @Test
    fun anAnswerAboutOneSpaceSaysNothingOfAnother() {
        FeedInteractionsStore.nowMsProvider = { clock }
        note("a")
        note("o", other)
        clock += 120_000
        answer(emptyMap(), vaultId = open.id)
        assertEquals(setOf("o"), passes().keys)
    }

    @Test
    fun anAnswerOverAllFeedsSaysNothingOfAPrivateSpaceItWasNotAskedAbout() {
        FeedInteractionsStore.nowMsProvider = { clock }
        note("o", other)
        note("p", locked, stored = false)
        clock += 120_000
        answer(emptyMap())
        assertEquals(setOf("p"), passes().keys)
        answer(emptyMap(), private = listOf(locked.id))
        assertTrue(passes().isEmpty())
    }

    @Test
    fun anAnswerAskedForBeforeTheyWereClearedIsNotTaken() {
        answer(mapOf("a" to FeedPass(2))) { FeedPassStore.clear(me, forgetDisk = true) }
        assertTrue(passes().isEmpty())
    }

    @Test
    fun aPostOpenedHereIsNotLoweredByAnOlderAnswer() {
        FeedSignalCollector.markEngaged(me, "a")
        answer(mapOf("a" to FeedPass(2), "b" to FeedPass(1)))
        assertEquals(setOf("b"), passes().keys)
    }

    // What's sent

    private val api get() = dev.notesapp.core.ServerApi(server.baseUrl, "t")
    private fun pass(card: Card, read: Boolean = false) = FeedSignalCollector.trackPassed(me, card, open, false, read, true, api, scope)
    private fun sent() = server.feedbackBatchRequests.flatMap { it["events"]?.arr.orEmpty() }.mapNotNull { it.obj }

    @Test
    fun aPassIsSentOnceUntilTheFeedIsRefreshed() {
        assertTrue(pass(card("a", comments = 12)))
        assertFalse(pass(card("a", comments = 12)))
        assertEquals(mapOf("a" to FeedPass(1, 12)), passes())
        runBlocking { FeedSignalCollector.settle(me, api, scope) }
        assertEquals(listOf("skip"), sent().map { it["signal"].str })
        assertEquals(true, sent().single()["passed"].bool)

        FeedSignalCollector.startPassRound(me) { it != "a" }
        assertFalse("another feed's refresh", pass(card("a")))
        FeedSignalCollector.startPassRound(me) { it == "a" }
        assertTrue(pass(card("a")))
        assertEquals(mapOf("a" to 2), times())
    }

    @Test
    fun onlyASkipIsSentAsPassed() {
        FeedSignalCollector.track(me, card("a"), open, false, "open", api, scope)
        runBlocking { FeedSignalCollector.settle(me, api, scope) }
        assertEquals(listOf<Any?>("open", null), sent().single().let { listOf(it["signal"].str, it["passed"]) })
    }

    @Test
    fun aPostOpenedLikedSavedOrPinnedIsNeverPassed() {
        assertFalse(pass(card("a"), read = true))
        assertFalse(pass(card("a", pinned = true)))
        FeedSignalCollector.markEngaged(me, "b")
        assertFalse(pass(card("b")))
        // Known only from the server, as when it was done on another device.
        server.feedVotesByCard["liked"] = 1
        server.feedSavedByCard["saved"] = 5L
        answer(emptyMap())
        assertFalse(pass(card("liked")))
        assertFalse(pass(card("saved")))
        assertTrue(passes().isEmpty())
        assertEquals(0, FeedSignalCollector.pendingCount(me))
    }

    @Test
    fun waitingForWhatIsSentEndsAfterAWhileAndLosesNothing() {
        server.feedbackBatchGate = CountDownLatch(1)
        pass(card("a"))
        val started = System.nanoTime()
        runBlocking { FeedSignalCollector.settle(me, api, scope, maxWaitMs = 300) }
        assertTrue("gave up", (System.nanoTime() - started) / 1_000_000 in 250..5_000)
        // Already on its way, it's still waited for.
        Thread { Thread.sleep(400); server.feedbackBatchGate?.countDown() }.start()
        val again = System.nanoTime()
        runBlocking { FeedSignalCollector.settle(me, api, scope, maxWaitMs = 10_000) }
        assertTrue((System.nanoTime() - again) / 1_000_000 in 200..9_000)
        assertEquals(1, sent().size)
    }

    // Which posts were passed

    @Test
    fun onlyAPostSeenLongEnoughAndGonePastTheTopIsPassed() {
        val rows = listOf("a", "b", "c")
        val none: (String) -> Boolean = { false }
        val above: (String) -> Boolean = { true }
        fun tracker() = FeedPassTracker(1_500).also { it.look(rows, mapOf("a" to true, "b" to false), 0, none) }
        assertEquals(listOf("a"), tracker().look(rows, mapOf("c" to true), 1_500, above))
        assertEquals("too soon", emptyList<String>(), tracker().look(rows, mapOf("c" to true), 1_499, above))
        assertEquals("past the bottom", emptyList<String>(), tracker().look(rows, mapOf("c" to true), 9_000, none))
        assertEquals("the list changed", emptyList<String>(), tracker().look(listOf("b", "a", "c"), mapOf("c" to true), 9_000, above))
        assertEquals("more were drawn", listOf("a"), tracker().look(rows + "d", mapOf("c" to true), 9_000, above))
        // Left at the bottom and back for a moment: its time on screen starts again.
        val back = tracker()
        back.look(rows, mapOf("c" to true), 9_000, none)
        back.look(rows, mapOf("a" to true), 9_100, none)
        assertEquals(emptyList<String>(), back.look(rows, mapOf("c" to true), 9_200, above))
    }

    @Test
    fun resettingWhatWasLearnedForgetsThem() {
        server.vaults.add(open)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        note("a")
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) { Column(Modifier.verticalScroll(rememberScrollState())) { FeedAlgorithmSection() } }
            }
        }
        waitUi { shown("Reset learned signals") }
        composeRule.onNodeWithText("Reset learned signals").performScrollTo().performClick()
        waitUi { m.toast?.message == "Cleared learned reading signals" }
        assertTrue(passes().isEmpty())
        assertEquals("", written())
    }

    // The feed

    private fun title(i: Int) = "Post number ${i.toString().padStart(2, '0')}"

    /** [count] posts, the first the newest and so at the top. */
    private fun openFeed(count: Int = 16): AppModel {
        server.vaults.add(open)
        for (i in 1..count) server.putRecord("n$i", open.id, payload(title(i), i * 60).toString())
        server.feedPasses = emptyMap()
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { (1..count).all { m.card("n$it") != null } }
        m.page = Page.forSpace(open, locked = false)
        composeRule.setContent { NotesTheme { CompositionLocalProvider(LocalModel provides m) { Root() } } }
        waitUi { shown(title(1)) && FeedInteractionsStore.isHydrated(me, open.id) }
        return m
    }

    private fun waitUi(condition: () -> Boolean) = NotesUiTestEnv.waitUntilUi(composeRule, condition = condition)
    private fun shown(text: String, substring: Boolean = false) = composeRule.onAllNodesWithText(text, substring).fetchSemanticsNodes().isNotEmpty()
    /** The posts drawn, from the top. Each looked for once, as the list may change between two looks. */
    private fun onScreen() = (1..16)
        .mapNotNull { i -> composeRule.onAllNodesWithText(title(i)).fetchSemanticsNodes().firstOrNull()?.let { i to it.positionInRoot.y } }
        .sortedBy { it.second }.map { it.first }

    private fun drag(dp: Int) {
        composeRule.onNode(hasScrollToIndexAction()).performTouchInput {
            val from = if (dp > 0) bottom - 40f else top + 40f
            swipe(androidx.compose.ui.geometry.Offset(centerX, from), androidx.compose.ui.geometry.Offset(centerX, from - dp * density), 800)
        }
        composeRule.waitForIdle()
    }

    /** Reads what's on screen, then scrolls it past the top. */
    private fun scrollPast(): Set<Int> {
        val seen = onScreen().toSet()
        Thread.sleep(1_600)
        repeat(3) { drag(500) }
        return seen - onScreen().toSet()
    }

    private fun press(description: String) = composeRule.onNodeWithContentDescription(description).performSemanticsAction(SemanticsActions.OnClick)

    private fun pressScore(at: Int) {
        composeRule.onAllNodesWithContentDescription("Rank score", substring = true)[at].performClick()
        composeRule.waitForIdle()
    }

    /** Until the server's answer has come too. */
    private fun waitRefreshed() {
        waitUi { composeRule.onAllNodesWithContentDescription("Refreshing feed…").fetchSemanticsNodes().isEmpty() }
        composeRule.waitForIdle()
    }

    private fun refresh(m: AppModel) {
        composeRule.runOnIdle { m.toast = null }
        press("Refresh feed")
        waitUi { m.toast?.message == "Feed refreshed" }
        waitRefreshed()
    }

    private fun pickView(from: String, to: String) {
        composeRule.onNodeWithContentDescription("Feed view: $from").performClick()
        waitUi { shown(to) }
        composeRule.onNodeWithText(to).performClick()
        waitUi { composeRule.onAllNodesWithContentDescription("Feed view: $to").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test
    fun postsScrolledPastGoLowerAtTheNextRefreshWhichStartsAtTheTop() {
        val m = openFeed()
        val passed = scrollPast()
        assertTrue("$passed", 1 in passed && 2 in passed)
        waitUi { times().keys.containsAll(passed.map { "n$it" }) }
        // Nothing moves until it's refreshed.
        repeat(4) { drag(-500) }
        assertEquals(listOf(1, 2), onScreen().take(2))
        // Nor is it said, back from another page: the order is still the one made without it.
        val page = m.page
        composeRule.runOnIdle { m.page = Page.Settings }
        waitUi { !shown(title(1)) }
        composeRule.runOnIdle { m.page = page }
        waitUi { shown(title(1)) }
        pressScore(0)
        waitUi { shown("Why ranked", substring = true) }
        assertFalse(shown("Scrolled past", substring = true))
        pressScore(0)

        // Not sent by itself yet when the ranking is asked for.
        assertTrue(FeedSignalCollector.trackPassed(me, m.card("n16")!!, open, false, false, true, m.api, m.scope))
        refresh(m)
        assertTrue("n16" in sent().map { it["cardId"].str })
        waitUi { onScreen().let { now -> now.size > 2 && now.take(3).none { it in passed } } }
        assertEquals(true, sent().firstOrNull { it["cardId"].str == "n1" }?.get("passed").bool)
        val asked = server.requests.map { it.second }
        assertTrue(asked.lastIndexOf("/api/feeds/feedback/batch") < asked.indexOfLast { it.startsWith("/api/feeds/digest?") })
    }

    @Test
    fun theServersAnswerLeavesTheOrderOfSomeoneReadingOn() {
        val m = openFeed()
        // Passed on another device.
        server.feedPasses = mapOf("n1" to FeedPass(3), "n2" to FeedPass(3))
        val gate = CountDownLatch(1).also { server.digestGate = it }
        val before = server.requests.count { it.second.startsWith("/api/feeds/digest?") }
        press("Refresh feed")
        waitUi { server.requests.count { it.second.startsWith("/api/feeds/digest?") } > before }
        drag(300)
        val reading = onScreen()
        gate.countDown()
        waitRefreshed()
        assertEquals(reading, onScreen())

        // It counts the next time.
        repeat(3) { drag(-500) }
        assertEquals(listOf(1, 2), onScreen().take(2))
        refresh(m)
        waitUi { onScreen().take(2) == listOf(3, 4) }
    }

    @Test
    fun theServersAnswerRanksTheFeedForSomeoneStillAtTheTop() {
        openFeed()
        server.feedPasses = mapOf("n1" to FeedPass(3), "n2" to FeedPass(3))
        press("Refresh feed")
        waitUi { onScreen().take(2) == listOf(3, 4) }
    }

    @Test
    fun aRefreshRanksByWhatIsKnownHereAndGoesToTheTopBeforeTheServerAnswers() {
        val m = openFeed()
        val passed = scrollPast()
        waitUi { times().keys.containsAll(passed.map { "n$it" }) }
        val newestUnseen = (1..16).first { it !in passed }
        repeat(3) { drag(500) }
        assertFalse("further down", newestUnseen in onScreen())
        val gate = CountDownLatch(1).also { server.digestGate = it }
        composeRule.runOnIdle { m.toast = null }
        press("Refresh feed")
        waitUi { m.toast?.message == "Feed refreshed" }
        waitUi { onScreen().firstOrNull() == newestUnseen }
        assertTrue(onScreen().take(3).none { it in passed })
        assertTrue("not answered yet", composeRule.onAllNodesWithContentDescription("Refreshing feed…").fetchSemanticsNodes().isNotEmpty())
        gate.countDown()
    }

    @Test
    fun anAnswerThatLeavesTheOrderStartsNoNewRound() {
        val m = openFeed()
        val gate = CountDownLatch(1).also { server.digestGate = it }
        composeRule.runOnIdle { m.toast = null }
        press("Refresh feed")
        waitUi { m.toast?.message == "Feed refreshed" }
        val passed = scrollPast()
        waitUi { passed.isNotEmpty() && times().keys.containsAll(passed.map { "n$it" }) }
        gate.countDown()
        waitRefreshed()
        repeat(6) { drag(-500) }
        assertTrue(1 in scrollPast())
        assertEquals(1, times()["n1"])
    }

    @Test
    fun anotherSpaceLockingLeavesTheOrderBeingReadAsItIs() {
        val m = openFeed()
        val passed = scrollPast()
        waitUi { times().keys.containsAll(passed.map { "n$it" }) }
        repeat(6) { drag(-500) }
        val reading = onScreen()
        composeRule.runOnIdle { FeedInteractionsStore.evictVaults(me, setOf(locked.id)) { m.index.byId[it]?.vaultId } }
        composeRule.waitForIdle()
        Thread.sleep(500)
        composeRule.waitForIdle()
        assertEquals(1, reading.first())
        assertEquals(reading, onScreen())
        assertTrue(times().keys.containsAll(passed.map { "n$it" }))
    }

    @Test
    fun aLockedSpacesPostsLeaveTheOrdersKept() {
        val a = FeedPass(1)
        FeedOrders.forgetAll()
        val stories = dev.notesapp.core.FeedStories.of(listOf(card("a"), card("p", vault = locked)), emptyMap(), dev.notesapp.core.FeedTasteProfile(), emptyMap(), System.currentTimeMillis())
        for (feed in listOf(open.id, locked.id, "all")) FeedOrders.keep("$me:$feed", "v", stories, true, mapOf("a" to a, "p" to a))
        FeedOrders.forgetSpaces(setOf(locked.id)) { mapOf("a" to open.id, "p" to locked.id)[it] }
        assertEquals(setOf("a"), FeedOrders.passes("$me:all", "v") { emptyMap() }.keys)
        assertEquals(setOf("a"), FeedOrders.passes("$me:${open.id}", "v") { emptyMap() }.keys)
        assertTrue(FeedOrders.passes("$me:${locked.id}", "v") { emptyMap() }.isEmpty())
        FeedOrders.forgetAll()
    }

    @Test
    fun exploreCountsPassesButKeepsItsOrder() {
        val m = openFeed()
        pickView("For You", "Explore")
        waitUi { shown(title(1)) }
        val passed = scrollPast()
        waitUi { passed.isNotEmpty() && times().keys.containsAll(passed.map { "n$it" }) }
        refresh(m)
        waitUi { shown(title(1)) }
        assertEquals(listOf(1, 2), onScreen().take(2))
        // It was refreshed, so they count once more.
        val again = scrollPast()
        waitUi { times()["n1"] == 2 && 1 in again }
        // For You, ranked now for the first time since, has them lower.
        pickView("Explore", "For You")
        waitUi { onScreen().firstOrNull()?.let { it !in passed } == true }
    }

    @Test
    fun whyAPostIsLowerIsSaidUnderItsScore() {
        note("n1")
        note("n1")
        openFeed(count = 2)
        waitUi { onScreen() == listOf(2, 1) }
        pressScore(1)
        waitUi { shown("Scrolled past twice (-35)") }
    }
}
