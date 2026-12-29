package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.ForwardEntry
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.isWritableTarget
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FeedSpaceChromeVisibilityUiTest {

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private var model: AppModel? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
    }

    private fun makeDcardPayload(
        title: String,
        body: String,
        forum: String = "tech_job",
        topics: List<String> = emptyList(),
        createdAt: Long = System.currentTimeMillis() - 10 * 60_000L,
        pinnedAt: Long? = null,
        archived: Boolean = false,
    ): String {
        val fields = mutableListOf(
            "type" to j("note"),
            "title" to j(title),
            "createdAt" to j(createdAt),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText(body),
            "feed" to CardFeedSource(
                platform = "dcard",
                dcardForum = forum,
                dcardLikeCount = 120,
                dcardCommentCount = 15,
                dcardAuthorGender = "M",
                dcardTopics = topics,
                author = "國立臺灣大學",
                url = "https://www.dcard.tw/f/$forum/p/${(100_000..999_999).random()}",
            ).json,
        )
        if (pinnedAt != null) fields.add("pinnedAt" to j(pinnedAt))
        if (archived) fields.add("archived" to j(true))
        return jobj(*fields.toTypedArray()).toString()
    }

    @Test
    fun feedSpaceOwnerHidesComposerGenericFilterBarAndIrrelevantMenuItems() {
        val feedVault = Vault(
            id = "v-feeds",
            name = "Taiwan Feeds",
            owner_id = "u-demo",
            members = 2,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, defaultMode = "for-you")),
        )
        server.vaults.add(feedVault)
        val now = System.currentTimeMillis()
        server.putRecord(
            "c-fresh",
            feedVault.id,
            makeDcardPayload("Distributed Cache Guide", "Fresh engineering notes", topics = listOf("系統設計"), createdAt = now - 10 * 60_000L, pinnedAt = now - 5_000L),
        )
        server.putRecord(
            "c-old",
            feedVault.id,
            makeDcardPayload("Old Archive Article", "Older story", topics = listOf("職涯"), createdAt = now - 5 * 3_600_000L),
        )

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-fresh") != null && m.card("c-old") != null }
        // Mark `c-old` read before opening the space to verify default `Unread` filter hides pre-read posts.
        m.markFeedCardRead("c-old")
        m.page = Page.forSpace(feedVault, locked = false)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Distributed Cache Guide").fetchSemanticsNodes().isNotEmpty()
        }

        // Default Read filter is Unread -> previously read post is hidden until switching to All posts.
        assertTrue(composeRule.onAllNodesWithText("Old Archive Article").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithContentDescription("Filter by read status: Unread").assertIsDisplayed()

        // Subtractive Host-Screen Gate: NO composer, NO readonly bar, NO generic FilterRow/Sort/Layout, NO Call/Bell/AI icons, NO DayBadge in For You.
        assertTrue("Feed Space must NOT show composer Add button", composeRule.onAllNodesWithContentDescription("Add").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show composer Send button", composeRule.onAllNodesWithContentDescription("Send").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show readonly bar", composeRule.onAllNodesWithText("You have view-only access to this space.").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show generic Type chip", composeRule.onAllNodesWithText("Type").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show generic Contains chip", composeRule.onAllNodesWithText("Contains").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show generic Date chip", composeRule.onAllNodesWithText("Date").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show Layout switcher", composeRule.onAllNodesWithContentDescription("Show as: List").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show Voice call button", composeRule.onAllNodesWithContentDescription("Voice call").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space must NOT show Video call button", composeRule.onAllNodesWithContentDescription("Video call").fetchSemanticsNodes().isEmpty())
        assertTrue("For You mode must NOT show Today DayBadge", composeRule.onAllNodesWithText("Today").fetchSemanticsNodes().isEmpty())

        // Positive Feed Space chrome: Refresh feed in top bar, Time/Pinned chips, and ★ score pill.
        composeRule.onNodeWithContentDescription("Refresh feed").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Filter by time: All time").assertIsDisplayed()
        assertTrue("Topic needs topics from summaries", composeRule.onAllNodesWithContentDescription("Filter by topic: All topics").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithContentDescription("Filter pinned posts").assertIsDisplayed()

        // Space ⋯ menu: YES Sync feeds, Trash, Space settings, About this space (shared); NO View only, Archive (no legacy archived), History, Call, Notifications, AI session.
        composeRule.onNodeWithContentDescription("More in Taiwan Feeds").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Sync feeds").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Sync feeds").assertIsDisplayed()
        composeRule.onNodeWithText("Trash").assertIsDisplayed()
        composeRule.onNodeWithText("Space settings").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("About this space").assertIsDisplayed()
        assertTrue("Feed Space menu must hide View only", composeRule.onAllNodesWithText("View only").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space menu must hide Archive when empty", composeRule.onAllNodesWithText("Archive").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space menu must hide History", composeRule.onAllNodesWithText("History").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space menu must hide Allow AI for 5 min", composeRule.onAllNodesWithText("Allow AI for 5 min").fetchSemanticsNodes().isEmpty())
        assertTrue("Feed Space menu must hide Notifications", composeRule.onAllNodesWithText("Notifications").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithContentDescription("Close").performClick()

        // Switching to Latest shows chronological DayBadge (`Today`).
        composeRule.onNodeWithContentDescription("Feed view: For You").performClick()
        composeRule.onNodeWithText("Latest").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty()
        }

        // Switch Read filter to All posts -> pre-read post appears; then filter to Last 1h -> 5h-old post is hidden.
        composeRule.onNodeWithContentDescription("Filter by read status: Unread").performClick()
        composeRule.onNodeWithText("All posts").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Old Archive Article").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Filter by time: All time").performClick()
        composeRule.onNodeWithText("Last 1h").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Old Archive Article").fetchSemanticsNodes().isEmpty()
        }
        assertTrue(
            "Recent post should remain visible under Last 1h filter",
            composeRule.onAllNodesWithText("Distributed Cache Guide").fetchSemanticsNodes().isNotEmpty(),
        )
    }

    @Test
    fun feedSpaceViewerHidesReadOnlyBarAndSyncFeedsAndExcludesFeedFromWriteTargets() {
        val sharedFeed = Vault(
            id = "v-shared-feed",
            name = "Team Feeds",
            owner_id = "u-other",
            role = "viewer",
            members = 3,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(sharedFeed)
        server.putRecord("c-team", sharedFeed.id, makeDcardPayload("Team Feed Story", "Read-only feed post"))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-team") != null }

        // Feed Spaces are excluded from write/import/forward destinations; `newNote()` redirects away from Feed Space.
        assertFalse(sharedFeed.isWritableTarget(m.lockedVaults))
        assertTrue(ForwardEntry.destinations(m.vaults, m.lockedVaults).none { it.id == sharedFeed.id })

        m.page = Page.Journal(StreamFilter(vaultId = sharedFeed.id, sort = StreamFilter.Sort.Newest))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Team Feed Story").fetchSemanticsNodes().isNotEmpty()
        }

        // Neither composer nor readonly bar appears for a Feed Space viewer.
        assertTrue(composeRule.onAllNodesWithText("You have view-only access to this space.").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithContentDescription("Add").fetchSemanticsNodes().isEmpty())

        // Viewer Space ⋯ menu hides Sync feeds & Notifications, keeps About this space.
        composeRule.onNodeWithContentDescription("More in Team Feeds").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Space settings").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(composeRule.onAllNodesWithText("Sync feeds").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("Notifications").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithText("About this space").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Close").performClick()

        // Save to Space… in post card menu opens dialog listing Personal (and NOT the Feed Space).
        composeRule.onNodeWithContentDescription("Post actions").performClick()
        composeRule.onNodeWithText("Save to Space…").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Save to Space").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(hasText("Personal") and hasClickAction() and hasAnyAncestor(isDialog())
            and SemanticsMatcher("is named Personal") { it.config[SemanticsProperties.Text].first().text == "Personal" }).assertIsDisplayed()
        composeRule.onNode(hasText("Team Feeds") and hasClickAction() and hasAnyAncestor(isDialog())).assertDoesNotExist()
        composeRule.onNodeWithText("Cancel").performClick()

        // Clicking New note while on a Feed Space jumps to a writable space rather than staying on the Feed Space.
        composeRule.runOnIdle { m.newNote() }
        composeRule.waitForIdle()
        val curVaultId = (m.page as? Page.Journal)?.filter?.vaultId
        assertFalse("newNote() must not target a Feed Space", curVaultId == sharedFeed.id)
    }

    @Test
    fun allFeedsHubHidesComposerGenericFilterBarAndSpaceMenuAndShowsFeedSettings() {
        val feedVault = Vault(
            id = "v-feeds-hub",
            name = "Taiwan Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        server.putRecord("c-hub", feedVault.id, makeDcardPayload("Hub Story", "Cross-space feed body"))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-hub") != null }
        m.page = Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Hub Story").fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithContentDescription("Refresh feed").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Feed settings").assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithContentDescription("Add").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("Type").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithContentDescription("More in Taiwan Feeds").fetchSemanticsNodes().isEmpty())
    }

    @Test
    fun feedSpaceWithLegacyArchivedShowsArchiveMenuAndIgnoresStrayBoardParam() {
        val feedVault = Vault(
            id = "v-feeds-arch",
            name = "Legacy Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        server.putRecord("c-live", feedVault.id, makeDcardPayload("Live Feed Post", "Visible story"))
        server.putRecord("c-arch", feedVault.id, makeDcardPayload("Legacy Archived Post", "Archived story", archived = true))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-live") != null && m.card("c-arch") != null }
        // Stray `board = "state"` param in a Feed Space must stay in Feed Newsroom, never Kanban Board.
        m.page = Page.Journal(StreamFilter(vaultId = feedVault.id, sort = StreamFilter.Sort.Newest, board = "state"))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Live Feed Post").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue("Feed Space must ignore stray Kanban Board param", composeRule.onAllNodesWithText("Open").fetchSemanticsNodes().isEmpty())

        composeRule.onNodeWithContentDescription("More in Legacy Feeds").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Archive").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Archive").performScrollTo().assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { (m.page as? Page.Journal)?.filter?.archived == true }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Legacy Archived Post", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        // Inside Archive of a Feed Space with legacy archived items, Archive remains visible in the Space ⋯ menu.
        composeRule.onNodeWithContentDescription("More in Legacy Feeds").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Archive").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Archive").assertIsDisplayed()
    }

    @Test
    fun normalSpaceBoardRetainsColumnsMenuAndFeedPostBackPreservesSessionUnreadSnapshot() {
        val feedVault = Vault(
            id = "v-ptt-session",
            name = "PTT Tech",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val now = System.currentTimeMillis()
        server.putRecord(
            "c-dcard-topic",
            feedVault.id,
            makeDcardPayload(
                title = "Rust 分散式快取實測",
                body = "分享我們團隊的系統壓測數據與心得。",
                forum = "tech_job",
                topics = listOf("系統設計"),
                createdAt = now - 5 * 60_000L,
            ),
        )

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-dcard-topic") != null }

        // 1. Normal space Kanban Board keeps its Columns menu (`Columns: By todo state`).
        m.page = Page.Journal(StreamFilter(vaultId = "vault-u-demo", board = "state"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Columns: By todo state").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Columns: By todo state").assertIsDisplayed()

        // 2. Open Feed Space: a post's own tag (`系統設計`) filters without AI, `★ score` expands "Why ranked",
        //    and opening the post -> Back keeps it visible under Unread until explicit Refresh feed.
        composeRule.runOnIdle { m.page = Page.forSpace(feedVault, locked = false) }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Rust 分散式快取實測").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("#系統設計").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Clear tag filter: #系統設計").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(composeRule.onAllNodesWithText("Rust 分散式快取實測").fetchSemanticsNodes().isNotEmpty())
        // Tapping the ★ score pill expands "Why ranked #...:".
        val scoreNodes = composeRule.onAllNodes(
            androidx.compose.ui.test.hasContentDescription("Rank score ", substring = true),
            useUnmergedTree = true,
        )
        assertTrue("Expected ★ rank score pill in For You mode", scoreNodes.fetchSemanticsNodes().isNotEmpty())
        scoreNodes[0].performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Why ranked #", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        // Open post -> marks it read -> Back must NOT yank it away mid-session.
        composeRule.onNodeWithText("Rust 分散式快取實測").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { m.page is Page.FeedPost }
        assertTrue("c-dcard-topic" in m.readFeedIds)
        composeRule.runOnIdle { m.back() }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Rust 分散式快取實測").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Rust 分散式快取實測").assertIsDisplayed()

        // Explicit Refresh feed sweeps the newly-read post and says all is read.
        composeRule.onNodeWithContentDescription("Refresh feed").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("You’re all caught up", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun feedSpaceDefaultWrittenFilterStillRanksAndLeavingViaFeedPostEvictsSessionSnapshot() {
        val feedVault = Vault(
            id = "v-default-sort",
            name = "Default Sort Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        server.putRecord("c-rank", feedVault.id, makeDcardPayload("Ranked Feed Entry", "Should show score even with default filter"))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-rank") != null }
        // Open with bare `StreamFilter(vaultId = ...)` (default `Sort.Written`): must normalize to `Sort.Newest` + For You ranking.
        m.page = Page.Journal(StreamFilter(vaultId = feedVault.id))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Ranked Feed Entry").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(
            "Bare StreamFilter(vaultId) on Feed Space must still render ★ rank score pill",
            composeRule.onAllNodes(
                androidx.compose.ui.test.hasContentDescription("Rank score ", substring = true),
                useUnmergedTree = true,
            ).fetchSemanticsNodes().isNotEmpty(),
        )

        // Switching to Latest under bare StreamFilter(vaultId) must stay in Latest (showing Today DayBadge) without resetting JournalView.
        composeRule.onNodeWithContentDescription("Feed view: For You").performClick()
        composeRule.onNodeWithText("Latest").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty()
        }
        // Tapping Today DayBadge in Feed Space Latest mode must NOT open DatesDialog (no generic filter bar to clear it).
        composeRule.onNodeWithText("Today").performClick()
        composeRule.waitForIdle()
        assertTrue(
            "DayBadge tap in Feed Space Latest mode must not open DatesDialog",
            composeRule.onAllNodesWithText("Any date").fetchSemanticsNodes().isEmpty(),
        )

        // FeedSpace -> FeedPost (marks read) -> leave to Personal -> re-enter FeedSpace: snapshot must be evicted so post is hidden under Unread.
        composeRule.onNodeWithText("Ranked Feed Entry").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { m.page is Page.FeedPost }
        assertTrue("c-rank" in m.readFeedIds)

        composeRule.runOnIdle { m.page = Page.Journal(StreamFilter(vaultId = "vault-u-demo")) }
        composeRule.waitForIdle()
        composeRule.runOnIdle { m.page = Page.forSpace(feedVault, locked = false) }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("You’re all caught up", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
    }
}
