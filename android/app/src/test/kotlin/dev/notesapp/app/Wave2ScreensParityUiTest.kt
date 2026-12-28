package dev.notesapp.app

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.CardRecord
import dev.notesapp.core.Doc
import dev.notesapp.core.LockedDisplay
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class Wave2ScreensParityUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private lateinit var disguisedVault: Vault

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
        disguisedVault = Vault(
            id = "v-disguised-test",
            name = "Private journal",
            owner_id = server.account.id,
            lock = "pin",
            pin = VaultPin.hash("1234"),
            locked_display = LockedDisplay(
                style = "disguise",
                name = "Reading list",
                icon = "📚",
                preview = "3 articles saved",
            ),
            created_at = 2_050L,
        )
        server.vaults.add(disguisedVault)
        server.seq = 1L
        server.records["disguised-card-1"] = CardRecord(
            id = "disguised-card-1",
            vault_id = disguisedVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Secret reflection","tags":[],"content":{"type":"doc"}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun disguisedLockedSpaceUsesCoverIdentityWithoutLeakingRealNameOrLockBanner() {
        model.page = Page.Journal(StreamFilter(vaultId = disguisedVault.id))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Disguised cover name shows; real name, lock banner, and secret entry stay completely hidden.
        composeRule.onNodeWithText("Reading list").assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithText("Private journal", substring = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("PIN protected").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("Secret reflection").fetchSemanticsNodes().isEmpty())
        composeRule.onNode(hasSetTextAction()).assertIsDisplayed()

        // Unlocking with the PIN reveals the real space name and entry.
        composeRule.onNode(hasSetTextAction()).performTextInput("1234")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            disguisedVault.id !in model.lockedVaults &&
                composeRule.onAllNodesWithText("Secret reflection").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Private journal").assertIsDisplayed()
        composeRule.onNodeWithText("Secret reflection").assertIsDisplayed()
    }

    @Test
    fun spaceSettingsSectionsRenderDirectlyWhenOpenedByInitialSection() {
        val personalId = "vault-${server.account.id}"
        model.page = Page.SpaceSettings(personalId, SpaceSettingsSection.General)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Personal · General").assertIsDisplayed()
        composeRule.onNodeWithText("Rename").assertIsDisplayed()

        composeRule.runOnIdle { model.page = Page.SpaceSettings(personalId, SpaceSettingsSection.People) }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Share with someone").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Personal · People & sharing").assertIsDisplayed()
        composeRule.onNodeWithText("Demo User (you)").assertIsDisplayed()
        composeRule.onNodeWithText("Share with someone").assertIsDisplayed()

        composeRule.runOnIdle { model.page = Page.SpaceSettings(personalId, SpaceSettingsSection.Privacy) }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Personal · Privacy & AI").assertIsDisplayed()
        composeRule.onNodeWithText("Cloud translation").assertIsDisplayed()

        composeRule.runOnIdle { model.page = Page.SpaceSettings(personalId, SpaceSettingsSection.Preferences) }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Personal · Just for you").assertIsDisplayed()
        composeRule.onNodeWithText("Add location to new entries").assertIsDisplayed()
    }

    @Test
    fun commandPaletteHidesSidebarToggleOnPhoneAndMasksDisguisedSpace() {
        model.page = Page.Journal(StreamFilter(vaultId = "vault-${server.account.id}"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Pause auto-advance around Dialog with focused BasicTextField so cursor ticks never stall waitForIdle.
        composeRule.mainClock.autoAdvance = false
        try {
            composeRule.runOnUiThread { model.commandPaletteOpen = true }
            val newNote = composeRule.onNode(hasText("New note") and hasAnyAncestor(isDialog()))
            // Usually six frames; a busy machine can take more to show the dialog's window.
            for (frame in 1..60) {
                composeRule.mainClock.advanceTimeBy(64L)
                Shadows.shadowOf(Looper.getMainLooper()).idle()
                if (frame >= 6 && newNote.isDisplayed()) break
            }

            newNote.assertIsDisplayed()

            // Filter explicitly for "sidebar" so a regression would place "Hide sidebar" at index 0 inside the LazyColumn viewport.
            val input = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(isDialog()), useUnmergedTree = true)
            input.performTextInput("sidebar")
            repeat(6) {
                composeRule.mainClock.advanceTimeBy(64L)
                Shadows.shadowOf(Looper.getMainLooper()).idle()
            }
            assertTrue(
                "Phone Command Palette must hide the tablet-only Hide sidebar command",
                composeRule.onAllNodes(hasText("Hide sidebar") and hasAnyAncestor(isDialog()), useUnmergedTree = true)
                    .fetchSemanticsNodes()
                    .isEmpty(),
            )
            input.performTextClearance()

            // Filtering by disguised cover name finds it; filtering by real name does not leak it.
            input.performTextInput("Reading list")
            repeat(6) {
                composeRule.mainClock.advanceTimeBy(64L)
                Shadows.shadowOf(Looper.getMainLooper()).idle()
            }
            assertTrue(
                "Command Palette must list the disguised cover name",
                composeRule.onAllNodes(hasText("Reading list") and hasAnyAncestor(isDialog()), useUnmergedTree = true)
                    .fetchSemanticsNodes()
                    .size >= 2,
            )
            assertTrue(
                "Command Palette must not leak disguised space real name",
                composeRule.onAllNodesWithText("Private journal", substring = true).fetchSemanticsNodes().isEmpty(),
            )

            // Querying the hidden real name must NOT match the disguised space either.
            input.performTextClearance()
            input.performTextInput("Private journal")
            repeat(6) {
                composeRule.mainClock.advanceTimeBy(64L)
                Shadows.shadowOf(Looper.getMainLooper()).idle()
            }
            assertTrue(
                "Querying the real name of a locked disguised space must not surface its disguised entry",
                composeRule.onAllNodes(hasText("Reading list") and hasAnyAncestor(isDialog()), useUnmergedTree = true)
                    .fetchSemanticsNodes()
                    .isEmpty(),
            )

            composeRule.runOnUiThread { model.commandPaletteOpen = false }
            repeat(2) {
                composeRule.mainClock.advanceTimeBy(64L)
                Shadows.shadowOf(Looper.getMainLooper()).idle()
            }
        } finally {
            composeRule.mainClock.autoAdvance = true
        }
    }

    @Test
    fun feedAllHubShowsFeedsHeaderAndPostsWithoutComposerOrSpaceMenu() {
        val feedVault = Vault(
            id = "v-wave2-feeds",
            name = "Taiwan Feeds",
            owner_id = server.account.id,
            created_at = 2_100L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val now = System.currentTimeMillis()
        server.putRecord(
            "feed-wave2-post-1",
            feedVault.id,
            jobj(
                "type" to j("note"),
                "title" to j("Unified Feeds Hub Verification Post"),
                "createdAt" to j(now - 5 * 60_000L),
                "tags" to jarr(emptyList()),
                "content" to Doc.fromText("Cross-space feed verification content."),
                "feed" to CardFeedSource(
                    platform = "ptt",
                    pttBoard = "Soft_Job",
                    author = "sysdev",
                    url = "https://www.ptt.cc/bbs/Soft_Job/M.1766009099.A.W02.html",
                    pttPushLabel = "爆",
                    pttPushScore = 100,
                ).json,
            ).toString(),
        )
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        model.clearReadFeedIds()
        model.page = Page.Journal(StreamFilter(feeds = true, sort = StreamFilter.Sort.Newest))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Unified Feeds Hub Verification Post").fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithText("Feeds").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Refresh feed").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Feed settings").assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithContentDescription("Add").fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithContentDescription("More in Taiwan Feeds").fetchSemanticsNodes().isEmpty())
    }
}
