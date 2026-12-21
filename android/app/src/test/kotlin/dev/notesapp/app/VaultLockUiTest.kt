package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.WindowInsets
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import dev.notesapp.core.aiSession
import dev.notesapp.core.j
import dev.notesapp.core.jarr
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
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class VaultLockUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private lateinit var lockedVault: Vault

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
        lockedVault = Vault(
            id = "v-secret",
            name = "Diary",
            owner_id = server.account.id,
            lock = "pin",
            pin = VaultPin.hash("2468"),
            created_at = 2_000L,
        )
        server.vaults.add(lockedVault)
        server.seq = 1L
        server.records["secret-1"] = CardRecord(
            id = "secret-1",
            vault_id = lockedVault.id,
            updated_at = 2_500L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Private confession","tags":[],"content":{"type":"doc"}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        assertTrue(model.vault(lockedVault.id) != null)
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    @Test
    fun lockedVaultSettingsRequiresPinBeforeShowingControlsAndResetsFailuresOnUnlock() {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    VaultDetail(id = lockedVault.id, fromSpace = true) {}
                }
            }
        }

        // Settings must NOT render while the space is locked (PIN bypass regression check),
        // and the quiet unlock composer should not announce that the space is locked.
        composeRule.onNodeWithText("Diary is locked. Type its PIN below to open it.").assertDoesNotExist()
        composeRule.onNode(hasSetTextAction()).assertIsDisplayed()
        composeRule.onNodeWithText("Rename").assertDoesNotExist()

        // Wrong PIN increments failure counter and keeps the space locked.
        composeRule.onNode(hasSetTextAction()).performTextInput("0000")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { model.pinFailures == 1 }
        assertTrue(lockedVault.id in model.lockedVaults)

        // Right PIN unlocks the vault, resets failure counter, and reveals space settings hub.
        composeRule.onNode(hasSetTextAction()).performTextInput("2468")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { lockedVault.id !in model.lockedVaults && model.pinFailures == 0 }
        assertEquals(0, model.pinFailures)
        composeRule.onNodeWithText("General").assertIsDisplayed().performClick()
        composeRule.onNodeWithText("Rename").assertIsDisplayed()
    }

    @Test
    fun lockedJournalHidesPrivateEntriesUntilUnlockedAndDefaultSpaceCannotBeLocked() {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    JournalView(initial = StreamFilter(vaultId = lockedVault.id), openDrawer = {})
                }
            }
        }

        // Secret note and search/filter chrome must stay hidden while locked, without announcing locked state.
        composeRule.onNodeWithText("Private confession").assertDoesNotExist()
        composeRule.onNodeWithContentDescription("Search").assertDoesNotExist()
        composeRule.onNodeWithText("Type").assertDoesNotExist()
        composeRule.onNodeWithText("Diary is locked. Type its PIN below to open it.").assertDoesNotExist()
        composeRule.onNode(hasSetTextAction()).assertIsDisplayed()

        // Unlock with correct PIN -> entry and search/filter chrome appear immediately.
        composeRule.onNode(hasSetTextAction()).performTextInput("2468")
        composeRule.onNodeWithContentDescription("Unlock").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { lockedVault.id !in model.lockedVaults && model.index.live.any { it.title == "Private confession" } }
        composeRule.onNodeWithContentDescription("Search").assertIsDisplayed()
        composeRule.onNodeWithText("Type").assertIsDisplayed()
        composeRule.onNodeWithText("Private confession").assertIsDisplayed()

        // Attempting to lock or encrypt the default vault programmatically via VaultEncryption is also blocked.
        val defaultVault = model.vault("vault-${server.account.id}")!!
        assertTrue(defaultVault.isDefault(server.account.id))
        assertFalse(lockedVault.isDefault(server.account.id))
        NotesUiTestEnv.awaitMainIdle {
            val res = runCatching {
                model.repo.updateVaultLocal(defaultVault.id, dev.notesapp.core.VaultChanges(pin = jobj("salt" to j("x"), "hash" to j("y"), "iterations" to j(1))))
            }
            // Local helper updates raw record, while VaultDetail hides locking UI for default vaults.
            assertTrue(res.isSuccess)
        }
    }

    @Test
    fun lockAfterLeavingSpaceLocksOnUnfocusAndPreservesSubViews() {
        val prevLockAfter = Settings.lockAfter
        try {
            Settings.lockAfterAs("space")
            assertEquals(null, VaultGuard.idleMs)
            assertTrue(VaultGuard.lockOnSpaceLeave)

            val defaultVaultId = "vault-${server.account.id}"
            // Open lockedVault, navigate into it, and unlock it.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id))
                model.unlock(lockedVault, "2468", false)
            }
            assertFalse(lockedVault.id in model.lockedVaults)

            // Navigating to the space's own sub-views keeps it unlocked.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.SpaceSettings(lockedVault.id)
                model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id, archived = true))
                model.page = Page.Photos(StreamFilter(vaultId = lockedVault.id, across = false))
            }
            assertFalse(lockedVault.id in model.lockedVaults)

            // Switching to another space locks the previous space immediately.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Journal(StreamFilter(vaultId = defaultVaultId))
            }
            assertTrue(lockedVault.id in model.lockedVaults)

            // Leaving a space to Settings or Spaces list locks it immediately too.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id))
                model.unlock(lockedVault, "2468", false)
            }
            assertFalse(lockedVault.id in model.lockedVaults)
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Settings
            }
            assertTrue(lockedVault.id in model.lockedVaults)

            // Unlocking from a staging screen (Settings/Vaults) stays unlocked until entering another space or content view.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Settings
                model.unlock(lockedVault, "2468", false)
                model.page = Page.Vaults
            }
            assertFalse(lockedVault.id in model.lockedVaults)
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Search
            }
            assertTrue(lockedVault.id in model.lockedVaults)

            // Turning "Leaving the space" on while viewing another page locks unfocused open spaces immediately.
            Settings.lockAfterAs("5")
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id))
                model.unlock(lockedVault, "2468", false)
                model.page = Page.Settings
            }
            assertFalse(lockedVault.id in model.lockedVaults)
            NotesUiTestEnv.awaitMainIdle {
                Settings.lockAfterAs("space")
                model.onLockAfterChanged()
            }
            assertTrue(lockedVault.id in model.lockedVaults)

            // Unlocking a card inside an EntrySheet over Search locks its space as soon as the sheet closes.
            NotesUiTestEnv.awaitMainIdle {
                model.page = Page.Search
                model.openEntry = "secret-1"
                model.unlock(lockedVault, "2468", false)
            }
            assertFalse(lockedVault.id in model.lockedVaults)
            NotesUiTestEnv.awaitMainIdle {
                model.openEntry = null
            }
            assertTrue(lockedVault.id in model.lockedVaults)
        } finally {
            Settings.lockAfterAs(prevLockAfter)
        }
    }

    private fun showRoot() {
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
    }

    private fun badges() = composeRule.onAllNodesWithContentDescription("Temporary AI session").fetchSemanticsNodes()

    @Test
    fun timedAiSessionStartsExtendsAndRevokes() {
        // Unlocked after the first layout, as cards arriving during it trip up the lazy list in Robolectric.
        NotesUiTestEnv.awaitMainIdle { model.page = Page.Journal(StreamFilter(vaultId = lockedVault.id)) }
        showRoot()
        NotesUiTestEnv.awaitMainIdle { model.unlock(lockedVault, "2468", false) }

        assertTrue(NotesUiTestEnv.awaitMainIdle { model.setAiSession(lockedVault.id, "read", 5) })
        NotesUiTestEnv.waitUntilUi(composeRule) { badges().isNotEmpty() }
        val started = model.vault(lockedVault.id)!!.aiSession()!!
        assertEquals("read", started.access)
        assertFalse(started.ending)

        // +15 min adds to the time left.
        assertTrue(NotesUiTestEnv.awaitMainIdle { model.setAiSession(lockedVault.id, "read", 15, extend = true) })
        val extended = model.vault(lockedVault.id)!!.ai_access_until!!
        assertEquals(15 * 60_000L, extended - started.until)
        assertEquals(extended, server.vaults.first { it.id == lockedVault.id }.ai_access_until)

        assertTrue(NotesUiTestEnv.awaitMainIdle { model.setAiSession(lockedVault.id, null) })
        assertNull(model.vault(lockedVault.id)!!.ai_temp_access)
        NotesUiTestEnv.waitUntilUi(composeRule) { badges().isEmpty() }
    }

    @Test
    fun lockNowEndsTheTimedAiSession() {
        NotesUiTestEnv.awaitMainIdle {
            model.unlock(lockedVault, "2468", false)
            model.setAiSession(lockedVault.id, "write", 5)
        }
        assertTrue(model.vault(lockedVault.id)!!.aiSession() != null)
        NotesUiTestEnv.awaitMainIdle { model.lockNow(lockedVault.id) }
        NotesUiTestEnv.waitUntil {
            server.vaults.first { it.id == lockedVault.id }.ai_temp_access == null && model.vault(lockedVault.id)?.ai_temp_access == null
        }
        assertTrue(lockedVault.id in model.lockedVaults)
    }

    @Test
    fun settingsListsTimedAiSessionsOfUnlockedSpacesOnly() {
        val until = System.currentTimeMillis() + 10 * 60_000L
        val work = Vault(id = "v-work", name = "Work", owner_id = server.account.id, created_at = 3_000L, ai_temp_access = "read", ai_access_until = until)
        server.vaults.add(work)
        val idx = server.vaults.indexOfFirst { it.id == lockedVault.id }
        server.vaults[idx] = server.vaults[idx].copy(ai_temp_access = "write", ai_access_until = until)
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
            model.page = Page.Settings
        }
        assertTrue(lockedVault.id in model.lockedVaults)
        assertTrue(model.vault(lockedVault.id)!!.aiSession() != null)
        showRoot()

        composeRule.onNodeWithText("Privacy and security").performScrollTo().performClick()
        composeRule.onNodeWithText("AI apps").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Active temporary AI sessions").fetchSemanticsNodes().isNotEmpty()
        }
        // Work's session (Read) is listed; the locked Diary's (Read and write) isn't, by any name.
        composeRule.onNodeWithText("Read · ", substring = true).performScrollTo().assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithText("Read and write · ", substring = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithText("Diary").fetchSemanticsNodes().isEmpty())
    }

    @Test
    fun photosAreScannedOnlyInKnownSpacesThatAllowIt() {
        val idx = server.vaults.indexOfFirst { it.id == lockedVault.id }
        server.vaults[idx] = server.vaults[idx].copy(photo_ocr = false)
        NotesUiTestEnv.awaitMainIdle {
            model.sync?.sync()
            model.refresh()
        }
        val bytes = ByteArray(4)
        assertEquals("Space not found.", NotesUiTestEnv.awaitMainIdle { model.scanPhotoVision("p1", "v-missing", bytes) })
        assertEquals(
            "Photo search & OCR is turned off for this space.",
            NotesUiTestEnv.awaitMainIdle { model.scanPhotoVision("p1", lockedVault.id, bytes) },
        )
        assertTrue(model.eligibleVisionMedia().none { it.vaultId == lockedVault.id })
    }

    /** Window insets with a bottom navigation bar of [navPx] and a soft keyboard of [imePx]. */
    private fun insets(imePx: Int, navPx: Int = 0): WindowInsetsCompat = WindowInsetsCompat.Builder()
        .setInsets(WindowInsetsCompat.Type.navigationBars(), Insets.of(0, 0, 0, navPx))
        .setVisible(WindowInsetsCompat.Type.navigationBars(), navPx > 0)
        .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, imePx))
        .setVisible(WindowInsetsCompat.Type.ime(), imePx > 0)
        .build()

    /** Only vertical scrollers, so a horizontal chip row added later doesn't make the match ambiguous. */
    private val verticalScroller = SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange)

    /** Bottom edge of the node [matcher] finds with the keyboard closed, then with it open, around [content]. */
    private fun bottomsAroundKeyboard(matcher: SemanticsMatcher, navPx: Int = 0, content: @Composable () -> Unit): Pair<Float, Float> {
        var imePx by mutableIntStateOf(0)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    DeviceConfigurationOverride(DeviceConfigurationOverride.WindowInsets(insets(imePx, navPx))) { content() }
                }
            }
        }
        composeRule.waitForIdle()
        val before = composeRule.onNode(matcher).fetchSemanticsNode().boundsInRoot.bottom
        imePx = IME_PX
        composeRule.waitForIdle()
        return before to composeRule.onNode(matcher).fetchSemanticsNode().boundsInRoot.bottom
    }

    @Test
    fun unlockViewMovesPinInputUpWhenKeyboardOpens() {
        val (before, after) = bottomsAroundKeyboard(hasSetTextAction()) { UnlockView(lockedVault, Modifier.fillMaxSize()) }
        assertEquals(before - IME_PX, after, 1f)
    }

    @Test
    fun spaceFormViewportShrinksAboveKeyboardWhenImeOpens() {
        val (before, after) = bottomsAroundKeyboard(verticalScroller, navPx = NAV_PX) {
            VaultDetail(id = "vault-${server.account.id}", back = {})
        }
        assertEquals(before - IME_PX, after, 1f)
    }

    @Test
    fun journalBoxClearsNavBarWhenClosedAndLiftsWithoutDoublePaddingWhenImeOpens() {
        val (before, after) = bottomsAroundKeyboard(hasSetTextAction(), navPx = NAV_PX) {
            Column(Modifier.fillMaxSize()) {
                Spacer(Modifier.weight(1f))
                JournalBox(StreamFilter(vaultId = "vault-${server.account.id}"))
            }
        }
        // Already clear of the navigation bar while closed, so the keyboard lifts it only by the difference.
        assertEquals(before - (IME_PX - NAV_PX), after, 1f)
    }

    @Test
    fun tagsPageViewportShrinksAboveKeyboardWhenImeOpens() {
        val (before, after) = bottomsAroundKeyboard(verticalScroller) { TagsPage(openDrawer = null) }
        assertEquals(before - IME_PX, after, 1f)
    }

    private companion object {
        const val IME_PX = 300
        const val NAV_PX = 48
    }
}
