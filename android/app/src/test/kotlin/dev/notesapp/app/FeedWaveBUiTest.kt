package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.ConfiguredFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.SpaceFeedItem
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class FeedWaveBUiTest {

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
        forum: String,
        likes: Int = 10,
        gender: String? = "F",
        createdAt: Long = System.currentTimeMillis() - 60_000L,
    ): String = jobj(
        "type" to j("note"),
        "title" to j(title),
        "createdAt" to j(createdAt),
        "tags" to jarr(emptyList()),
        "content" to Doc.fromText(body),
        "feed" to CardFeedSource(
            platform = "dcard",
            dcardForum = forum,
            dcardLikeCount = likes,
            dcardAuthorGender = gender,
            author = "卡友",
            url = "https://www.dcard.tw/f/$forum/p/${(100_000..999_999).random()}",
        ).json,
    ).toString()

    @Test
    fun sensitiveBoardHidesByDefaultRevealsOnChipAndAutoShowsWhenSelectedDirectly() {
        val feedVault = Vault(
            id = "v-dcard",
            name = "Dcard Reader",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(
                feed = SpaceFeedSettings(
                    enabled = true,
                    dcardBoards = listOf("tech_job", "sex"),
                    sensitiveSources = listOf("dcard:sex"),
                ),
            ),
        )
        server.vaults.add(feedVault)
        val now = System.currentTimeMillis()
        server.putRecord("c-tech", feedVault.id, makeDcardPayload("Tech Interview Guide", "Useful notes", "tech_job", likes = 50, createdAt = now - 120_000L))
        server.putRecord("c-sex", feedVault.id, makeDcardPayload("Spicy Secret Story", "Sensitive body", "sex", likes = 900, createdAt = now - 30_000L))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-tech") != null && m.card("c-sex") != null }

        // Global search excludes sensitive post; sidebar preview picks non-sensitive post
        val searchHits = m.searchFor("Spicy")
        assertTrue("Global search must exclude sensitive feed posts", searchHits.isEmpty())
        assertEquals("Tech Interview Guide", m.vaultPreviews()[feedVault.id]?.preview)

        m.page = Page.Journal(StreamFilter(vaultId = feedVault.id, sort = StreamFilter.Sort.Newest))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        // Non-sensitive visible, sensitive hidden by default, plain "Sensitive" chip visible (no count)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Tech Interview Guide").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(composeRule.onAllNodesWithText("Spicy Secret Story").fetchSemanticsNodes().isEmpty())
        composeRule.onNodeWithContentDescription("Toggle sensitive posts").assertIsDisplayed()
        composeRule.onNodeWithText("Sensitive").assertIsDisplayed()

        // Tapping "Sensitive" chip reveals sensitive post
        composeRule.onNodeWithContentDescription("Toggle sensitive posts").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Spicy Secret Story").fetchSemanticsNodes().isNotEmpty()
        }

        // Toggle Sensitive back OFF -> hidden again
        composeRule.onNodeWithContentDescription("Toggle sensitive posts").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Spicy Secret Story").fetchSemanticsNodes().isEmpty()
        }

        // Directly filtering into the sensitive board auto-shows its posts and hides the Sensitive chip
        composeRule.onNodeWithText("Source").performClick()
        composeRule.onNodeWithText("Dcard 西斯 · Sensitive").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Spicy Secret Story").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(
            "Sensitive chip must hide when directly filtering into a sensitive board",
            composeRule.onAllNodesWithContentDescription("Toggle sensitive posts").fetchSemanticsNodes().isEmpty(),
        )
    }

    @Test
    fun likeAndSaveBookmarkSyncAcrossFeedAndDetailAndRollbackOnError() {
        val feedVault = Vault(
            id = "v-interact",
            name = "Tech Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        server.putRecord("c-a", feedVault.id, makeDcardPayload("Post Alpha", "Alpha content", "tech_job", likes = 20))
        server.putRecord("c-b", feedVault.id, makeDcardPayload("Post Beta", "Beta content", "tech_job", likes = 15))

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-a") != null && m.card("c-b") != null }
        m.page = Page.Journal(StreamFilter(vaultId = feedVault.id, sort = StreamFilter.Sort.Newest))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Post Alpha").fetchSemanticsNodes().isNotEmpty()
        }

        // Bookmark Post Alpha -> persists via POST /api/feeds/feedback and surfaces Saved filter chip
        composeRule.onAllNodesWithContentDescription("Bookmark post")[0].performClick()
        NotesUiTestEnv.waitUntil { server.feedbackRequests.size == 1 && FeedInteractionsStore.isSaved(m.accountId, "c-a") }
        composeRule.onNodeWithContentDescription("Filter saved posts").assertIsDisplayed().performClick()

        // Saved chip filters to only Post Alpha
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Post Beta").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Post Alpha").assertIsDisplayed()

        // Open Post Alpha detail -> bookmark state is synced ("Remove bookmark")
        composeRule.onNodeWithText("Post Alpha").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Remove bookmark").fetchSemanticsNodes().isNotEmpty()
        }

        // Server fails on next Like -> optimistic state rolls back to confirmed vote (0)
        server.failNextFeedFeedback = true
        composeRule.onNodeWithContentDescription("Like post").performClick()
        NotesUiTestEnv.waitUntil { server.feedbackRequests.size == 2 && FeedInteractionsStore.voteOf(m.accountId, "c-a") == 0 }
        composeRule.waitForIdle()
        assertEquals(0, FeedInteractionsStore.voteOf(m.accountId, "c-a"))

        // Go back to Saved-filtered feed and unbookmark Post Alpha -> must complete without cancelling/snapping back!
        m.page = Page.Journal(StreamFilter(vaultId = feedVault.id, sort = StreamFilter.Sort.Newest))
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Filter saved posts").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Filter saved posts").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Remove bookmark").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Remove bookmark").performClick()
        NotesUiTestEnv.waitUntil { server.feedbackRequests.size == 3 && !FeedInteractionsStore.isSaved(m.accountId, "c-a") }
        composeRule.waitForIdle()
        assertFalse(FeedInteractionsStore.isSaved(m.accountId, "c-a"))
    }

    @Test
    fun unifiedPerBoardAiSummariesScopeStrictlyPerSpaceAndPreserveSiblingEmptyBoards() {
        val spaceA = Vault(
            id = "v-space-a",
            name = "Space A",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("tech_job"))),
        )
        val spaceB = Vault(
            id = "v-space-b",
            name = "Space B",
            owner_id = "u-demo",
            created_at = 3_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.addAll(listOf(spaceA, spaceB))
        server.feedsByVault[spaceA.id] = mutableListOf(
            SpaceFeedItem(
                id = "f-a-ptt",
                vaultId = spaceA.id,
                kind = "rss",
                platform = "ptt",
                url = "https://www.ptt.cc/bbs/Soft_Job/index.html",
                title = "PTT Soft_Job",
            ),
        )
        // Space B has an empty RSS board known ONLY via server configuredSources (no cards yet!)
        server.configuredFeedSources.addAll(
            listOf(
                ConfiguredFeedSource(spaceA.id, "ptt:soft_job"),
                ConfiguredFeedSource(spaceA.id, "dcard:tech_job"),
                ConfiguredFeedSource(spaceB.id, "ptt:stock"),
            ),
        )
        // Start in "All boards" mode (`[]`)
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = true, autoSummarizePostSources = emptyList())

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(spaceA.id) != null && m.vault(spaceB.id) != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedAlgorithmSection(spaceA)
                        }
                    }
                }
            }
        }

        // Wait for unified Per-board AI summaries with Space A's 2 boards + batch row
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("All in this space (2)").fetchSemanticsNodes().isNotEmpty()
        }
        // Sibling Space B's board ("PTT Stock") must NOT be displayed inside Space A!
        assertTrue(composeRule.onAllNodesWithText("PTT Stock").fetchSemanticsNodes().isEmpty())

        // Tap batch "Post on open" OFF for "All in this space (2)" -> must preserve Space B's empty "ptt:stock"!
        composeRule.onNodeWithContentDescription("Auto-summarize post on open for all boards in this space")
            .performScrollTo()
            .performClick()
        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 1 }
        assertTrue(server.feedTasteProfile.autoSummarizePosts)
        assertEquals(listOf("ptt:stock"), server.feedTasteProfile.autoSummarizePostSources)
    }

    /** Two open Feed Spaces and one with a PIN, locked, each with a board, and what was learned and boosted in all three. */
    private fun threeFeedSpaces(): AppModel {
        fun feedSpace(id: String, at: Long) =
            Vault(id = id, name = id, owner_id = "u-demo", created_at = at, chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)))
        server.vaults.addAll(listOf(feedSpace("v-a", 2_000L), feedSpace("v-b", 3_000L), feedSpace("v-pin", 4_000L).copy(lock = "pin")))
        server.configuredFeedSources.addAll(
            listOf(
                ConfiguredFeedSource("v-a", "ptt:soft_job"),
                ConfiguredFeedSource("v-b", "rss:example.com"),
                ConfiguredFeedSource("v-pin", "ptt:secretboard"),
            ),
        )
        server.feedTasteProfile = FeedTasteProfile(
            autoDigest = true,
            sourceWeights = mapOf("ptt:soft_job" to 2.0, "ptt:secretboard" to 2.0),
            labelWeights = mapOf("secret topic" to 2.0),
            authorWeights = mapOf("secret author" to -2.0),
            learnedKinds = mapOf("launch" to 0.44),
        )
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault("v-a") != null && m.vault("v-b") != null && m.vault("v-pin") != null }
        return m
    }

    private fun show(m: AppModel, content: @androidx.compose.runtime.Composable () -> Unit) = composeRule.setContent {
        NotesTheme {
            CompositionLocalProvider(LocalModel provides m) {
                androidx.compose.foundation.layout.Column { FormScrollColumn { content() } }
            }
        }
    }

    @Test
    fun allFeedsAlgorithmPageHasEveryOpenSpacesBoardsAndNothingOfALockedOne() {
        val m = threeFeedSpaces()
        show(m) { FeedAlgorithmSection() }
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithText("All boards (2)").fetchSemanticsNodes().isNotEmpty() }
        composeRule.onNodeWithText("Default AI summary language (all Feed Spaces)").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("auto +0.4").performScrollTo().assertIsDisplayed()
        for (secret in listOf("SecretBoard", "secret topic", "secret author")) {
            assertEquals(secret, 0, composeRule.onAllNodesWithText(secret, substring = true, ignoreCase = true).fetchSemanticsNodes().size)
        }

        // Off for all that show: the locked space's stays on, by name.
        composeRule.onNodeWithContentDescription("Auto-digest for all boards").performScrollTo().performClick()
        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 1 }
        assertTrue(server.feedTasteProfile.autoDigest)
        assertEquals(listOf("ptt:secretboard"), server.feedTasteProfile.autoDigestSources)

        // Unlocked, its board, topic and author show.
        kotlinx.coroutines.runBlocking { m.openVault("v-pin") }
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithText("All boards (3)").fetchSemanticsNodes().isNotEmpty() }
        composeRule.onNodeWithText("#secret topic").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("@secret author").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun onlyTheAllFeedsAlgorithmPageHasAndSavesTheDefaultLanguage() {
        val m = threeFeedSpaces()
        var ofSpace by mutableStateOf(true)
        show(m) { FeedAlgorithmSection(if (ofSpace) m.vault("v-a") else null) }
        val language = "Default AI summary language (all Feed Spaces)"
        for (space in listOf(true, false)) {
            composeRule.runOnIdle { ofSpace = space }
            NotesUiTestEnv.waitUntilUi(composeRule) {
                composeRule.onAllNodesWithText(language).fetchSemanticsNodes().isEmpty() == space &&
                    composeRule.onAllNodesWithText("Save algorithm preferences").fetchSemanticsNodes().isNotEmpty()
            }
            val before = server.tasteRequests.size
            composeRule.onNodeWithText("Save algorithm preferences").performScrollTo().performClick()
            NotesUiTestEnv.waitUntil { server.tasteRequests.size == before + 1 }
            assertEquals(!space, "lang" in server.tasteRequests.last())
        }
    }

    @Test
    fun feedSourcesSectionMarkSensitivePersistsToSpaceFeedSettings() {
        val vault = Vault(
            id = "v-sens-edit",
            name = "My Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("sex"))),
        )
        server.vaults.add(vault)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(vault.id) != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedSourcesSection(vault)
                        }
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Toggle sensitive for Dcard 西斯").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Toggle sensitive for Dcard 西斯")
            .performScrollTo()
            .performClick()

        NotesUiTestEnv.waitUntil {
            m.vault(vault.id)?.chat?.feed?.sensitiveSources?.contains("dcard:sex") == true
        }
        assertEquals(listOf("dcard:sex"), m.vault(vault.id)?.chat?.feed?.sensitiveSources)
    }

    @Test
    fun hiddenSpacesHavePerBoardAiSummaries() {
        val hiddenVault = Vault(
            id = "v-hidden-feed",
            name = "Hidden Feeds",
            owner_id = "u-demo",
            hidden = true,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("sex"))),
        )
        server.vaults.add(hiddenVault)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(hiddenVault.id) != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedAlgorithmSection(hiddenVault)
                        }
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Post on open").fetchSemanticsNodes().isNotEmpty()
        }
    }
}
