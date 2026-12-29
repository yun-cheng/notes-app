package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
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
import dev.notesapp.core.ChatFolder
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
import java.util.concurrent.CopyOnWriteArrayList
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
    }

    @After
    fun tearDown() {
        if (::model.isInitialized) NotesUiTestEnv.tearDown(model, server) else server.close()
    }

    /** Signs the model in once the fake server holds every vault the test needs. */
    private fun startModel(vararg extraVaults: Vault) {
        server.vaults.addAll(extraVaults)
        model = NotesUiTestEnv.createModel(context, server)
    }

    private fun noteVersion(id: Long, at: Long, author: String, title: String, body: String) = VersionResponse(
        id = id,
        started_at = at,
        saved_at = at,
        author = author,
        payload = notePayload(title, body),
    )

    private fun notePayload(title: String, body: String) =
        """{"type":"note","title":"$title","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"$body"}]}]}}"""

    private fun showEntryHistory(cardId: String, onDismiss: () -> Unit = {}) {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    EntryHistory(id = cardId, dismiss = onDismiss)
                }
            }
        }
    }

    @Test
    fun vaultsPageCreatesSpaceAndRenamesItToBackend() {
        startModel()
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    VaultsPage(openDrawer = {})
                }
            }
        }

        // VaultsPage lands directly on Spaces -> NewSpacePage -> create a space.
        composeRule.onNodeWithText("New space").assertIsDisplayed().performClick()
        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("Field notes")
        composeRule.onNodeWithText("Create space").performScrollTo().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.vaults.any { it.name == "Field notes" } && server.vaults.any { it.name == "Field notes" }
        }
        val created = model.vaults.first { it.name == "Field notes" }

        // Open the newly created space settings from VaultsPage's Spaces tab and rename it.
        composeRule.onNodeWithText("Field notes").performScrollTo().assertIsDisplayed().performClick()
        composeRule.onNodeWithText("General").performScrollTo().performClick()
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
    fun aSpaceToSaveToIsFoundByFolderAndByName() {
        startModel()
        composeRule.runOnIdle { model.saveChatFolders(listOf(ChatFolder("f-eng", "Engineering", listOf("s1", "s2")))) }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.chatFolders.isNotEmpty() }
        val spaces = (1..9).map { Vault("s$it", "Space $it", "u1", created_at = it.toLong(), members = if (it == 2) 3 else 1, pinned_at = if (it == 2) 5 else null) }
        var saved: String? = null
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    ForwardSpaceDialog(cards = emptyList(), destinations = spaces, onDismiss = {}, titleOverride = "Save to Space") { saved = it.id }
                }
            }
        }
        composeRule.onNodeWithText("Pinned · Shared · 3 members").assertIsDisplayed()

        composeRule.onNodeWithText("Engineering 2").performScrollTo().performClick()
        composeRule.onNodeWithText("Engineering 2").assertIsSelected()
        composeRule.onNodeWithText("Space 1").assertIsDisplayed()
        composeRule.onNodeWithText("Space 3").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("space 7")
        composeRule.onNodeWithText("No matching spaces").assertIsDisplayed()
        composeRule.onNodeWithText("Show every space").performClick()
        composeRule.onNode(hasSetTextAction()).performTextInput("space 7")
        composeRule.onNodeWithText("Space 7").performClick()
        assertEquals("s7", saved)
    }

    private fun openNewFeedSpace() {
        startModel()
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    VaultsPage(openDrawer = {})
                }
            }
        }
        composeRule.onNodeWithText("New space").performClick()
        composeRule.onNodeWithText("From a feed source").performClick()
    }

    @Test
    fun aFeedSpaceTakesSeveralBoardsAtOnceAndKeepsWhatCouldBeAdded() {
        openNewFeedSpace()
        server.refusedBoards += "NBA"

        composeRule.onNodeWithText("Create space & sync").performScrollTo().performClick()
        composeRule.onNodeWithText("Pick at least one PTT board above", substring = true).performScrollTo().assertIsDisplayed()

        composeRule.onNodeWithText("Stock 股板").performScrollTo().performClick()
        composeRule.onNodeWithText("Stock 股板").assertIsSelected()
        composeRule.onNodeWithText("PTT Stock").assertExists()
        composeRule.onNodeWithText("Other board name or URL (optional)").performScrollTo().performTextInput("NBA, Tech_Job")
        composeRule.onNodeWithText("Create space & sync").performScrollTo().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) { model.vaults.any { it.name == "PTT" } }
        val made = server.vaults.single { it.name == "PTT" }
        assertEquals(listOf("PTT Stock", "PTT Tech_Job"), server.feedsByVault[made.id]?.map { it.title }?.sorted())
        assertEquals(14, made.chat?.feed?.retentionDays)
        NotesUiTestEnv.waitUntilUi(composeRule) { model.toast?.message.orEmpty().contains("couldn't attach NBA") }
    }

    @Test
    fun aDcardSpaceKeepsItsBoardsAndGivesTheExtensionsToken() {
        openNewFeedSpace()
        composeRule.onNodeWithText("Dcard 低卡").performScrollTo().performClick()
        composeRule.onNodeWithText("科技業").performScrollTo().performClick()
        composeRule.onNodeWithText("股票").performScrollTo().performClick()
        composeRule.onNodeWithText("Create space & get token").performScrollTo().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) { server.vaults.any { it.name == "Dcard" } }
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithText("tok-initial-secret", substring = true).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(listOf("tech_job", "stock"), server.vaults.single { it.name == "Dcard" }.chat?.feed?.dcardBoards)
    }

    @Test
    fun todoCheckboxTogglesDoneAndHistoryPageUndoesChange() {
        startModel()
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
        // The undo shows before it's sent.
        NotesUiTestEnv.waitUntilUi(composeRule) { model.syncStatus.state == SyncEngine.State.idle }
        assertFalse(model.card(createdId)!!.isDone)
    }

    @Test
    fun entryHistoryForEditorAutoSelectsNewestDiffsAndRestores() {
        startModel()
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Release notes", content = Doc.fromText("Current body"), tags = emptyList())),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }
        val cardId = model.index.live.first { it.title == "Release notes" }.id
        server.versionsByCard[cardId] = CopyOnWriteArrayList(
            listOf(
                noteVersion(1L, 1_000L, "Author One", "Release notes", "First draft line"),
                noteVersion(2L, 2_000L, "Author Two", "Release notes", "Second draft line"),
                noteVersion(3L, 3_000L, "Author Three", "Release notes", "Latest draft line"),
            ),
        )
        var dismissed = false
        showEntryHistory(cardId) { dismissed = true }

        // Auto-selects the newest version (v3) and diffs it against v2.
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Latest draft line").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Changes").assertIsSelected()
        composeRule.onNodeWithText("Second draft line").assertIsDisplayed()
        composeRule.onNodeWithText("Restore this version").assertIsDisplayed()

        // Full text drops the removed line and keeps the picked version's text.
        composeRule.onNodeWithText("Full text").performClick()
        composeRule.onNodeWithText("Full text").assertIsSelected()
        composeRule.onNodeWithText("Second draft line").assertDoesNotExist()
        composeRule.onNodeWithText("Latest draft line").assertIsDisplayed()

        // The oldest version has nothing to diff against.
        composeRule.onNodeWithText("Author One").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("First draft line").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("First version").assertIsDisplayed()

        composeRule.onNodeWithText("Restore this version").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            dismissed && model.card(cardId)?.content?.let { Doc.previewLines(it).contains("First draft line") } == true
        }
    }

    @Test
    fun entryHistoryForViewerShowsLoadErrorAndHidesRestore() {
        val viewerVault = Vault(id = "v-readonly", name = "Read only", owner_id = "u-other", created_at = 2_000L, role = "viewer", members = 2)
        startModel(viewerVault)
        server.putRecord("viewer-hist-card", viewerVault.id, notePayload("Shared doc", "Viewer body"), updatedAt = 3_000L)
        server.versionsByCard["viewer-hist-card"] = CopyOnWriteArrayList(
            listOf(
                noteVersion(10L, 1_000L, "Owner", "Shared doc", "Viewer body"),
                VersionResponse(id = 11L, started_at = 2_000L, saved_at = 2_000L, author = "Broken", payload = "{}"),
            ),
        )
        server.failedVersionIds.add(11L)
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        showEntryHistory("viewer-hist-card")

        // The newest version (v11) fails to load.
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Couldn't load this version.").fetchSemanticsNodes().isNotEmpty()
        }

        // An older version loads, but a viewer can't restore it.
        composeRule.onNodeWithText("Owner").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Viewer body").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("First version").assertIsDisplayed()
        composeRule.onNodeWithText("Restore this version").assertDoesNotExist()
    }
}
