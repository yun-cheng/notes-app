package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SharingAndRolesUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun viewerSharedSpaceAndAdminOnlyRoomEnforceReadOnlyAndPostRules() {
        val viewerVault = Vault(id = "v-bookclub", name = "Book club", owner_id = "u-other", created_at = 2_000L, role = "viewer", members = 2)
        val announcements = Vault(
            id = "v-news",
            name = "Announcements",
            owner_id = "u-other",
            created_at = 3_000L,
            role = "editor",
            members = 3,
            chat = VaultChatSettings(onlyAdminsPost = true),
        )
        server.vaults.addAll(listOf(viewerVault, announcements))
        model = NotesUiTestEnv.createModel(context, server)
        assertFalse(model.vault(announcements.id)!!.canPost)

        model.page = Page.Journal(StreamFilter(vaultId = viewerVault.id))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Sync viewer card after first Compose layout so LazyColumn has already completed initial positioning.
        server.seq = 1L
        server.records["viewer-card"] = CardRecord(
            id = "viewer-card",
            vault_id = viewerVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Reading list","tags":[],"content":{"type":"doc"}}""",
        )
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }

        val viewerCard = model.card("viewer-card")!!
        assertFalse(model.canWrite(viewerCard))
        assertFalse(model.canEdit(viewerCard))
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Reading list").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Reading list").assertIsDisplayed()
        // Compose box is hidden in read-only/viewer vaults.
        assertTrue(composeRule.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isEmpty())
    }

    @Test
    fun commentsCanBePostedInsideEntrySheetOnSharedSpaceCard() {
        val sharedVault = Vault(id = "v-family", name = "Family", owner_id = server.account.id, created_at = 2_000L, members = 2)
        server.vaults.add(sharedVault)
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Journal(StreamFilter(vaultId = sharedVault.id))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Create and sync card so seq > 0 (CommentsSection shows for synced cards in shared spaces).
        composeRule.onNode(hasSetTextAction()).performTextInput("Dinner plan")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Dinner plan").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(androidx.compose.ui.test.hasContentDescription("Save")).performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.live.any { it.displayTitle == "Dinner plan" } }
        val cardId = model.index.live.first { it.displayTitle == "Dinner plan" }.id
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }

        composeRule.onNodeWithText("Dinner plan").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.openEntry == cardId &&
                composeRule.onAllNodesWithText("Comments").fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithText("Write a comment").performScrollTo()
        val commentField = composeRule.onNode(
            hasSetTextAction() and androidx.compose.ui.test.hasAnyDescendant(androidx.compose.ui.test.hasText("Write a comment")),
            useUnmergedTree = true,
        )
        commentField.performTextInput("Bring dessert")
        composeRule.onNodeWithText("Send").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) {
            server.commentsByCard[cardId]?.any { it.body == "Bring dessert" } == true &&
                composeRule.onAllNodesWithText("Bring dessert").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Bring dessert").assertIsDisplayed()
    }
}
