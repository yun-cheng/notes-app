package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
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
import kotlin.test.assertEquals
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

        composeRule.onNodeWithText("Add a comment").performScrollTo()
        val commentField = composeRule.onNode(
            hasSetTextAction() and androidx.compose.ui.test.hasAnyDescendant(androidx.compose.ui.test.hasText("Add a comment")),
            useUnmergedTree = true,
        )
        commentField.performTextInput("Bring dessert")
        // One that isn't sent stays in the box.
        server.failComments = true
        composeRule.onNodeWithText("Comment").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("That comment couldn't be saved.").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Bring dessert").assertExists()
        assertTrue(server.commentsByCard[cardId].isNullOrEmpty())

        server.failComments = false
        composeRule.onNodeWithText("Comment").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) {
            server.commentsByCard[cardId]?.any { it.body == "Bring dessert" } == true &&
                composeRule.onAllNodesWithText("Bring dessert").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Bring dessert").assertIsDisplayed()
    }

    @Test
    fun tagPickerAllowsEditorChipRemovalAndCreationButReadOnlyForViewer() {
        val viewerVault = Vault(id = "v-view-tags", name = "Shared Read", owner_id = "u-other", created_at = 2_000L, role = "viewer", members = 2)
        server.vaults.add(viewerVault)
        model = NotesUiTestEnv.createModel(context, server)

        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Tagged note", content = Doc.empty, tags = listOf("work"))),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val editorCardId = model.index.live.first { it.title == "Tagged note" }.id
        val workTagId = model.card(editorCardId)!!.tags.single()

        // Seed two tags and a tagged note in the viewer vault.
        server.putRecord("viewer-tag-1", viewerVault.id, """{"type":"tag","title":"reading","tags":[],"content":{"type":"doc"}}""", updatedAt = 2_100L)
        server.putRecord("viewer-tag-2", viewerVault.id, """{"type":"tag","title":"archive","tags":[],"content":{"type":"doc"}}""", updatedAt = 2_200L)
        server.putRecord(
            "viewer-tagged-card",
            viewerVault.id,
            """{"type":"note","title":"Shared note","tags":["viewer-tag-1"],"content":{"type":"doc"}}""",
            updatedAt = 2_300L,
        )
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }

        var activeCardId by mutableStateOf(editorCardId)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    TagPicker(id = activeCardId)
                }
            }
        }

        // Editor sees applied chip with Remove icon; tapping it removes the tag.
        composeRule.onNodeWithContentDescription("Remove work").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Remove work").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { workTagId !in (model.card(editorCardId)?.tags.orEmpty()) }
        composeRule.onNodeWithContentDescription("Remove work").assertDoesNotExist()

        // Editor typing a new tag sees "Make “urgent”" and clicking creates & applies it.
        composeRule.onNode(hasSetTextAction()).performTextInput("urgent")
        composeRule.onNodeWithText("Make “urgent”").assertIsDisplayed().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.card(editorCardId)?.tags.orEmpty().any { tid -> model.card(tid)?.title == "urgent" }
        }
        composeRule.onNodeWithContentDescription("Remove urgent").assertIsDisplayed()

        // Switch to viewer card: applied chip renders without Remove icon, Make is hidden, rows don't mutate.
        composeRule.runOnUiThread { activeCardId = "viewer-tagged-card" }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("reading").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Remove reading").assertDoesNotExist()
        composeRule.onNodeWithText("archive").performClick()
        composeRule.waitForIdle()
        assertEquals(listOf("viewer-tag-1"), model.card("viewer-tagged-card")?.tags)

        composeRule.onNode(hasSetTextAction()).performTextReplacement("brandnew")
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Make “brandnew”").assertDoesNotExist()
    }

    /** Opens a two-member shared space's journal through the real app frame. */
    private fun showSharedFamilyJournal() {
        val family = Vault(id = "v-family", name = "Family", owner_id = "u-demo", created_at = 2_000L, role = "owner", members = 2)
        server.vaults.add(family)
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Journal(StreamFilter(vaultId = family.id))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp")
    fun compactSharedSpaceStacksSubtitleAndMovesNotifyAndRoomInfoIntoSpaceMenu() {
        showSharedFamilyJournal()

        // Compact phone stacks presence subtitle beneath the space title and removes standalone bell/info icons from TopBar.
        val titleBounds = composeRule.onNodeWithText("Family", useUnmergedTree = true).assertIsDisplayed().getUnclippedBoundsInRoot()
        val subtitleBounds = composeRule.onNodeWithText("2 members", useUnmergedTree = true).assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(subtitleBounds.top >= titleBounds.bottom, "Expected subtitle below title, got title=$titleBounds subtitle=$subtitleBounds")
        composeRule.onAllNodes(hasContentDescription("About this space"), useUnmergedTree = true).assertCountEquals(0)
        composeRule.onAllNodes(hasContentDescription("Notifications", substring = true), useUnmergedTree = true).assertCountEquals(0)

        // Both Notifications and About this space move cleanly into the Space overflow menu.
        composeRule.onNodeWithContentDescription("More in Family").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Notifications").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("About this space").assertExists()
    }

    @Test
    @Config(qualifiers = "w900dp-h1200dp")
    fun wideSharedSpaceKeepsNotifyAndRoomInfoInTopBar() {
        showSharedFamilyJournal()

        // The wide frame has room for the bell and room info beside the title, so the space menu doesn't repeat them.
        composeRule.onNodeWithContentDescription("Notifications", substring = true).assertExists()
        composeRule.onNodeWithContentDescription("About this space").assertExists()
        composeRule.onNodeWithContentDescription("More in Family").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Translate space").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onAllNodesWithText("Notifications").assertCountEquals(0)
        composeRule.onAllNodesWithText("About this space").assertCountEquals(0)
    }
}
