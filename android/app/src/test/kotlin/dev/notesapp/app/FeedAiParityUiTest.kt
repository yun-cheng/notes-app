package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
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
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedTasteProfile
import dev.notesapp.core.SpaceFeedItem
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.bool
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.str
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class FeedAiParityUiTest {

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private var model: AppModel? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        FeedAutoSummarizeCache.clear()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
        FeedAutoSummarizeCache.clear()
    }

    private fun makeFeedVault(
        id: String = "v-feeds-ai",
        cloudTranslate: Boolean? = null,
        encryption: kotlinx.serialization.json.JsonObject? = null,
    ): Vault =
        Vault(
            id = id,
            name = "Tech Feeds",
            owner_id = "u-demo",
            lock = if (encryption != null) "pin" else "none",
            cloud_translate = cloudTranslate,
            created_at = 2_000L,
            encryption = encryption,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("tech_job"))),
        )

    private fun makeFeedCardPayload(title: String, body: String, board: String = "Soft_Job"): String = jobj(
        "type" to j("note"),
        "title" to j(title),
        "createdAt" to j(System.currentTimeMillis() - 300_000L),
        "tags" to jarr(emptyList()),
        "content" to Doc.fromText(body),
        "feed" to CardFeedSource(
            platform = "ptt",
            pttBoard = board,
            pttPushLabel = "50",
            pttPushScore = 50,
            author = "op_dev",
            url = "https://www.ptt.cc/bbs/$board/M.1700000001.A.001.html",
        ).json,
    ).toString()

    @Test
    fun manualSummarizePostShowsSummaryLabelsCachedBadgeAndForceRefresh() {
        val vault = makeFeedVault()
        server.vaults.add(vault)
        val longBody = "A".repeat(180)
        server.putRecord("c-post-1", vault.id, makeFeedCardPayload("Kernel deep dive", longBody))
        server.feedTasteProfile = FeedTasteProfile(lang = "en", autoSummarizePosts = false)

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-post-1") != null }
        m.page = Page.FeedPost("c-post-1", vault.id)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }

        // Manual Summarize action lives in the sticky TopBar when auto-summarize is off (PR #136)
        composeRule.onNodeWithContentDescription("Summarize").assertIsDisplayed().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("AI post summary").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Concise AI summary for c-post-1.").assertIsDisplayed()
        composeRule.onNodeWithText("#Engineering").assertIsDisplayed()
        // Manual Summarize button dismissed once summary exists
        assertTrue(composeRule.onAllNodesWithContentDescription("Summarize").fetchSemanticsNodes().isEmpty())
        assertEquals(1, server.enrichRequests.size)
        assertFalse(server.enrichRequests[0]["force"]?.bool == true)

        // Tap Refresh -> sends force=true and renders regenerated summary
        composeRule.onNodeWithContentDescription("Refresh post summary").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Fresh regenerated post summary for c-post-1.").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(2, server.enrichRequests.size)
        assertTrue(server.enrichRequests[1]["force"]?.bool == true)
    }

    @Test
    fun autoSummarizePostOnOpenMatchesBoardAndFailsClosedOnNoAiOrViewOnly() {
        val vault = makeFeedVault()
        val noAiVault = makeFeedVault(id = "v-no-ai", cloudTranslate = false)
        server.vaults.addAll(listOf(vault, noAiVault))
        val longBody = "Detailed engineering architecture breakdown ".repeat(6)
        server.putRecord("c-auto-1", vault.id, makeFeedCardPayload("Auto Post", longBody, board = "Soft_Job"))
        server.putRecord("c-noai-1", noAiVault.id, makeFeedCardPayload("No AI Post", longBody, board = "Soft_Job"))
        server.feedTasteProfile = FeedTasteProfile(
            lang = "en",
            autoSummarizePosts = true,
            autoSummarizePostSources = listOf("ptt:soft_job"),
        )

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-auto-1") != null && m.card("c-noai-1") != null }

        // First open no-AI space -> fail closed (0 enrich calls, no Summarize post button)
        m.page = Page.FeedPost("c-noai-1", noAiVault.id)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
        assertTrue(composeRule.onAllNodesWithText("Summarize post").fetchSemanticsNodes().isEmpty())
        assertTrue(server.enrichRequests.isEmpty())

        // Now open matching Cloud AI space -> auto-summarizes on open!
        m.page = Page.FeedPost("c-auto-1", vault.id)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Concise AI summary for c-auto-1.").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(1, server.enrichRequests.size)

        // Switching to viewOnly hides summary immediately
        m.viewOnly = true
        composeRule.waitForIdle()
        assertTrue(composeRule.onAllNodesWithText("AI post summary").fetchSemanticsNodes().isEmpty())
    }

    @Test
    fun feedSourcesPerBoardOnOpenTogglesSaveAndRollbackOnFailure() {
        val vault = makeFeedVault()
        server.vaults.add(vault)
        server.feedsByVault[vault.id] = mutableListOf(
            SpaceFeedItem(
                id = "f-ptt-1",
                vaultId = vault.id,
                kind = "rss",
                platform = "ptt",
                url = "https://www.ptt.cc/bbs/Soft_Job/index.html",
                title = "PTT Soft_Job",
            ),
        )
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = false, autoSummarizeComments = false)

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

        // Wait for Per-board AI summary toggles to load (both PTT Soft_Job and Dcard 科技業 from dcardBoards)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Post on open").fetchSemanticsNodes().size >= 2
        }

        // Toggle Post summary ON for PTT Soft_Job -> persists via PUT /api/feeds/taste
        composeRule.onNodeWithContentDescription("Auto-summarize post on open for PTT Soft_Job")
            .performScrollTo()
            .performClick()
        NotesUiTestEnv.waitUntil {
            server.tasteRequests.size == 1 &&
                FeedAutoSummarizeCache.peekPrefs(m.accountId)?.autoSummarizePosts == true
        }
        assertEquals(true, server.feedTasteProfile.autoSummarizePosts)
        assertEquals(listOf("ptt:soft_job"), server.feedTasteProfile.autoSummarizePostSources)
        assertTrue(FeedAutoSummarizeCache.peekPrefs(m.accountId)?.autoSummarizePosts == true)

        // Next taste save fails -> optimistic state rolls back cleanly without corrupting confirmed server state
        server.failNextTasteSave = true
        composeRule.onNodeWithContentDescription("Auto-summarize comments on open for Dcard 科技業")
            .performScrollTo()
            .performClick()
        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 2 }
        composeRule.waitForIdle()
        assertFalse(server.feedTasteProfile.autoSummarizeComments)
        assertFalse(FeedAutoSummarizeCache.peekPrefs(m.accountId)?.autoSummarizeComments == true)
    }

    @Test
    fun switchesFlippedJustBeforeLeavingAreAllSaved() {
        val vault = makeFeedVault()
        server.vaults.add(vault)
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = false, autoSummarizeComments = false)
        val gate = java.util.concurrent.CountDownLatch(1)
        server.tasteGate = gate
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(vault.id) != null }
        var open by mutableStateOf(true)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column { if (open) FormScrollColumn { FeedSourcesSection(vault) } }
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithText("Post on open").fetchSemanticsNodes().isNotEmpty() }

        // The second waits for the first, which is still on its way.
        for (what in listOf("post", "comments")) {
            composeRule.onNodeWithContentDescription("Auto-summarize $what on open for Dcard 科技業").performScrollTo().performClick()
        }
        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 1 }
        open = false
        composeRule.waitForIdle()
        gate.countDown()

        NotesUiTestEnv.waitUntil { server.feedTasteProfile.autoSummarizePosts && server.feedTasteProfile.autoSummarizeComments }
    }

    @Test
    fun feedAlgorithmSectionShowsAutoSummarizePostToggleAndSavesPreferences() {
        val vault = makeFeedVault()
        server.vaults.add(vault)
        server.feedsByVault[vault.id] = mutableListOf(
            SpaceFeedItem(
                id = "f-ptt-2",
                vaultId = vault.id,
                kind = "rss",
                platform = "ptt",
                url = "https://www.ptt.cc/bbs/Stock/index.html",
                title = "PTT Stock",
            ),
        )
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = false, autoSummarizeComments = false)

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(vault.id) != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedAlgorithmSection(vault)
                        }
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Per-board AI summaries (this space)").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Auto-summarize post on open for PTT Stock").performScrollTo().performClick()

        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 1 }
        assertTrue(server.feedTasteProfile.autoSummarizePosts)
        assertEquals(listOf("ptt:stock"), server.feedTasteProfile.autoSummarizePostSources)
    }

    @Test
    fun draftsDetachFlushesDebouncedWriteBeforeClearingCache() {
        Drafts.init(context)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        Drafts.start(m, m.accountId)
        Drafts.set("journal", "vault-u-demo", j("unsaved-within-500ms"))
        // Detach immediately (within the 500ms debounce window) -> must flush to SharedPreferences!
        Drafts.detach()
        Drafts.start(m, m.accountId)
        assertEquals("unsaved-within-500ms", Drafts.get("journal", "vault-u-demo")?.str)
    }

    @Test
    fun feedAutoSummarizeCacheEvictsLockedVaultAndClearsOnSessionReset() {
        val aiItem = dev.notesapp.core.FeedCardAi(cardId = "c-priv", vaultId = "v-priv", lang = "en", summary = "Private summary")
        val openItem = dev.notesapp.core.FeedCardAi(cardId = "c-open", vaultId = "v-open", lang = "en", summary = "Open summary")
        FeedAutoSummarizeCache.putCachedCardAiBatch("u-demo", listOf(aiItem, openItem))
        assertNotNull(FeedAutoSummarizeCache.getCachedCardAi("u-demo", "c-priv", "en"))

        FeedAutoSummarizeCache.evictVaults("u-demo", setOf("v-priv"))
        assertNull(FeedAutoSummarizeCache.getCachedCardAi("u-demo", "c-priv", "en"))
        assertNotNull(FeedAutoSummarizeCache.getCachedCardAi("u-demo", "c-open", "en"))

        FeedAutoSummarizeCache.clear("u-demo")
        assertNull(FeedAutoSummarizeCache.getCachedCardAi("u-demo", "c-open", "en"))
    }

    @Test
    fun turningOffDcardBoardFromAllBoardsExcludesPushBridgeAndPreservesOtherSpaces() {
        val vaultA = makeFeedVault(id = "v-feeds-a")
        val vaultB = Vault(
            id = "v-feeds-b",
            name = "Finance Feeds",
            owner_id = "u-demo",
            created_at = 3_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("stock"))),
        )
        server.vaults.addAll(listOf(vaultA, vaultB))
        server.feedsByVault[vaultA.id] = mutableListOf(
            SpaceFeedItem(
                id = "f-dcard-push",
                vaultId = vaultA.id,
                kind = "push",
                platform = "dcard",
                url = null,
                title = "Dcard browser push",
            ),
            SpaceFeedItem(
                id = "f-ptt-a",
                vaultId = vaultA.id,
                kind = "rss",
                platform = "ptt",
                url = "https://www.ptt.cc/bbs/Soft_Job/index.html",
                title = "PTT Soft_Job",
            ),
        )
        // Start in "All boards" mode: autoSummarizePosts = true, autoSummarizePostSources = []
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = true, autoSummarizePostSources = emptyList())

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.vault(vaultA.id) != null && m.vault(vaultB.id) != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedSourcesSection(vaultA)
                        }
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithContentDescription("Auto-summarize post on open for Dcard 科技業")
                .fetchSemanticsNodes().isNotEmpty()
        }
        // Dcard push bridge row should NOT show a duplicate bare "dcard" toggle when dcardBoards is non-empty
        assertTrue(
            composeRule.onAllNodesWithContentDescription("Auto-summarize post on open for Dcard browser push")
                .fetchSemanticsNodes().isEmpty(),
        )

        // Turn OFF Dcard 科技業 -> must NOT include bare "dcard" and MUST preserve vaultB's "dcard:stock" + "ptt:soft_job"
        composeRule.onNodeWithContentDescription("Auto-summarize post on open for Dcard 科技業")
            .performScrollTo()
            .performClick()
        NotesUiTestEnv.waitUntil { server.tasteRequests.size == 1 }
        assertTrue(server.feedTasteProfile.autoSummarizePosts)
        val saved = server.feedTasteProfile.autoSummarizePostSources
        assertFalse("dcard" in saved)
        assertFalse("dcard:tech_job" in saved)
        assertTrue("ptt:soft_job" in saved)
        assertTrue("dcard:stock" in saved)
    }

    @Test
    fun feedAlgorithmSectionDoesNotLeakHiddenOrNoAiSpaceBoardsIntoChips() {
        val vault = makeFeedVault(id = "v-open")
        val secretHidden = Vault(
            id = "v-hidden",
            name = "Secret Hidden",
            owner_id = "u-demo",
            hidden = true,
            created_at = 3_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("sex"))),
        )
        val noAi = makeFeedVault(id = "v-noai-2", cloudTranslate = false).copy(
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, dcardBoards = listOf("marvel"))),
        )
        server.vaults.addAll(listOf(vault, secretHidden, noAi))
        server.putRecord("c-hid", secretHidden.id, makeFeedCardPayload("Hidden post", "Secret", board = "SecretBoard"))
        server.putRecord("c-noai", noAi.id, makeFeedCardPayload("NoAI post", "Body", board = "NoAiBoard"))
        server.feedTasteProfile = FeedTasteProfile(autoSummarizePosts = true)

        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-hid") != null && m.card("c-noai") != null }

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides m) {
                    androidx.compose.foundation.layout.Column {
                        FormScrollColumn {
                            FeedAlgorithmSection(vault)
                        }
                    }
                }
            }
        }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Per-board AI summaries (this space)").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(composeRule.onAllNodesWithText("PTT SecretBoard", substring = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("PTT NoAiBoard", substring = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("西斯", substring = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("靈異", substring = true).fetchSemanticsNodes().isEmpty())
    }
}
