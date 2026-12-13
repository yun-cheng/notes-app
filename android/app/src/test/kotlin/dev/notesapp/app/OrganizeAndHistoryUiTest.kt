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
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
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
}
