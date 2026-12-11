package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Board
import dev.notesapp.core.DateKey
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.Repeat
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class EntryAndFilterUiTest {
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
    fun entrySheetEditsTitleSavesToModelAndReflectsInJournal() {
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
                listOf(Entry(Entry.Kind.note, title = "Draft note", content = Doc.fromText("Body line"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Draft note" }.id
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Draft note").fetchSemanticsNodes().isNotEmpty()
        }

        // Open EntrySheet via bubble click, rename title in TitleField, and tap the top scrim to close & save.
        composeRule.onNodeWithText("Draft note").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.openEntry == cardId }
        composeRule.onNode(hasSetTextAction() and androidx.compose.ui.test.hasText("Draft note"))
            .performTextReplacement("Polished title")
        composeRule.onNode(isDialog()).performTouchInput { click(Offset(10f, 10f)) }

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.openEntry == null && model.card(cardId)?.title == "Polished title"
        }
        composeRule.onNodeWithText("Polished title").assertIsDisplayed()
    }

    @Test
    fun filterRowNarrowsTodosAndBoardLayoutShowsRepeatingAdvance() {
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo"))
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
                listOf(Entry(Entry.Kind.note, title = "Session summary", content = Doc.empty, tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.save(
                listOf(Entry(Entry.Kind.todo, title = "Weekly review", content = Doc.empty, tags = emptyList(), due = today, repeat = Repeat(Repeat.Unit.week, 1))),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val todoId = model.index.todos.first { it.title == "Weekly review" }.id
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Weekly review").fetchSemanticsNodes().isNotEmpty()
        }

        // Filter to Todos via FilterRow -> "Session summary" disappears while "Weekly review" remains.
        composeRule.onNodeWithText("Type").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Todos").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Todos").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Session summary").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Weekly review").assertIsDisplayed()
        composeRule.onNodeWithText("Session summary").assertDoesNotExist()

        // Switch Journal to Board layout -> renders Open/Waiting/Done columns, and ticking repeats +7 days.
        composeRule.runOnUiThread {
            model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo", board = Board.STATE))
        }
        composeRule.onNodeWithText("Open").assertIsDisplayed()
        composeRule.onNodeWithText("Weekly review").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Not done").performSemanticsAction(SemanticsActions.OnClick)

        NotesUiTestEnv.waitUntilUi(composeRule) { model.card(todoId)?.due == DateKey.adding(7, today) }
        assertFalse(model.card(todoId)!!.isDone)
        assertEquals(DateKey.adding(7, today), model.card(todoId)!!.due)
    }
}
