package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Backup
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.MarkdownImport
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class BackupAndImportUiTest {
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
    fun backupExportAndRestorePreservesEntriesAcrossFreshDatabaseAndRendersInUi() {
        NotesUiTestEnv.awaitMainIdle {
            model.save(
                listOf(Entry(Entry.Kind.note, title = "Expedition log", content = Doc.fromText("Base camp"), tags = listOf("travel"))),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.save(
                listOf(Entry(Entry.Kind.todo, title = "Pack compass", content = Doc.empty, tags = emptyList(), due = "2026-12-20")),
                SaveOptions(vaultId = "notes-u-demo"),
            )
            model.refresh()
        }

        val exportedJson = Backup.make(model.vaults, model.cards)
        val parsed = Backup.parse(exportedJson)
        assertTrue(parsed.any { it.title == "Expedition log" })
        assertTrue(parsed.any { it.title == "Pack compass" })

        // Reset local DB & mount empty JournalView first (avoids Compose LazyColumn AwaitFirstLayout collision).
        NotesUiTestEnv.tearDown(model, server)
        server = FakeNotesHttpServer()
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Journal(StreamFilter(vaultId = "notes-u-demo"))
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        val result = NotesUiTestEnv.awaitMainIdle {
            model.repo.importBackup(parsed).also { model.refresh() }
        }
        assertTrue(result.first >= 2)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Expedition log").fetchSemanticsNodes().isNotEmpty()
        }

        composeRule.onNodeWithText("Expedition log").assertIsDisplayed()
        composeRule.onNodeWithText("Pack compass").assertIsDisplayed()
    }

    @Test
    fun markdownImportCreatesLinkedEntriesSyncsToBackendAndRendersInUi() {
        val mdFiles = listOf(
            "notes/Project Overview.md" to """
                ---
                title: Project Overview
                tags: [engineering]
                ---
                Track tasks in [[Release Checklist]].
            """.trimIndent(),
            "todos/Release Checklist.md" to """
                ---
                type: todo
                title: Release Checklist
                due: 2026-12-22
                status: open
                ---
                Verify signing keys.
            """.trimIndent(),
        )
        val entries = MarkdownImport.entries(mdFiles)
        assertEquals(2, entries.size)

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
            model.save(entries, SaveOptions(vaultId = "notes-u-demo"))
            model.refresh()
            model.sync?.sync()
        }

        assertTrue(model.index.live.any { it.title == "Project Overview" })
        assertTrue(model.index.todos.any { it.title == "Release Checklist" && it.due == "2026-12-22" })
        assertTrue(server.records.values.any { "Project Overview" in it.payload })
        assertTrue(server.records.values.any { "Release Checklist" in it.payload })

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Project Overview").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Project Overview").assertIsDisplayed()
        composeRule.onNodeWithText("Release Checklist").assertIsDisplayed()
    }
}
