package dev.notesapp.app

import android.app.Application
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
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
import androidx.compose.ui.semantics.SemanticsActions
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.StreamFilter
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class JournalFlowUiTest {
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
    fun composeTodoSyncsToServerSearchesAndRestoresFromTrashUi() {
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // Type a todo in JournalBox and save it.
        composeRule.onNode(hasSetTextAction()).performTextInput("[] Buy oat milk #errands")
        composeRule.onNodeWithContentDescription("Save").performClick()

        // Todo appears in the Journal stream and syncs to the backend.
        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.todos.any { it.title == "Buy oat milk" } }
        composeRule.onNodeWithText("Buy oat milk").assertIsDisplayed()
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        assertTrue(server.records.values.any { "Buy oat milk" in it.payload })

        // Verify SearchPage finds the newly created todo.
        val created = model.index.todos.first { it.title == "Buy oat milk" }
        composeRule.runOnUiThread { model.page = Page.Search }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.readySearch != null }
        composeRule.onNode(hasSetTextAction()).performTextInput("oat")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Buy oat milk").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Buy oat milk").assertIsDisplayed()

        // Move to trash via AppModel, then select and click Restore inside TrashPage UI.
        composeRule.runOnUiThread {
            model.trash(listOf(created.id))
            model.page = Page.Trash()
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.trash.any { it.id == created.id } }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Buy oat milk").assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        composeRule.onNodeWithText("Restore").assertIsDisplayed().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) { model.index.live.any { it.id == created.id } }
        assertFalse(model.card(created.id)!!.deleted)
    }

    @Test
    fun settingsPrivacyPageCopyAddressUsesSystemClipboardWithoutCrash() {
        model.page = Page.Settings
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    SettingsPage(openDrawer = {})
                }
            }
        }

        composeRule.onNodeWithText("Privacy and security").performScrollTo().performClick()
        composeRule.onNodeWithText("AI apps").performScrollTo().performClick()
        composeRule.onNodeWithText("Copy address").performScrollTo().assertIsDisplayed().performClick()

        val cm = context.getSystemService(ClipboardManager::class.java)
        val clip = assertNotNull(cm?.primaryClip)
        assertEquals(model.api.mcpUrl, clip.getItemAt(0).text.toString())
    }
}
