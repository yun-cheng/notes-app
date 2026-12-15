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
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultCrypto
import dev.notesapp.core.VaultKeys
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
class VaultEncryptionUiTest {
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
    fun encryptSpaceFromVaultDetailRecodesServerRecordsLocksAndRecoversViaKey() {
        val vault = Vault(id = "v-treasure", name = "Treasure", owner_id = server.account.id, created_at = 2_000L)
        server.vaults.add(vault)
        server.seq = 1L
        server.records["card-map"] = CardRecord(
            id = "card-map",
            vault_id = vault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Gold map","tags":[],"content":{"type":"doc"}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.SpaceSettings(vault.id)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // Select End-to-End Encrypted tier in PrivacyTierPicker, enter PIN, and confirm.
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Make private").performScrollTo().performClick()
        composeRule.onNodeWithText("End-to-End Encrypted").performScrollTo().performClick()
        composeRule.onNodeWithText("PIN").performScrollTo()
        val pinNode = composeRule.onNode(
            hasSetTextAction() and androidx.compose.ui.test.hasAnyDescendant(androidx.compose.ui.test.hasText("PIN")),
            useUnmergedTree = true,
        )
        pinNode.performScrollTo().performTextInput("2468")
        composeRule.onNodeWithText("Encrypt space").performScrollTo().performClick()

        // Argon2id key derivation (19 MiB pure Kotlin in Robolectric) + PBKDF2 runs on Default dispatcher -> allow generous timeout.
        NotesUiTestEnv.waitUntilUi(composeRule, timeoutMs = 45_000L) {
            if (model.toast?.message?.contains("Couldn") == true || model.toast?.message?.contains("right") == true) {
                error("Encryption error toast: ${model.toast?.message}")
            }
            composeRule.onAllNodesWithText("Save this recovery key").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Copy").performClick()
        val recoveryKey = assertNotNull(
            context.getSystemService(ClipboardManager::class.java)?.primaryClip?.getItemAt(0)?.text?.toString(),
        )
        assertTrue(recoveryKey.contains("-"))
        composeRule.onNodeWithText("I saved it").performClick()

        // Wait until cards have been recoded and synced encrypted to the backend.
        NotesUiTestEnv.waitUntilUi(composeRule, timeoutMs = 15_000L) {
            val rec = server.records["card-map"]
            val v = server.vaults.firstOrNull { it.id == vault.id }
            v?.isEncrypted == true && rec != null && VaultCrypto.isEncrypted(rec.payload) && !("Gold map" in rec.payload)
        }

        // Lock space now and switch to its journal stream -> card must be hidden behind quiet UnlockView.
        composeRule.onNodeWithText("Lock now").performScrollTo().performClick()
        composeRule.runOnUiThread { model.page = Page.Journal(StreamFilter(vaultId = vault.id)) }
        composeRule.onNodeWithText("Treasure is locked. Type its PIN below to open it.").assertDoesNotExist()
        composeRule.onNode(hasSetTextAction()).assertIsDisplayed()
        composeRule.onNodeWithText("Gold map").assertDoesNotExist()

        // Use Forgot PIN? -> recovery key -> new PIN ("9753") to regain access.
        composeRule.onNodeWithContentDescription("More options").performClick()
        composeRule.onNodeWithText("Forgot PIN?").performClick()
        composeRule.onNode(hasSetTextAction()).performTextInput(recoveryKey)
        composeRule.onNodeWithContentDescription("Next").performClick()

        composeRule.onNodeWithText("Now type a new PIN for it below.").assertIsDisplayed()
        composeRule.onNode(hasSetTextAction()).performTextInput("9753")
        composeRule.onNodeWithContentDescription("Unlock").performClick()

        NotesUiTestEnv.waitUntilUi(composeRule, timeoutMs = 15_000L) {
            vault.id !in model.lockedVaults && model.index.live.any { it.title == "Gold map" }
        }
        composeRule.onNodeWithText("Gold map").assertIsDisplayed()
    }

    @Test
    fun hiddenEncryptedSpaceStaysHiddenUntilUnlockedViaHiddenSpacePage() {
        val createdEnc = VaultKeys.create("4321", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        val hiddenVault = Vault(
            id = "v-hidden",
            name = "Vault Nine",
            owner_id = server.account.id,
            lock = "pin",
            hidden = true,
            encryption = createdEnc.encryption,
            created_at = 3_000L,
        )
        server.vaults.add(hiddenVault)
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Vaults

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        composeRule.onNodeWithText("Spaces").assertIsDisplayed()
        assertFalse(model.shownVaults.any { it.id == hiddenVault.id })
        composeRule.onNodeWithText("Vault Nine").assertDoesNotExist()

        composeRule.onNodeWithText("Open a hidden space").performScrollTo().performClick()
        composeRule.onNode(hasSetTextAction()).performTextInput("4321")
        composeRule.onNodeWithText("Unlock").performClick()

        NotesUiTestEnv.waitUntilUi(composeRule, timeoutMs = 15_000L) {
            hiddenVault.id !in model.lockedVaults &&
                model.shownVaults.any { it.id == hiddenVault.id } &&
                composeRule.onAllNodesWithText("Vault Nine").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(0, model.pinFailures)
        composeRule.onNodeWithText("Vault Nine").performScrollTo().assertIsDisplayed()
    }
}
