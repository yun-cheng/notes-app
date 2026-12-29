package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Account
import dev.notesapp.core.Doc
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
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
class MultiAccountAndSessionUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase("notes-u-sam.sqlite")
        Updates.resetForTest()
        server = FakeNotesHttpServer()
        model = NotesUiTestEnv.createModel(context, server)
    }

    @After
    fun tearDown() {
        Updates.resetForTest()
        NotesUiTestEnv.tearDown(model, server)
        context.deleteDatabase("notes-u-sam.sqlite")
    }

    @Test
    fun addsSwitchesAndSignsOutBetweenAccountsWithIsolatedNotes() {
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Demo private thought", content = Doc.fromText("demo body"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.refresh()
            model.sync?.sync()
        }

        val demoAccount = server.account
        val demoVaults = server.vaults.toList()
        val sam = Account(id = "u-sam", email = "sam@example.com", name = "Sam")
        val samVaults = listOf(
            Vault(id = "notes-u-sam", name = "Quick notes", owner_id = "u-sam", created_at = 2_000L),
            Vault(id = "vault-u-sam", name = "Sam Space", owner_id = "u-sam", created_at = 2_000L),
        )
        // Route /api/me and /api/sync/* by Bearer token so background sync for one account can never
        // observe another account's vaults during an account switch.
        server.sessionsByToken["test-token"] = demoAccount to demoVaults
        server.sessionsByToken["sam-token"] = sam to samVaults
        NotesUiTestEnv.awaitMainIdle {
            model.signedIn(SessionInfo(user = sam, vaults = samVaults), token = "sam-token")
        }
        NotesUiTestEnv.waitUntil {
            model.account?.id == "u-sam" && model.loaded && model.syncStatus.state != SyncEngine.State.syncing
        }
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Sam secret roadmap", content = Doc.fromText("sam body"), tags = emptyList())), SaveOptions(vaultId = "vault-u-sam"))
            model.refresh()
        }
        assertTrue(model.cards.any { it.title == "Sam secret roadmap" })
        assertFalse(model.cards.any { it.title == "Demo private thought" })

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    if (model.addingAccount) SignInView() else SettingsPage(openDrawer = null)
                }
            }
        }

        composeRule.onNodeWithText("Sam").assertIsDisplayed()
        composeRule.onNodeWithText("Demo User").assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.account?.id == "u-demo" && model.loaded && model.syncStatus.state != SyncEngine.State.syncing &&
                model.cards.any { it.title == "Demo private thought" }
        }

        assertTrue(model.cards.any { it.title == "Demo private thought" })
        assertFalse(model.cards.any { it.title == "Sam secret roadmap" })

        composeRule.onNodeWithText("Add another account").performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        assertTrue(model.addingAccount)
        composeRule.onNodeWithText("Sign in with Google").assertIsDisplayed()
        composeRule.onNodeWithText("Cancel").assertIsDisplayed().performClick()
        composeRule.waitForIdle()
        assertFalse(model.addingAccount)

        composeRule.onNodeWithText("Delete account").assertDoesNotExist()
        composeRule.onNodeWithText("Account and sync").performSemanticsAction(SemanticsActions.OnClick)
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Delete account").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Sign out").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.account?.id == "u-sam" && model.loaded && model.syncStatus.state != SyncEngine.State.syncing
        }

        NotesUiTestEnv.awaitMainIdle {
            model.signOut()
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.phase == AppModel.Phase.signedOut }
    }

    @Test
    fun aPausedVersionSaysSoAndSendsWhatWasWrittenOnceItsLetGo() {
        val words = "This version of Notes is paused because of a problem: It sent old photos again. What you write is safe on this device and syncs once you update."
        server.forceStatusOnSync = 503
        server.paused = "It%20sent%20old%20photos%20again."
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Written while paused", content = Doc.fromText("local"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.sync?.sync()
        }
        composeRule.setContent {
            NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } }
        }
        // The list and the banner each come when they're ready.
        fun shown(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        NotesUiTestEnv.waitUntilUi(composeRule) { shown(words) && shown("Written while paused") }
        composeRule.onNodeWithText(words).assertIsDisplayed()
        composeRule.onNodeWithText("Written while paused").assertIsDisplayed()
        assertTrue(model.syncStatus.pending > 0)

        server.forceStatusOnSync = null
        server.paused = null
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.syncStatus.pending == 0 && !shown(words) && shown("Written while paused") }
        composeRule.onNodeWithText("Written while paused").assertIsDisplayed()
    }

    @Test
    fun endedSessionShowsSessionBannerUntilSignedInAgain() {
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Safe offline note", content = Doc.fromText("local"), tags = emptyList())), SaveOptions(vaultId = "vault-u-demo"))
            model.refresh()
        }

        server.forceStatusOnSync = 401
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
        }
        assertEquals(SyncEngine.State.signedOut, model.syncStatus.state)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        composeRule.onNodeWithText("Sign in again").assertIsDisplayed().performClick()
        composeRule.waitForIdle()
        assertTrue(model.addingAccount)
        composeRule.onNodeWithText("Sign in with Google").assertIsDisplayed()

        server.forceStatusOnSync = null
        NotesUiTestEnv.awaitMainIdle {
            model.signedIn(SessionInfo(user = server.account, vaults = server.vaults.toList()), token = "refreshed-token")
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { !model.addingAccount && model.syncStatus.state != SyncEngine.State.signedOut }

        assertTrue(model.cards.any { it.title == "Safe offline note" })
        composeRule.onNodeWithText("Safe offline note").assertIsDisplayed()
    }
}
