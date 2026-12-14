package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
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
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VersionResponse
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
class OrganizeAndHistoryUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
        model = NotesUiTestEnv.createModel(context, server)
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun vaultsPageCreatesSpaceAndRenamesItToBackend() {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    VaultsPage(openDrawer = {})
                }
            }
        }

        // Open Spaces list from VaultsPage -> NewSpacePage -> create a space.
        composeRule.onNodeWithText("Spaces").assertIsDisplayed().performClick()
        composeRule.onNodeWithText("New space").assertIsDisplayed().performClick()
        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("Field notes")
        composeRule.onNodeWithText("Create space").performScrollTo().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.vaults.any { it.name == "Field notes" } && server.vaults.any { it.name == "Field notes" }
        }
        val created = model.vaults.first { it.name == "Field notes" }

        // Open the newly created space settings from SpacesListPage and rename it.
        composeRule.onNodeWithText("Field notes").performScrollTo().assertIsDisplayed().performClick()
        composeRule.onNodeWithText("Rename").performScrollTo().performClick()
        composeRule.onAllNodes(hasSetTextAction())[0].performTextReplacement("Studio notes")
        composeRule.onNodeWithText("Save").performScrollTo().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.vault(created.id)?.name == "Studio notes"
        }
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        assertTrue(server.vaults.any { it.id == created.id && it.name == "Studio notes" })
    }

    @Test
    fun todoCheckboxTogglesDoneAndHistoryPageUndoesChange() {
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.todo, title = "Ship release", content = Doc.empty, tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val createdId = model.index.todos.first { it.title == "Ship release" }.id
        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.todos.any { it.id == createdId } }

        // Toggle the todo checkbox from the Journal UI.
        composeRule.onNodeWithText("Ship release").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Not done").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(createdId)?.isDone == true }
        composeRule.onNodeWithContentDescription("Done").assertIsDisplayed()

        // Navigate to HistoryPage via AppModel, confirm the change is listed, and Undo via the History top bar button.
        composeRule.runOnUiThread { model.page = Page.History() }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Ship release").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Undo").performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(createdId)?.isDone == false }
        assertEquals(SyncEngine.State.idle, model.syncStatus.state)
        assertFalse(model.card(createdId)!!.isDone)
    }

    @Test
    fun entryHistoryAutoSelectsNewestDiffsAndRestoresForEditorOnly() {
        fun noteVersion(id: Long, at: Long, author: String, title: String, body: String) = VersionResponse(
            id = id,
            started_at = at,
            saved_at = at,
            author = author,
            payload = """{"type":"note","title":"$title","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"$body"}]}]}}""",
        )

        val viewerVault = Vault(id = "v-readonly", name = "Read only", owner_id = "u-other", created_at = 2_000L, role = "viewer", members = 2)
        NotesUiTestEnv.tearDown(model, server)
        server = FakeNotesHttpServer().apply { vaults.add(viewerVault) }
        model = NotesUiTestEnv.createModel(context, server)

        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Release notes", content = Doc.fromText("Current body"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val editableId = model.index.live.first { it.title == "Release notes" }.id
        server.versionsByCard[editableId] = java.util.concurrent.CopyOnWriteArrayList(
            listOf(
                noteVersion(1L, 1_000L, "Author One", "Release notes", "First draft line"),
                noteVersion(2L, 2_000L, "Author Two", "Release notes", "Second draft line"),
                noteVersion(3L, 3_000L, "Author Three", "Release notes", "Latest draft line"),
            ),
        )

        // Also seed a viewer-only card to verify Restore is hidden for viewers.
        server.seq = 1L
        server.records["viewer-hist-card"] = CardRecord(
            id = "viewer-hist-card",
            vault_id = viewerVault.id,
            updated_at = 3_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Shared doc","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Viewer body"}]}]}}""",
        )
        server.versionsByCard["viewer-hist-card"] = java.util.concurrent.CopyOnWriteArrayList(
            listOf(noteVersion(10L, 1_000L, "Owner", "Shared doc", "Viewer body")),
        )
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }

        var activeCardId by mutableStateOf(editableId)
        var dismissed = false
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    EntryHistory(id = activeCardId, dismiss = { dismissed = true })
                }
            }
        }

        // Auto-selects newest (v3) in Changes diff view against v2.
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Changes").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Latest draft line").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Second draft line").assertIsDisplayed()
        composeRule.onNodeWithText("Latest draft line").assertIsDisplayed()
        composeRule.onNodeWithText("Restore this version").assertIsDisplayed()

        // Switch to Full text tab: old diff line disappears, full text remains.
        composeRule.onNodeWithText("Full text").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Second draft line").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Latest draft line").assertIsDisplayed()

        // Select oldest version (v1): shows "First version" badge.
        composeRule.onNodeWithText("Author One").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("First version").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("First draft line").fetchSemanticsNodes().isNotEmpty()
        }

        // Restore v1 as editor: updates card and invokes dismiss().
        composeRule.onNodeWithText("Restore this version").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            dismissed && model.card(editableId)?.content?.let { Doc.previewLines(it).contains("First draft line") } == true
        }
        assertTrue(dismissed)

        // Add a failing newest version (v11) on the viewer card and verify the error state.
        server.versionsByCard["viewer-hist-card"]!!.add(
            VersionResponse(
                id = 11L,
                started_at = 2_000L,
                saved_at = 2_000L,
                author = "Broken",
                payload = "{}",
            ),
        )
        server.failedVersionIds.add(11L)
        composeRule.runOnUiThread { activeCardId = "viewer-hist-card" }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Couldn't load this version.").fetchSemanticsNodes().isNotEmpty()
        }

        // Selecting the valid v10 on viewer card loads content, shows "First version", and hides "Restore this version".
        composeRule.onNodeWithText("Owner").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Viewer body").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("First version").assertIsDisplayed()
        composeRule.onNodeWithText("Restore this version").assertDoesNotExist()
    }
}
