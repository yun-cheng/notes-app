package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Account
import dev.notesapp.core.CardRecord
import dev.notesapp.core.Entry
import dev.notesapp.core.SaveOptions
import dev.notesapp.core.SessionInfo
import dev.notesapp.core.SyncEngine
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultKeys
import dev.notesapp.core.VaultPin
import dev.notesapp.core.j
import dev.notesapp.core.jobj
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
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SyncAndRescueUiTest {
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
    fun pushConflictSavesConflictCopyAndSyncsBothToBackend() = NotesUiTestEnv.awaitMainIdle {
        val opts = SaveOptions(vaultId = "notes-u-demo")
        model.save(listOf(Entry(Entry.Kind.note, title = "Version A", content = dev.notesapp.core.Doc.fromText("alpha"), tags = emptyList())), opts)
        model.refresh()
        model.sync?.sync()
        model.sync?.settled()
        assertEquals(1, server.records.size)

        val card = model.index.live.single { it.title == "Version A" }
        // Remote card edited simultaneously -> server flags next push as conflict.
        server.records[card.id] = CardRecord(
            id = card.id,
            vault_id = card.vaultId,
            updated_at = card.updatedAt + 60_000,
            deleted = false,
            seq = ++server.seq,
            payload = """{"type":"note","title":"Remote B","tags":[],"content":{"type":"doc"}}""",
        )
        server.conflictOnNextPush = true

        model.repo.update(card.id) { it.withTitle("Local C") }
        model.sync?.sync()
        model.sync?.settled()
        model.refresh()

        assertTrue(model.index.live.any { it.title == "Remote B" })
        assertTrue(model.index.live.any { it.title == "Local C (conflict copy)" })
    }

    @Test
    fun lostAccessRescuesPlainDirtyCardsAndNeverLeaksEncryptedDirtyCards() = NotesUiTestEnv.awaitMainIdle {
        val plainShared = Vault(id = "v-plain", name = "Team", owner_id = "u2", created_at = 2L, role = "editor")
        val createdEnc = VaultKeys.create("9999", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        val encShared = Vault(
            id = "v-enc",
            name = "Secret team",
            owner_id = "u2",
            created_at = 3L,
            role = "editor",
            lock = "pin",
            encryption = createdEnc.encryption,
        )
        server.vaults.addAll(listOf(plainShared, encShared))
        model.sync?.sync()
        model.refresh()
        assertTrue(model.unlock(encShared, "9999", false))

        // Simulate offline local edits before losing access to plainShared & encShared becoming withheld.
        server.forceStatusOnSync = 503
        model.repo.createNote(title = "Plain unsynced", vaultId = plainShared.id)
        model.repo.createNote(title = "Encrypted secret", vaultId = encShared.id)
        model.refresh()
        server.forceStatusOnSync = null

        server.vaults.removeAll { it.id == plainShared.id }
        val withheldEnc = encShared.copy(withheld = true)
        server.vaults[server.vaults.indexOfFirst { it.id == encShared.id }] = withheldEnc

        model.sync?.sync()
        model.refresh()

        assertTrue(model.index.live.any { it.vaultId == "vault-u-demo" && it.title == "Plain unsynced (rescued copy)" })
        assertFalse(model.index.live.any { "Encrypted secret" in it.title })
    }

    @Test
    fun server401ShowsSessionEndedBannerInRootUiAndAccountSwitchIsolatesData() {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // 401 from /api/sync/pull transitions SyncEngine to signedOut and renders SessionBanner.
        server.forceStatusOnSync = 401
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.syncStatus.state == SyncEngine.State.signedOut }
        composeRule.onNodeWithText("Sign in again").assertIsDisplayed()

        // Create a local note under account A, then switch to account B -> account A's note stays isolated.
        server.forceStatusOnSync = null
        NotesUiTestEnv.awaitMainIdle {
            model.save(listOf(Entry(Entry.Kind.note, title = "Account A secret", content = dev.notesapp.core.Doc.empty, tags = emptyList())), SaveOptions(vaultId = "notes-u-demo"))
            model.refresh()
        }
        assertTrue(model.index.live.any { it.title == "Account A secret" })

        val accountB = Account(id = "u-second", email = "b@example.com", name = "Account B")
        val vaultsB = listOf(Vault(id = "notes-u-second", name = "Quick notes", owner_id = accountB.id, created_at = 10L))
        server.account = accountB
        server.vaults = vaultsB.toMutableList()
        context.deleteDatabase("notes-${accountB.id}.sqlite")
        composeRule.runOnUiThread {
            model.signedIn(SessionInfo(accountB, vaultsB), token = "token-b")
        }

        NotesUiTestEnv.waitUntilUi(composeRule) { model.accountId == accountB.id && model.loaded }
        assertFalse(model.index.live.any { it.title == "Account A secret" })
    }
}
