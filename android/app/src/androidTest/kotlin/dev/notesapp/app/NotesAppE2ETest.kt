package dev.notesapp.app

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.view.inspector.WindowInspector
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.ForcedSize
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import java.util.concurrent.atomic.AtomicReference
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.notesapp.core.Account
import dev.notesapp.core.CardRecord
import dev.notesapp.core.LockedDisplay
import dev.notesapp.core.PullResponse
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.arr
import dev.notesapp.core.j
import dev.notesapp.core.jobj
import dev.notesapp.core.json
import dev.notesapp.core.obj
import dev.notesapp.core.parseJson
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue

/**
 * Instrumented Android E2E smoke tests running on a real Android Runtime with real SQLite + AndroidKeyStore
 * against a loopback HTTP/1.1 test server (`http://127.0.0.1:<port>` permitted by `network_security_config.xml`).
 */
@RunWith(AndroidJUnit4::class)
class NotesAppE2ETest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: LoopbackNotesServer
    private val models = mutableListOf<AppModel>()

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = LoopbackNotesServer()
        clearAppState(context, server.account.id)
    }

    @After
    fun tearDown() {
        for (m in models) {
            runCatching { m.setLiveActive(false) }
            runCatching { runBlocking { m.sync?.stop() } }
            m.scope.cancel()
        }
        server.close()
    }

    @Test
    fun composeTodoSyncsViaLoopbackServerAndPersistsAcrossModelRestart() {
        val model1 = startSignedInModel()
        model1.page = Page.Journal(StreamFilter(vaultId = "notes-${server.account.id}"))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model1) {
                    Root()
                }
            }
        }

        composeRule.onNode(hasSetTextAction()).performTextInput("[] E2E smoke todo #smoke")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }

        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model1.index.todos.any { it.title == "E2E smoke todo" } &&
                runCatching {
                    composeRule.onNodeWithText("E2E smoke todo").performScrollTo().assertIsDisplayed()
                }.isSuccess
        }
        composeRule.onNodeWithText("E2E smoke todo").assertIsDisplayed()

        runBlocking { model1.sync?.sync() }
        assertTrue(server.records.values.any { "E2E smoke todo" in it.payload })

        // Dispose first model (closing sync + scope) without wiping disk, then recreate against same SQLite DB.
        runBlocking { model1.sync?.stop() }
        model1.scope.cancel()
        val model2 = startSignedInModel(preserveDisk = true)
        assertTrue(model2.index.todos.any { it.title == "E2E smoke todo" })
    }

    @Test
    fun lockedSpaceEnforcesPinOnRealDeviceRuntimeBeforeShowingSecretNote() {
        val lockedVault = Vault(
            id = "v-e2e-locked",
            name = "Field Safe",
            owner_id = server.account.id,
            lock = "pin",
            pin = VaultPin.hash("1357"),
            created_at = 2_000L,
        )
        server.vaults.add(lockedVault)
        server.seq = 1L
        server.records["e2e-secret-1"] = CardRecord(
            id = "e2e-secret-1",
            vault_id = lockedVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Hardware keystore secret","tags":[],"content":{"type":"doc"}}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // The quiet unlock composer hides both the secret note and any "locked" banner until the PIN is entered.
        composeRule.onNodeWithText("Field Safe is locked. Type its PIN below to open it.").assertDoesNotExist()
        composeRule.onNodeWithText("PIN").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Unlock").assertDoesNotExist()
        composeRule.onNodeWithText("Hardware keystore secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("0000")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.pinFailures == 1 }
        assertTrue(lockedVault.id in model.lockedVaults)
        composeRule.onNodeWithText("Hardware keystore secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("1357")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            lockedVault.id !in model.lockedVaults &&
                model.pinFailures == 0 &&
                model.index.live.any { it.title == "Hardware keystore secret" } &&
                composeRule.onAllNodesWithText("Hardware keystore secret").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.runOnIdle { clearIme?.invoke() }
        composeRule.waitForIdle()
        assertEquals(0, model.pinFailures)
        composeRule.onNodeWithText("Hardware keystore secret").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun composeEditDiscardAndTrashRestoreNoteEndToEnd() {
        val model = startSignedInModel()
        val personalId = "vault-${server.account.id}"
        model.page = Page.Journal(StreamFilter(vaultId = personalId))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 1. Compose a note in Personal and verify it renders + syncs.
        composeRule.onNode(hasSetTextAction()).performTextInput("Quarterly budget notes")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.live.any { "Quarterly budget notes" in it.displayTitle } &&
                composeRule.onAllNodesWithText("Quarterly budget notes").fetchSemanticsNodes().isNotEmpty()
        }
        val cardId = model.index.live.first { "Quarterly budget notes" in it.displayTitle }.id

        // 2. Open EntrySheet, edit body, and Discard -> original body must remain intact.
        composeRule.onNodeWithText("Quarterly budget notes").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == cardId }
        composeRule.onNode(hasSetTextAction() and hasText("Quarterly budget notes")).performTextReplacement("Draft edit to discard")
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Discard").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Discard").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.openEntry == null && "Quarterly budget notes" in (model.card(cardId)?.displayTitle ?: "")
        }

        // 3. Re-open EntrySheet, edit body, tap Done -> saved edit appears and syncs to server.
        composeRule.onNodeWithText("Quarterly budget notes").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == cardId }
        composeRule.onNode(hasSetTextAction() and hasText("Quarterly budget notes")).performTextReplacement("Final quarterly plan")
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.onNodeWithText("Done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.openEntry == null &&
                "Final quarterly plan" in (model.card(cardId)?.displayTitle ?: "") &&
                composeRule.onAllNodesWithText("Final quarterly plan").fetchSemanticsNodes().isNotEmpty()
        }
        runBlocking { model.sync?.sync() }
        assertTrue(server.records[cardId]?.payload?.contains("Final quarterly plan") == true)

        // 4. Move to Trash from EntrySheet overflow menu -> disappears from Personal stream.
        composeRule.onNodeWithText("Final quarterly plan").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == cardId }
        composeRule.onNodeWithContentDescription("More options").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Move to Trash").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Move to Trash").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.openEntry == null &&
                model.card(cardId)?.deleted == true &&
                composeRule.onAllNodesWithText("Final quarterly plan").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Final quarterly plan").assertDoesNotExist()

        // 5. Navigate to Trash, select the deleted entry, and Restore it via the Trash selection bar -> back in Personal stream.
        composeRule.runOnUiThread { model.page = Page.Trash() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Final quarterly plan").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Final quarterly plan").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Restore").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Restore").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.card(cardId)?.deleted == false }
        composeRule.runOnUiThread { model.page = Page.Journal(StreamFilter(vaultId = personalId)) }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Final quarterly plan").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Final quarterly plan").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun searchFindsSyncedNoteRespectsDisguiseAndSettingsDisplaysAccount() {
        val disguisedVault = Vault(
            id = "v-e2e-disguise",
            name = "Private Journal",
            owner_id = server.account.id,
            lock = "pin",
            pin = VaultPin.hash("2468"),
            locked_display = LockedDisplay(style = "disguise", name = "Book Club"),
            created_at = 2_000L,
        )
        server.vaults.add(disguisedVault)
        server.seq = 1L
        server.records["e2e-search-1"] = CardRecord(
            id = "e2e-search-1",
            vault_id = "vault-${server.account.id}",
            updated_at = 3_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Espresso dial-in notes","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"18g in 36g out"}]}]}}""",
        )

        val model = startSignedInModel()
        model.page = Page.Search

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // Disguised locked space shows disguise name in Search and never leaks real name.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Book Club").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Book Club").assertIsDisplayed()
        composeRule.onNodeWithText("Private Journal").assertDoesNotExist()

        // Searching by a substring of the real name must NOT match the locked disguised space.
        composeRule.onNode(hasSetTextAction()).performTextInput("Private")
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Private Journal").assertDoesNotExist()
        composeRule.onNodeWithText("Book Club").assertDoesNotExist()

        // Searching for a synced note finds it and opens its EntrySheet.
        composeRule.onNode(hasSetTextAction()).performTextReplacement("Espresso")
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Espresso dial-in notes").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Espresso dial-in notes").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == "e2e-search-1" }
        composeRule.onNodeWithText("Done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == null }

        // Settings page renders signed-in account and core sections cleanly on real runtime.
        composeRule.runOnUiThread { model.page = Page.Settings }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("e2e@example.com").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("e2e@example.com").assertIsDisplayed()
        composeRule.onNodeWithText("Account and sync").assertIsDisplayed()
    }

    @Test
    fun offlineEditsQueueLocallyAndConvergeWhenServerReturns() {
        val model1 = startSignedInModel()
        model1.page = Page.Journal(StreamFilter(vaultId = "notes-${server.account.id}"))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model1) {
                    Root()
                }
            }
        }

        // Drop server connectivity, compose a note, and verify offline state + pending queue.
        server.offline = true
        composeRule.onNode(hasSetTextAction()).performTextInput("Offline field note")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model1.index.live.any { "Offline field note" in it.displayTitle } &&
                composeRule.onAllNodesWithText("Offline field note").fetchSemanticsNodes().isNotEmpty()
        }
        runBlocking { model1.sync?.sync() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model1.syncStatus.state == SyncEngine.State.offline && model1.syncStatus.pending >= 1
        }
        assertEquals(SyncEngine.State.offline, model1.syncStatus.state)
        assertTrue(model1.syncStatus.pending >= 1)
        assertFalse(server.records.values.any { "Offline field note" in it.payload })

        // Restore server connectivity, sync again, and verify convergence + persistence across restart.
        server.offline = false
        runBlocking { model1.sync?.sync() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model1.syncStatus.state == SyncEngine.State.idle && model1.syncStatus.pending == 0
        }
        assertEquals(SyncEngine.State.idle, model1.syncStatus.state)
        assertEquals(0, model1.syncStatus.pending)
        assertTrue(server.records.values.any { "Offline field note" in it.payload })

        runBlocking { model1.sync?.stop() }
        model1.scope.cancel()
        val model2 = startSignedInModel(preserveDisk = true)
        assertTrue(model2.index.live.any { "Offline field note" in it.displayTitle })
    }

    @Test
    fun todoDueCompletionAndStatusFilterFlowEndToEnd() {
        val model = startSignedInModel()
        val personalId = "vault-${server.account.id}"
        model.page = Page.Journal(StreamFilter(vaultId = personalId))

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 1. Compose a due-today todo first (so its checkbox is unambiguous) and complete it.
        composeRule.onNode(hasSetTextAction()).performTextInput("[] Ship release notes @today")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitForIdle()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.todos.any { it.title == "Ship release notes" && it.due != null } &&
                composeRule.onAllNodesWithText("Ship release notes").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Due today").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Not done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.todos.any { it.title == "Ship release notes" && it.isDone } &&
                composeRule.onAllNodesWithContentDescription("Done").fetchSemanticsNodes().isNotEmpty()
        }

        // 2. Compose a second open todo in the same space.
        composeRule.onNode(hasSetTextAction()).performTextInput("[] Draft changelog")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitForIdle()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.todos.any { it.title == "Draft changelog" && !it.isDone } &&
                composeRule.onAllNodesWithText("Draft changelog").fetchSemanticsNodes().isNotEmpty()
        }

        // 3. Narrow by Type -> Todos, then Status -> Done (only completed todo remains visible).
        composeRule.onNodeWithText("Type").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Todos").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Todos").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Status").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Status").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Done").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Ship release notes").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Draft changelog").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Ship release notes").assertIsDisplayed()
        composeRule.onNodeWithText("Draft changelog").assertDoesNotExist()

        // 4. Switch Status -> Open (only open todo remains visible).
        composeRule.onNodeWithText("Done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Open").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Open").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Draft changelog").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Ship release notes").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Draft changelog").assertIsDisplayed()
        composeRule.onNodeWithText("Ship release notes").assertDoesNotExist()

        // 5. Verify both statuses persisted cleanly to the loopback server.
        runBlocking { model.sync?.sync() }
        assertTrue(server.records.values.any { "Ship release notes" in it.payload && "\"status\":\"done\"" in it.payload })
        assertTrue(server.records.values.any { "Draft changelog" in it.payload && "\"status\":\"open\"" in it.payload })
    }

    @Test
    fun spaceSwitchingAndInPageSearchFilterFlowEndToEnd() {
        val quickNotesId = "notes-${server.account.id}"
        val personalId = "vault-${server.account.id}"
        server.seq = 3L
        server.records["e2e-space-qn"] = CardRecord(
            id = "e2e-space-qn",
            vault_id = quickNotesId,
            updated_at = 2_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Grocery list oat milk","tags":[],"content":{"type":"doc"}}""",
        )
        server.records["e2e-space-p1"] = CardRecord(
            id = "e2e-space-p1",
            vault_id = personalId,
            updated_at = 2_100L,
            deleted = false,
            seq = 2L,
            payload = """{"type":"note","title":"Architecture review memo","tags":[],"content":{"type":"doc"}}""",
        )
        server.records["e2e-space-p2"] = CardRecord(
            id = "e2e-space-p2",
            vault_id = personalId,
            updated_at = 2_200L,
            deleted = false,
            seq = 3L,
            payload = """{"type":"note","title":"Weekend hike checklist","tags":[],"content":{"type":"doc"}}""",
        )

        val model = startSignedInModel()
        // Start on phone SpacesHome (mixesSpaces == true).
        model.page = Page.Journal(StreamFilter())

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 1. Open Quick notes from SpacesHome and confirm isolation.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Quick notes").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Quick notes").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Grocery list oat milk").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Grocery list oat milk").assertIsDisplayed()
        composeRule.onNodeWithText("Architecture review memo").assertDoesNotExist()

        // 2. Navigate back to SpacesHome and open Personal.
        composeRule.onNodeWithContentDescription("Back").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Personal").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Personal").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Architecture review memo").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Weekend hike checklist").fetchSemanticsNodes().isNotEmpty()
        }

        // 3. Open in-page Search in Personal and verify live filtering + clean close.
        composeRule.onNodeWithContentDescription("Search").performClick()
        val searchField = hasSetTextAction() and hasText("Search Personal")
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithContentDescription("Close search").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodes(searchField).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(searchField).performTextInput("Architecture")
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitForIdle()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Architecture review memo").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Weekend hike checklist").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Architecture review memo").assertIsDisplayed()
        composeRule.onNodeWithText("Weekend hike checklist").assertDoesNotExist()

        composeRule.onAllNodesWithContentDescription("Close search")[0].performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Weekend hike checklist").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Weekend hike checklist").assertIsDisplayed()
    }

    @Test
    fun darkThemeToggleAndLandscapeRecompositionResilience() {
        val personalId = "vault-${server.account.id}"
        server.seq = 2L
        server.records["e2e-theme-1"] = CardRecord(
            id = "e2e-theme-1",
            vault_id = personalId,
            updated_at = 2_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Theme resilience note","tags":[],"content":{"type":"doc"}}""",
        )
        server.records["e2e-theme-2"] = CardRecord(
            id = "e2e-theme-2",
            vault_id = personalId,
            updated_at = 2_100L,
            deleted = false,
            seq = 2L,
            payload = """{"type":"todo","title":"Dark mode task","status":"open","tags":[],"content":{"type":"doc"}}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter(vaultId = personalId))

        var wide by mutableStateOf(false)
        val observedBg = AtomicReference<Color?>(null)
        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            val appContent: @Composable () -> Unit = {
                NotesTheme {
                    val bg = Theme.bg
                    SideEffect { observedBg.set(bg) }
                    CompositionLocalProvider(LocalModel provides model) {
                        Root()
                    }
                }
            }
            if (wide) {
                DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(DpSize(900.dp, 600.dp))) {
                    appContent()
                }
            } else {
                appContent()
            }
        }

        // 1. Light portrait baseline (PhoneFrame active: Back arrow present, Sidebar absent).
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Theme resilience note").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(LightPalette.bg, observedBg.get())
        composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
        composeRule.onNodeWithText("Quick notes").assertDoesNotExist()
        composeRule.onNodeWithText("Theme resilience note").assertIsDisplayed()
        composeRule.onNodeWithText("Dark mode task").assertIsDisplayed()

        // 2. Switch to explicit Dark theme AND WideFrame layout (900dp > 840dp wide threshold).
        composeRule.runOnUiThread {
            Settings.themeAs("dark")
            wide = true
        }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            observedBg.get() == Color(0xFF111312) &&
                composeRule.onAllNodesWithText("Quick notes").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals("dark", Settings.theme)
        assertEquals(Color(0xFF111312), observedBg.get())
        composeRule.onNodeWithText("Quick notes").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Back").assertDoesNotExist()
        composeRule.onNodeWithText("Theme resilience note").assertIsDisplayed()
        // In WideFrame, the latest entry ("Dark mode task") appears both in the Personal sidebar preview and in the stream.
        val darkTaskNodes = composeRule.onAllNodesWithText("Dark mode task")
        assertTrue(darkTaskNodes.fetchSemanticsNodes().size >= 2)
        darkTaskNodes[0].assertIsDisplayed()
        darkTaskNodes[1].assertIsDisplayed()

        // 3. Compose a new note while in dark wide mode and verify it persists & syncs.
        composeRule.onNode(hasSetTextAction()).performTextInput("Written in dark landscape")
        composeRule.onNodeWithContentDescription("Save").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitForIdle()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.live.any { "Written in dark landscape" in it.displayTitle } &&
                composeRule.onAllNodesWithText("Written in dark landscape").fetchSemanticsNodes().isNotEmpty()
        }
        runBlocking { model.sync?.sync() }
        assertTrue(server.records.values.any { "Written in dark landscape" in it.payload })

        // 4. Return to Light portrait (PhoneFrame restored) and confirm all entries remain intact.
        composeRule.runOnUiThread {
            Settings.themeAs("light")
            wide = false
        }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            observedBg.get() == LightPalette.bg &&
                composeRule.onAllNodesWithContentDescription("Back").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals("light", Settings.theme)
        assertEquals(LightPalette.bg, observedBg.get())
        composeRule.onNodeWithContentDescription("Back").assertIsDisplayed()
        composeRule.onNodeWithText("Quick notes").assertDoesNotExist()
        composeRule.onNodeWithText("Written in dark landscape").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun multiSpaceSwitchingAndPinLockRelockPrivacyBoundary() {
        val personalVaultId = "vault-${server.account.id}"
        val diaryVaultId = "v-e2e-diary"
        server.vaults.add(
            Vault(
                id = diaryVaultId,
                name = "Diary",
                owner_id = server.account.id,
                lock = "pin",
                pin = VaultPin.hash("1234"),
                created_at = 2_000L,
            ),
        )
        server.seq++
        server.records["e2e-personal-pub"] = CardRecord(
            id = "e2e-personal-pub",
            vault_id = personalVaultId,
            updated_at = 2_100L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Public workspace note","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Visible in Personal"}]}]},"tags":[],"createdAt":2100}""",
        )
        server.seq++
        server.records["e2e-diary-secret"] = CardRecord(
            id = "e2e-diary-secret",
            vault_id = diaryVaultId,
            updated_at = 2_200L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Private vault secret","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hidden behind PIN 1234"}]}]},"tags":[],"createdAt":2200}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter())

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(DpSize(412.dp, 915.dp))) {
                NotesTheme {
                    CompositionLocalProvider(LocalModel provides model) {
                        Root()
                    }
                }
            }
        }

        // 1. While Diary is locked, global Search must not leak its title or body.
        composeRule.runOnUiThread { model.page = Page.Search }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(hasSetTextAction()).performTextInput("Private vault")
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("No results for", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        // Check non-editable result nodes (the search field itself holds EditableText "Private vault").
        assertTrue(
            composeRule.onAllNodes(hasText("Private vault secret") and !hasSetTextAction()).fetchSemanticsNodes().isEmpty(),
        )
        assertTrue(
            composeRule.onAllNodesWithText("Hidden behind PIN 1234").fetchSemanticsNodes().isEmpty(),
        )
        composeRule.runOnUiThread { clearIme?.invoke() }

        // 2. Switch across unlocked Personal and PIN-locked Diary from Spaces home.
        composeRule.runOnUiThread { model.page = Page.Journal(StreamFilter()) }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Personal").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Diary").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Personal").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Public workspace note").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Private vault secret").assertDoesNotExist()

        composeRule.onNodeWithContentDescription("Back").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Diary").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Diary").performClick()

        // 3. Locked boundary blocks wrong PIN and unlocks on 1234.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("PIN").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Private vault secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("0000")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.pinFailures == 1 }
        composeRule.onNodeWithText("Private vault secret").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("1234")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        composeRule.runOnUiThread { clearIme?.invoke() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            diaryVaultId !in model.lockedVaults &&
                composeRule.onAllNodesWithText("Private vault secret").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Private vault secret").assertIsDisplayed()

        // 4. Re-locking the space immediately restores the PIN gate and hides the secret.
        composeRule.onNodeWithContentDescription("Lock space").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            diaryVaultId in model.lockedVaults &&
                composeRule.onAllNodesWithText("PIN").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Private vault secret").assertDoesNotExist()
    }

    @Test
    fun todoCompletionAndBoardViewSwitchEndToEnd() {
        val personalVaultId = "vault-${server.account.id}"
        server.seq++
        server.records["e2e-board-todo-1"] = CardRecord(
            id = "e2e-board-todo-1",
            vault_id = personalVaultId,
            updated_at = 3_100L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"todo","title":"Ship native board E2E","status":"open","due":null,"completedAt":null,"content":{"type":"doc","content":[]},"tags":[],"createdAt":3100}""",
        )
        server.seq++
        server.records["e2e-board-todo-2"] = CardRecord(
            id = "e2e-board-todo-2",
            vault_id = personalVaultId,
            updated_at = 3_200L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"todo","title":"Verify waiting column","status":"open","due":null,"completedAt":null,"content":{"type":"doc","content":[]},"tags":[],"createdAt":3200}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter(vaultId = personalVaultId))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 1. Complete the first todo directly in the List stream.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Ship native board E2E").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithContentDescription("Not done").fetchSemanticsNodes().size >= 2
        }
        composeRule.onAllNodesWithContentDescription("Not done")[0].performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.card("e2e-board-todo-1")?.isDone == true || model.card("e2e-board-todo-2")?.isDone == true
        }

        // 2. Switch layout from List to Board and verify Open / Waiting / Done columns render.
        composeRule.onNodeWithContentDescription("Show as: List").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Board").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Board").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithContentDescription("Show as: Board").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Open").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag("board-column-open").assertExists()
        composeRule.onNodeWithTag("board-column-waiting").assertExists()
        composeRule.onNodeWithTag("board-column-done").assertExists()

        // 3. Move the remaining open todo to Waiting via the Board card grip menu and verify sync.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithContentDescription("Drag to move, or tap for a menu").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onAllNodesWithContentDescription("Drag to move, or tap for a menu")[0].performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Move to Waiting").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Move to Waiting").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.index.todos.any { it.waiting }
        }

        runBlocking { model.sync?.sync() }
        assertTrue(server.records.values.any { "\"status\":\"done\"" in it.payload })
        assertTrue(server.records.values.any { "\"waiting\":true" in it.payload })

        // 4. Switch back to List view.
        composeRule.onNodeWithContentDescription("Show as: Board").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("List").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("List").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithContentDescription("Show as: List").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun searchCategoryFilterChipsAndArchivedToggleEndToEnd() {
        val personalVaultId = "vault-${server.account.id}"
        server.seq++
        server.records["e2e-sf-note"] = CardRecord(
            id = "e2e-sf-note",
            vault_id = personalVaultId,
            updated_at = 4_100L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Orbit architecture spec","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Live note about orbit"}]}]},"tags":[],"createdAt":4100}""",
        )
        server.seq++
        server.records["e2e-sf-todo"] = CardRecord(
            id = "e2e-sf-todo",
            vault_id = personalVaultId,
            updated_at = 4_200L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"todo","title":"Orbit launch checklist","status":"open","due":null,"completedAt":null,"content":{"type":"doc","content":[]},"tags":[],"createdAt":4200}""",
        )
        server.seq++
        server.records["e2e-sf-archived"] = CardRecord(
            id = "e2e-sf-archived",
            vault_id = personalVaultId,
            updated_at = 4_300L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Orbit archived retro","archived":true,"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Archived orbit retro"}]}]},"tags":[],"createdAt":4300}""",
        )

        val model = startSignedInModel()
        model.page = Page.Search

        var clearIme: (() -> Unit)? = null
        composeRule.setContent {
            val focus = LocalFocusManager.current
            val kb = LocalSoftwareKeyboardController.current
            clearIme = {
                focus.clearFocus(force = true)
                kb?.hide()
            }
            DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(DpSize(412.dp, 915.dp))) {
                NotesTheme {
                    CompositionLocalProvider(LocalModel provides model) {
                        Root()
                    }
                }
            }
        }

        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(hasSetTextAction()).performTextInput("orbit")
        composeRule.runOnUiThread { clearIme?.invoke() }

        // Default shows live note + todo and excludes archived.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Orbit architecture spec").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithText("Orbit launch checklist").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Orbit archived retro").assertDoesNotExist()

        // Filter to Todos only.
        composeRule.onNodeWithText("Todos 1").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Orbit architecture spec").fetchSemanticsNodes().isEmpty()
        }
        composeRule.onNodeWithText("Orbit launch checklist").assertIsDisplayed()

        // Filter to Notes only.
        composeRule.onNodeWithText("Notes 1").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Orbit launch checklist").fetchSemanticsNodes().isEmpty() &&
                composeRule.onAllNodesWithText("Orbit architecture spec").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Orbit architecture spec").assertIsDisplayed()

        // Include Archived notes.
        composeRule.onNodeWithText("Archived").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Orbit archived retro").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Orbit archived retro").assertIsDisplayed()
    }

    @Test
    fun entryEditUndoToastAndTrashRestoreEndToEnd() {
        val personalVaultId = "vault-${server.account.id}"
        server.seq++
        server.records["e2e-undo-note"] = CardRecord(
            id = "e2e-undo-note",
            vault_id = personalVaultId,
            updated_at = 5_100L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Quarterly plan","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Initial body"}]}]},"tags":[],"createdAt":5100}""",
        )

        val model = startSignedInModel()
        model.page = Page.Journal(StreamFilter(vaultId = personalVaultId))

        fun dismissAllIme() {
            composeRule.runOnUiThread {
                val imm = context.getSystemService(InputMethodManager::class.java)
                for (root in WindowInspector.getGlobalWindowViews()) {
                    root.findFocus()?.clearFocus()
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        root.windowInsetsController?.hide(WindowInsets.Type.ime())
                    }
                    imm?.hideSoftInputFromWindow(root.windowToken, 0)
                }
            }
        }
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 1. Open EntrySheet, edit title, and save via Done.
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Quarterly plan").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Quarterly plan").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == "e2e-undo-note" }
        composeRule.onNode(hasSetTextAction() and hasText("Quarterly plan")).performTextReplacement("Quarterly plan v2")
        dismissAllIme()
        composeRule.onNodeWithText("Done").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.openEntry == null &&
                model.card("e2e-undo-note")?.title == "Quarterly plan v2" &&
                composeRule.onAllNodesWithText("Quarterly plan v2").fetchSemanticsNodes().isNotEmpty()
        }

        // 2. Move to Trash and immediately Undo via the toast button.
        composeRule.onNodeWithText("Quarterly plan v2").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == "e2e-undo-note" }
        composeRule.onNodeWithContentDescription("More options").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Move to Trash").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Move to Trash").performScrollTo()
        // Pause Compose's virtual clock while awaiting the 5s Undo toast so `waitForIdle()` / `waitUntil()`
        // frame pumping during sheet + dialog dismissal cannot prematurely expire ToastView's `delay(5000)`.
        composeRule.mainClock.autoAdvance = false
        try {
            composeRule.onNodeWithText("Move to Trash").performClick()
            val deadline = SystemClock.uptimeMillis() + 10_000L
            var sawUndo = false
            while (SystemClock.uptimeMillis() < deadline) {
                composeRule.mainClock.advanceTimeBy(32L)
                if (model.card("e2e-undo-note")?.deleted == true &&
                    composeRule.onAllNodesWithText("Undo").fetchSemanticsNodes().isNotEmpty()
                ) {
                    sawUndo = true
                    break
                }
                Thread.sleep(30L)
            }
            assertTrue("Expected Undo toast after moving entry to Trash", sawUndo)
            composeRule.onNodeWithText("Undo").performClick()
        } finally {
            composeRule.mainClock.autoAdvance = true
        }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.card("e2e-undo-note")?.deleted == false &&
                composeRule.onAllNodesWithText("Quarterly plan v2").fetchSemanticsNodes().isNotEmpty()
        }

        // 3. Move to Trash again and restore from Page.Trash.
        composeRule.onNodeWithText("Quarterly plan v2").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.openEntry == "e2e-undo-note" }
        composeRule.onNodeWithContentDescription("More options").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Move to Trash").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Move to Trash").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.card("e2e-undo-note")?.deleted == true }

        composeRule.runOnUiThread { model.page = Page.Trash() }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Quarterly plan v2").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Quarterly plan v2").performScrollTo().performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            composeRule.onAllNodesWithText("Restore").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Restore").performClick()
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.card("e2e-undo-note")?.deleted == false }

        runBlocking { model.sync?.sync() }
        val restored = server.records["e2e-undo-note"]
        assertTrue(restored != null && !restored.deleted && "Quarterly plan v2" in restored.payload)
    }

    private fun startSignedInModel(preserveDisk: Boolean = false): AppModel {
        if (!preserveDisk) clearAppState(context, server.account.id)
        Settings.init(context)
        Drafts.init(context)
        PlaceNames.init(context)
        Attachments.init(context)
        PhotoPeopleStore.init(context)
        TelegramLiveService.init(context)
        LinkPreviews.init(context)

        val model = AppModel(context, server.baseUrl)
        models.add(model)
        model.setLiveActive(false)
        composeRule.waitUntil(timeoutMillis = 10_000L) { model.phase != AppModel.Phase.loading }
        if (!preserveDisk) {
            model.signedIn(SessionInfo(user = server.account, vaults = server.vaults.toList()), token = "e2e-token")
        }
        composeRule.waitUntil(timeoutMillis = 10_000L) {
            model.loaded && model.syncStatus.state != SyncEngine.State.syncing
        }
        return model
    }

    private fun clearAppState(context: Context, accountId: String) {
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("drafts", Context.MODE_PRIVATE).edit().clear().commit()
        context.deleteDatabase("notes-$accountId.sqlite")
    }

    private class LoopbackNotesServer : AutoCloseable {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val pool = Executors.newCachedThreadPool()
        @Volatile private var closed = false
        @Volatile var offline = false
        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"

        val account = Account(id = "u-e2e", email = "e2e@example.com", name = "E2E User")
        val vaults = mutableListOf(
            Vault(id = "notes-u-e2e", name = "Quick notes", owner_id = "u-e2e", created_at = 1_000L),
            Vault(id = "vault-u-e2e", name = "Personal", owner_id = "u-e2e", created_at = 1_000L),
        )
        val records = linkedMapOf<String, CardRecord>()
        var seq = 0L

        private val acceptThread = Thread {
            while (!closed) {
                val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                if (closed) {
                    runCatching { sock.close() }
                    break
                }
                runCatching { pool.submit { handleSocket(sock) } }.onFailure { runCatching { sock.close() } }
            }
        }.apply { isDaemon = true; start() }

        private fun handleSocket(sock: Socket) {
            sock.use { s ->
                if (offline) return
                val inp = BufferedInputStream(s.getInputStream())
                val out = s.getOutputStream()
                val reqLine = readLineAscii(inp) ?: return
                val parts = reqLine.split(' ')
                if (parts.size < 2) return
                val method = parts[0]
                val target = parts[1]
                var contentLength = 0
                while (true) {
                    val h = readLineAscii(inp) ?: break
                    if (h.isEmpty()) break
                    if (h.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                    }
                }
                val bodyBytes = ByteArray(contentLength)
                var off = 0
                while (off < contentLength) {
                    val n = inp.read(bodyBytes, off, contentLength - off)
                    if (n <= 0) break
                    off += n
                }
                val (status, type, resp) = route(method, target, bodyBytes.decodeToString())
                val payload = resp.toByteArray(Charsets.UTF_8)
                val header = "HTTP/1.1 $status OK\r\nContent-Type: $type\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
                out.write(header.toByteArray(Charsets.US_ASCII))
                out.write(payload)
                out.flush()
            }
        }

        private fun readLineAscii(inp: InputStream): String? {
            val buf = ByteArrayOutputStream()
            while (true) {
                val b = inp.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString("US-ASCII")
                if (b == '\n'.code) {
                    val bytes = buf.toByteArray()
                    val len = if (bytes.isNotEmpty() && bytes[bytes.size - 1] == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, len, Charsets.US_ASCII)
                }
                buf.write(b)
            }
        }

        private fun route(method: String, target: String, body: String): Triple<Int, String, String> = synchronized(this) {
            val purePath = target.substringBefore('?')
            val query = target.substringAfter('?', "")
            return when {
                purePath == "/api/me" -> Triple(200, "application/json", json.encodeToString(SessionInfo.serializer(), SessionInfo(account, vaults.toList())))
                purePath == "/api/shared" -> Triple(200, "application/json", """{"cards":[],"vault_shares":[]}""")
                purePath == "/api/sync/pull" -> {
                    val since = query.substringAfter("since=", "").substringBefore('&').toLongOrNull() ?: 0L
                    val pulled = records.values.filter { it.seq > since }
                    Triple(200, "application/json", json.encodeToString(PullResponse.serializer(), PullResponse(pulled, emptyList(), seq, false)))
                }
                purePath == "/api/sync/push" && method == "POST" -> {
                    val pushed = parseJson(body).obj?.get("records")?.arr.orEmpty()
                    val results = mutableListOf<JsonElement>()
                    for (el in pushed) {
                        val rec = runCatching { json.decodeFromJsonElement(CardRecord.serializer(), el) }.getOrNull() ?: continue
                        seq++
                        records[rec.id] = rec.copy(seq = seq)
                        results.add(jobj("id" to j(rec.id), "status" to j("ok"), "seq" to j(seq)))
                    }
                    Triple(200, "application/json", jobj("results" to JsonArray(results)).toString())
                }
                purePath == "/api/sync/events" -> Triple(200, "text/event-stream", ": ok\n\n")
                purePath == "/api/feeds/reads" -> Triple(200, "application/json", """{"reads":[],"at":1}""")
                purePath == "/api/drafts" -> Triple(200, "application/json", """{"drafts":[],"at":1}""")
                purePath == "/api/versions" -> Triple(200, "application/json", """{"versions":[],"total":0}""")
                purePath == "/api/ai/apps" -> Triple(200, "application/json", """{"apps":[],"default_access":"off","settings":false}""")
                purePath == "/api/config" -> Triple(200, "application/json", """{"googleClientId":""}""")
                else -> Triple(200, "application/json", "{}")
            }
        }

        override fun close() {
            closed = true
            runCatching { serverSocket.close() }
            acceptThread.interrupt()
            pool.shutdownNow()
        }
    }
}
