package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Report
import dev.notesapp.core.ReportKind
import dev.notesapp.core.ReportMessage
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
class ReportsAndAiAccessUiTest {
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
    fun vaultDetailChangesAiAccessAndSyncsToBackend() {
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.SpaceSettings("notes-u-demo")
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        composeRule.onNodeWithText("Privacy & AI").performScrollTo().performClick()
        composeRule.onNodeWithText("AI access").performScrollTo().assertIsDisplayed().performClick()
        // The menu's "Read", not the temporary session's level of the same name below it.
        composeRule.onNode(hasText("Read") and SemanticsMatcher.keyNotDefined(SemanticsProperties.Role)).performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.vault("notes-u-demo")?.ai_access == "read" &&
                server.vaults.firstOrNull { it.id == "notes-u-demo" }?.ai_access == "read"
        }
        assertEquals("read", model.vault("notes-u-demo")!!.ai_access)
    }

    @Test
    fun settingsFeedbackPageLoadsReportsListAndOpensReportDetail() {
        server.reports.add(
            Report(
                id = 42L,
                kind = ReportKind.bug,
                body = "Sync icon flickers offline",
                status = "planned",
                platform = "Android",
                created_at = 1_700_000_000_000L,
                unread = true,
                messages = listOf(ReportMessage(id = 1L, author = "Zeke", body = "Fixed in next release", created_at = 1_700_000_005_000L)),
            ),
        )
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Settings

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        composeRule.onNodeWithText("Help and feedback").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Sync icon flickers offline").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Sync icon flickers offline").performScrollTo().assertIsDisplayed().performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Fixed in next release").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(server.requests.any { it.second.contains("/api/reports/42") })
        composeRule.onNodeWithText("Fixed in next release").assertIsDisplayed()
    }
}
