package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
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
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class OrganizeMoreUiTest {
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
    fun templateCreationAndCustomChatFolderSyncToBackend() {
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
                listOf(Entry(Entry.Kind.note, title = "Trip packing", content = Doc.fromText("Passport"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Trip packing").fetchSemanticsNodes().isNotEmpty()
        }

        // Open EntrySheet -> overflow menu -> save copy as template -> verify Templates list and Use it.
        composeRule.onNodeWithText("Trip packing").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry != null }
        composeRule.onNodeWithContentDescription("More options").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Save a copy as a template").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Save a copy as a template").performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.live.any { it.template && it.title == "Trip packing" } }
        val tplId = model.index.live.first { it.template && it.title == "Trip packing" }.id
        composeRule.runOnUiThread {
            model.openEntry = null
            model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo", template = true))
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Trip packing").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Trip packing").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == tplId }
        composeRule.onNodeWithText("Use it").performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.live.count { !it.template && it.title == "Trip packing" } >= 2 }

        // Navigate to Vaults -> Folders -> create a custom folder "Work".
        composeRule.runOnUiThread {
            model.openEntry = null
            model.page = Page.Vaults
        }
        composeRule.onNodeWithText("Folders").performClick()
        composeRule.onNodeWithText("New folder").performClick()
        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("Work")
        composeRule.onNodeWithText("Quick notes").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        composeRule.onNodeWithText("Spaces in it (1)").assertExists()
        composeRule.onNodeWithText("Add folder").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.chatFolders.any { it.name == "Work" }
        }
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        assertTrue(server.chatFolders.any { it.name == "Work" && "notes-u-demo" in it.vaultIds })
    }

    @Test
    fun calendarAndTimelinePagesRenderScheduledTodosCleanly() {
        model.page = Page.Vaults
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        val today = model.today
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(
                    Entry(Entry.Kind.todo, title = "Doctor appointment", content = Doc.empty, tags = emptyList(), due = today, start = today),
                    Entry(Entry.Kind.todo, title = "Paid invoice", content = Doc.empty, tags = emptyList(), due = today, start = today, done = true),
                ),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        composeRule.runOnUiThread { model.page = Page.Calendar() }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Calendar").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Calendar").assertIsDisplayed()

        composeRule.runOnUiThread { model.page = Page.Timeline() }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Timeline").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Doctor appointment").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Timeline").assertIsDisplayed()
        composeRule.onNodeWithText("Doctor appointment").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Doctor appointment: ${dev.notesapp.core.DateKey.formatDay(today)}").assertIsDisplayed()
        composeRule.onNodeWithText("Paid invoice").assertDoesNotExist()
        composeRule.onNodeWithText("Show done (1)").assertIsDisplayed().performClick()
        composeRule.onNodeWithText("Paid invoice").assertIsDisplayed()
        composeRule.onNodeWithText("Hide done (1)").assertIsDisplayed()
    }
}
