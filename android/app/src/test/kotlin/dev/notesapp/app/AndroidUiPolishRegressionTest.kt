package dev.notesapp.app

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.pm.ActivityInfo
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Doc
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultPin
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Regression tests for the Android Phone & Tablet UI/UX polish sprint (run 51418723020 audit). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class AndroidUiPolishRegressionTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        KeptPlaces.clearForTest()
        context = ApplicationProvider.getApplicationContext()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        KeptPlaces.clearForTest()
        if (::model.isInitialized) NotesUiTestEnv.tearDown(model, server)
    }

    private fun contrastRatio(a: androidx.compose.ui.graphics.Color, b: androidx.compose.ui.graphics.Color): Double {
        val l1 = maxOf(a.luminance(), b.luminance())
        val l2 = minOf(a.luminance(), b.luminance())
        return (l1 + 0.05) / (l2 + 0.05)
    }

    @Test
    fun turningThePhoneOrGoingDarkDoesNotRebuildTheScreen() {
        @Suppress("DEPRECATION")
        val handled = context.packageManager.getActivityInfo(ComponentName(context, MainActivity::class.java), 0).configChanges
        for (change in listOf(ActivityInfo.CONFIG_ORIENTATION, ActivityInfo.CONFIG_SCREEN_SIZE, ActivityInfo.CONFIG_UI_MODE, ActivityInfo.CONFIG_KEYBOARD_HIDDEN)) {
            assertTrue(handled and change != 0, "a half-typed form would be lost on change $change")
        }
    }

    @Test
    @Config(qualifiers = "w1000dp-h1000dp")
    fun turningThePhoneKeepsWhatsHalfTypedAndBackStillClosesIt() {
        model = NotesUiTestEnv.createModel(context, server)
        var width by mutableStateOf(400.dp)
        lateinit var back: OnBackPressedDispatcher
        composeRule.setContent {
            back = LocalOnBackPressedDispatcherOwner.current!!.onBackPressedDispatcher
            NotesTheme { CompositionLocalProvider(LocalModel provides model) { Box(Modifier.width(width)) { Root() } } }
        }
        fun turn() {
            for (w in listOf(900.dp, 400.dp)) {
                width = w
                composeRule.waitForIdle()
                composeRule.onNodeWithText("Half typed").assertExists()
            }
        }

        // In the page itself.
        composeRule.runOnIdle { model.page = Page.Vaults }
        composeRule.onNodeWithText("New space").performScrollTo().performClick()
        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("Half typed")
        turn()

        // And over it, where Back still closes the form first, not the page under it.
        composeRule.runOnIdle { model.page = Page.Photos(); model.openNewSpace = true }
        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("Half typed")
        turn()
        composeRule.runOnIdle { back.onBackPressed() }
        composeRule.waitForIdle()
        assertTrue(!model.openNewSpace && model.page == Page.Photos())
    }

    @Test
    fun darkColorSchemeOutlineMeetsNonTextContrastAgainstSurface() {
        var outlineContrast = 0.0
        composeRule.setContent {
            NotesTheme(dark = true, syncActivityBars = false) {
                outlineContrast = contrastRatio(MaterialTheme.colorScheme.outline, MaterialTheme.colorScheme.surface)
            }
        }
        composeRule.waitForIdle()
        assertTrue(outlineContrast >= 3.0, "Expected dark outline contrast >= 3.0:1 against surface, got $outlineContrast")
    }

    @Test
    fun searchPageHidesCloseWhenEmptyAndAwaitsIndexForResults() {
        val vaultId = "vault-${server.account.id}"
        val contentJson = Doc.fromText("Weekly launch plan details").toString()
        server.putRecord(
            id = "card-plan-1",
            vaultId = vaultId,
            payload = """{"id":"card-plan-1","type":"note","title":"Launch plan","content":$contentJson,"tags":[],"vaultId":"$vaultId","createdAt":1700000000000,"updatedAt":1700000000000,"deleted":false}""",
            updatedAt = 1_700_000_000_000L,
        )
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    SearchPage(openDrawer = null)
                }
            }
        }
        composeRule.waitForIdle()
        // Empty search must not show the × clear button.
        composeRule.onNodeWithContentDescription("Close search").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("plan")
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Launch plan", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithContentDescription("Close search").assertIsDisplayed()
        composeRule.onAllNodesWithText("No results for", substring = true).assertCountEquals(0)
        // Category chips render directly without zero-count placeholders.
        composeRule.onNodeWithText("Notes 1").assertIsDisplayed()
        composeRule.onNodeWithText("Archived").assertIsDisplayed()
    }

    @Test
    fun todoComposerShowsDueTodayAndUpcomingPlaceholdersAndHidesSoloChatItems() {
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    JournalBox(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Add a todo due today…").assertIsDisplayed()

        // Solo Personal space '+' menu omits chat-only live location & ephemeral options.
        composeRule.onNodeWithContentDescription("Add · writing todos").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Photo or video").assertIsDisplayed()
        composeRule.onNodeWithText("Share live location…").assertDoesNotExist()
        composeRule.onNodeWithText("View once").assertDoesNotExist()
        composeRule.onNodeWithText("Disappearing timer…").assertDoesNotExist()
    }

    @Test
    fun unlockViewShowsLockGateWithoutForbiddenBannerAndKeepsPinContracts() {
        val pinHash = runBlocking { VaultPin.hash("1234") }
        val lockedVault = Vault(
            id = "v-diary",
            name = "Diary",
            owner_id = server.account.id,
            role = "owner",
            lock = "pin",
            pin = pinHash,
            created_at = 1_000L,
        )
        server.vaults.add(lockedVault)
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    UnlockView(lockedVault, Modifier.fillMaxSize())
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Diary").assertIsDisplayed()
        composeRule.onNodeWithText("PIN protected").assertIsDisplayed()
        composeRule.onNodeWithText("PIN").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("More options").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Unlock").assertDoesNotExist()
        composeRule.onNodeWithText("Diary is locked. Type its PIN below to open it.").assertDoesNotExist()

        composeRule.onNode(hasSetTextAction()).performTextInput("1234")
        composeRule.waitForIdle()
        composeRule.onNodeWithContentDescription("Unlock").assertIsDisplayed()
    }

    @Test
    fun disguisedLockedVaultDoesNotRevealLockGate() {
        val pinHash = runBlocking { VaultPin.hash("1234") }
        val disguisedVault = Vault(
            id = "v-disguised",
            name = "Secret",
            owner_id = server.account.id,
            role = "owner",
            lock = "pin",
            pin = pinHash,
            locked_display = dev.notesapp.core.LockedDisplay(style = "disguise", name = "Recipes"),
            created_at = 1_000L,
        )
        server.vaults.add(disguisedVault)
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    UnlockView(disguisedVault, Modifier.fillMaxSize())
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("PIN protected").assertDoesNotExist()
        composeRule.onNodeWithText("End-to-end encrypted").assertDoesNotExist()
        composeRule.onNodeWithText("Secret").assertDoesNotExist()
        composeRule.onNodeWithText("PIN").assertIsDisplayed()
    }

    @Test
    fun stickerMakerShowsAllCutoutChipsAndInputFields() {
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    Box(Modifier.fillMaxSize()) {
                        StickerMakerDialog(onDismiss = {}, onCreated = { _, _, _ -> })
                    }
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Make a sticker").assertIsDisplayed()
        composeRule.onNodeWithText("Original").assertIsDisplayed()
        composeRule.onNodeWithText("Emoji").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Search label").performScrollTo().assertIsDisplayed()
    }
}
