package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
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
import kotlin.test.assertTrue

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

    @Test
    fun viewOnlyIndicatorHidesAtRestAndTogglesViaSpaceMenu() {
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Hidden at rest when viewOnly is off.
        composeRule.onNodeWithContentDescription("Turn off view only").assertDoesNotExist()

        // Enable View only from the space overflow menu -> active indicator appears in header.
        composeRule.onNodeWithContentDescription("More in Quick notes").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("View only").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("View only").performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        assertTrue(model.viewOnly)
        composeRule.onNodeWithContentDescription("Turn off view only").assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        assertFalse(model.viewOnly)
        composeRule.onNodeWithContentDescription("Turn off view only").assertDoesNotExist()
    }

    @Test
    fun boardDoneColumnPaginatesAtTwentyAndResetsOnFilterChange() {
        val entries = (1..25).map { i ->
            Entry(Entry.Kind.todo, title = "Completed task $i", content = Doc.empty, tags = emptyList(), done = true)
        }
        NotesUiTestEnv.awaitMainIdle {
            model.save(entries, SaveOptions(vaultId = "notes-u-demo"))
            model.refresh()
        }
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo", board = Board.STATE))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Done column starts capped at 20 with "Show 5 more" at index 20.
        composeRule.onNodeWithTag("board-column-done").performScrollToIndex(20)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Show 5 more").assertExists().performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Show 5 more").assertDoesNotExist()

        // Changing filter resets pagination back to 20.
        composeRule.runOnUiThread {
            model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo", type = StreamFilter.EntryType.todo, board = Board.STATE))
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("board-column-done").performScrollToIndex(20)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Show 5 more").assertExists()
    }

    /**
     * Shows the menu for a fresh entry, with [compact] standing in for the frame's choice. `Root` provides it from the
     * window width, but a right-click on a journal bubble doesn't open the menu under Robolectric, so it's set here.
     */
    private fun showEntryMenu(title: String, compact: Boolean) {
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = title, content = Doc.fromText("Hello world"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val card = model.index.live.first { it.title == title }
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model, LocalCompactLayout provides compact) {
                    EntryMenu(card = card, open = true, onDismiss = {}, onRevealHidden = {}, onPick = {})
                }
            }
        }
        composeRule.waitForIdle()
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp")
    fun entryMenuUsesBottomSheetOnCompactPhoneAndNavigatesMoreSubmenu() {
        showEntryMenu("Menu sample", compact = true)

        // The phone frame shows the entry menu in a bottom sheet (a dialog), never a popup that can flip over the TopBar.
        composeRule.onNode(isDialog()).assertExists()
        composeRule.onNodeWithText("Edit").assertExists()
        composeRule.onNodeWithText("More…").performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()

        // The More submenu swaps the top-level items for its own, under a back header.
        composeRule.onNodeWithText("Edit").assertDoesNotExist()
        composeRule.onNodeWithText("Copy link").assertExists()
        composeRule.onNodeWithText("View only").assertExists()
        composeRule.onNode(hasContentDescription("Back") and hasText("More")).performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Edit").assertExists()
    }

    @Test
    @Config(qualifiers = "w900dp-h1200dp")
    fun entryMenuUsesDropdownInWideFrame() {
        showEntryMenu("Wide menu sample", compact = false)

        // The wide frame keeps the anchored dropdown: no bottom-sheet dialog.
        composeRule.onAllNodes(isDialog()).assertCountEquals(0)
        composeRule.onNodeWithText("Edit").assertExists()
        composeRule.onNodeWithText("More…").performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Copy link").assertExists()
        composeRule.onAllNodes(isDialog()).assertCountEquals(0)
    }
}
