package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CallSession
import dev.notesapp.core.CardRecord
import dev.notesapp.core.Doc
import dev.notesapp.core.LockedDisplay
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultKeys
import dev.notesapp.core.VaultPin
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class AndroidHardeningRegressionTest {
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
    fun hiddenLockedSpaceSuppressesIncomingCallAndLockedCallRequiresPin() {
        val pinHash = VaultPin.hash("1234")
        val hiddenVault = Vault(
            id = "v-hidden-call",
            name = "Covert Ops",
            owner_id = server.account.id,
            lock = "pin",
            pin = pinHash,
            hidden = true,
            created_at = 2_000L,
        )
        val disguisedVault = Vault(
            id = "v-disguised-call",
            name = "Real Private Space",
            owner_id = server.account.id,
            lock = "pin",
            pin = pinHash,
            locked_display = LockedDisplay(style = "disguise", name = "Recipes"),
            created_at = 3_000L,
        )
        server.vaults.add(hiddenVault)
        server.vaults.add(disguisedVault)
        model = NotesUiTestEnv.createModel(context, server)

        val hiddenCall = CallSession(
            id = "call-hidden",
            vaultId = hiddenVault.id,
            vaultName = hiddenVault.name,
            kind = "voice",
            state = "ringing",
            createdBy = "u-other",
            creatorName = "Alice",
            createdAt = System.currentTimeMillis(),
        )
        val lockedCall = CallSession(
            id = "call-locked",
            vaultId = disguisedVault.id,
            vaultName = disguisedVault.name,
            kind = "voice",
            state = "ringing",
            createdBy = "u-other",
            creatorName = "Bob",
            createdAt = System.currentTimeMillis(),
        )

        composeRule.runOnUiThread {
            model.calls.activeCalls = listOf(hiddenCall)
        }
        assertNull(model.calls.incomingCall, "Hidden locked space call must never ring or surface as incomingCall")

        composeRule.runOnUiThread {
            model.calls.activeCalls = listOf(hiddenCall, lockedCall)
        }
        assertEquals("call-locked", model.calls.incomingCall?.id)

        // Attempting to open green room or join a locked space's call must route to unlock, never open/join.
        composeRule.runOnUiThread {
            model.calls.openGreenRoom(CallGreenRoomTarget.Join(lockedCall, initialVideo = false))
        }
        assertNull(model.calls.greenRoom)
        assertEquals(Page.forSpace(disguisedVault, locked = true), model.page)

        val beforeJoinRequests = server.requests.size
        composeRule.runOnUiThread {
            model.calls.joinCall(lockedCall.id, withVideo = false)
        }
        composeRule.waitForIdle()
        assertNull(model.calls.currentCall)
        assertFalse(server.requests.drop(beforeJoinRequests).any { it.second.contains("/join") })
    }

    @Test
    fun mediaViewerDismissesImmediatelyWhenVaultLocks() {
        val pinHash = VaultPin.hash("2468")
        val privateVault = Vault(
            id = "v-priv-media",
            name = "Private Photos",
            owner_id = server.account.id,
            lock = "pin",
            pin = pinHash,
            created_at = 2_000L,
        )
        server.vaults.add(privateVault)
        server.seq = 1L
        server.records["card-photo"] = CardRecord(
            id = "card-photo",
            vault_id = privateVault.id,
            updated_at = 3_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Secret Pic","tags":[],"content":{"type":"doc","content":[{"type":"photo","attrs":{"id":"photo-1"}}]}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync(); model.openVault(privateVault.id) }
        NotesUiTestEnv.waitUntil { model.card("card-photo") != null }
        val card = assertNotNull(model.card("card-photo"))

        var dismissed = false
        var showViewer by mutableStateOf(true)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    if (showViewer) {
                        MediaViewer(
                            media = listOf(Doc.Media.Photo("photo-1")),
                            start = "photo-1",
                            vaultId = privateVault.id,
                            entries = mapOf("photo-1" to card),
                        ) {
                            dismissed = true
                            showViewer = false
                        }
                    }
                }
            }
        }
        composeRule.waitForIdle()
        assertFalse(dismissed)

        composeRule.runOnUiThread { model.lockAll() }
        NotesUiTestEnv.waitUntilUi(composeRule) { dismissed && !showViewer }
        assertTrue(dismissed)
    }

    @Test
    fun searchPageAndVaultNamesMaskLockedDisguisedSpacesAndHideLockedHiddenSpaces() {
        val pinHash = VaultPin.hash("1111")
        val disguised = Vault(
            id = "v-disguise",
            name = "Top Secret Diary",
            owner_id = server.account.id,
            lock = "pin",
            pin = pinHash,
            locked_display = LockedDisplay(style = "disguise", name = "Grocery List"),
            created_at = 2_000L,
        )
        val hidden = Vault(
            id = "v-hidden-search",
            name = "Ghost Vault",
            owner_id = server.account.id,
            lock = "pin",
            pin = pinHash,
            hidden = true,
            created_at = 3_000L,
        )
        server.vaults.add(disguised)
        server.vaults.add(hidden)
        server.seq = 1L
        server.records["c-shared"] = CardRecord(
            id = "c-shared",
            vault_id = server.vaults.first().id,
            updated_at = 4_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Shared note","tags":[],"content":{"type":"doc"}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntil { model.card("c-shared") != null }
        model.page = Page.Search

        // Verify AppModel.vaultNames masks locked disguised vaults and omits locked hidden vaults.
        val fakeCardInDisguised = model.card("c-shared")!!.copy(vaultId = disguised.id)
        assertEquals(listOf("Grocery List"), model.vaultNames(fakeCardInDisguised))
        val fakeCardInHidden = model.card("c-shared")!!.copy(vaultId = hidden.id)
        assertEquals(emptyList(), model.vaultNames(fakeCardInHidden))

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
        // Initial spaces pills show disguised name, never real name.
        composeRule.onNodeWithText("Grocery List").assertIsDisplayed()
        composeRule.onNodeWithText("Top Secret Diary").assertDoesNotExist()
        composeRule.onNodeWithText("Ghost Vault").assertDoesNotExist()

        // Searching by real name must NOT match the locked disguised space.
        composeRule.onNode(hasSetTextAction()).performTextInput("Top Secret")
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Top Secret Diary").assertDoesNotExist()
        composeRule.onNodeWithText("Grocery List").assertDoesNotExist()

        // Searching by disguise name matches it cleanly.
        composeRule.onNode(hasSetTextAction()).performTextReplacement("Grocery")
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Grocery List").assertIsDisplayed()
    }

    @Test
    fun docEditorReconcilesExternalUndoAndEntrySheetDiscardsVaultMove() {
        val secondVault = Vault(
            id = "v-work",
            name = "Work",
            owner_id = server.account.id,
            created_at = 2_000L,
        )
        server.vaults.add(secondVault)
        server.seq = 1L
        val originalVaultId = server.vaults.first().id
        server.records["c-edit"] = CardRecord(
            id = "c-edit",
            vault_id = originalVaultId,
            updated_at = 3_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Meeting","tags":[],"content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Initial line"}]}]}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntil { model.card("c-edit") != null }
        model.openEntry = "c-edit"

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Initial line").fetchSemanticsNodes().isNotEmpty()
        }

        // External body update (e.g., Undo / Version restore / Remote sync) must reconcile into DocEditor.
        NotesUiTestEnv.awaitMainIdle {
            model.repo.update("c-edit") { it.withContent(Doc.fromText("Restored line")) }
            model.refresh()
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Restored line").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Restored line").assertIsDisplayed()

        // Moving the card to another vault marks EntrySheet dirty and Discard moves it back to originalVaultId.
        NotesUiTestEnv.awaitMainIdle {
            model.repo.move("c-edit", secondVault.id)
            model.refresh()
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.card("c-edit")?.vaultId == secondVault.id &&
                composeRule.onAllNodesWithText("Discard").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Discard").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.openEntry == null && model.card("c-edit")?.vaultId == originalVaultId
        }
        assertEquals(originalVaultId, model.card("c-edit")?.vaultId)
    }

    @Test
    fun entrySheetFlushesUnsavedTitleBeforeEncryptedVaultLocks() {
        val enc = VaultKeys.create("4321", VaultKeys.Kdf(memory = 64, iterations = 1, parallelism = 1))
        val e2eeVault = Vault(
            id = "v-e2ee-flush",
            name = "Vault Lock Flush",
            owner_id = server.account.id,
            lock = "pin",
            encryption = enc.encryption,
            created_at = 2_000L,
        )
        server.vaults.add(e2eeVault)
        model = NotesUiTestEnv.createModel(context, server)

        // Unlock E2EE vault and create a note inside it.
        val cardId = NotesUiTestEnv.awaitMainIdle {
            model.repo.keyring.set(e2eeVault.id, enc.key)
            model.openVault(e2eeVault.id)
            val created = model.repo.createNote(title = "Original Title", vaultId = e2eeVault.id)
            model.refresh()
            created.id
        }
        model.openEntry = cardId

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Original Title").fetchSemanticsNodes().isNotEmpty()
        }

        // Type a new title and IMMEDIATELY lockAll() before the 400ms debounce expires.
        composeRule.onNode(hasSetTextAction() and hasText("Original Title")).performTextReplacement("Flushed Before Lock")
        composeRule.runOnUiThread { model.lockAll() }

        // Wait for before-lock flush + key forget to complete, then re-unlock and verify the title persisted!
        NotesUiTestEnv.waitUntilUi(composeRule) {
            e2eeVault.id in model.lockedVaults && model.repo.keyring.key(e2eeVault.id) == null
        }
        NotesUiTestEnv.awaitMainIdle {
            model.repo.keyring.set(e2eeVault.id, enc.key)
            model.openVault(e2eeVault.id)
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.card(cardId)?.title == "Flushed Before Lock"
        }
        assertEquals("Flushed Before Lock", model.card(cardId)?.title)
    }

    @Test
    fun readBoundedCapsStreamsAndCrossSpaceReplyDoesNotLeakPrivateQuote() {
        // Bounded stream reader enforces maxBytes without OOM.
        assertNull(ByteArrayInputStream(ByteArray(1024)).readBounded(512))
        assertEquals(1024, ByteArrayInputStream(ByteArray(1024)).readBounded(1024)?.size)

        val spaceA = Vault(id = "v-alpha", name = "Alpha", owner_id = server.account.id, created_at = 2_000L)
        val spaceB = Vault(id = "v-beta", name = "Beta", owner_id = server.account.id, created_at = 3_000L)
        server.vaults.add(spaceA)
        server.vaults.add(spaceB)
        server.seq = 1L
        server.records["c-alpha"] = CardRecord(
            id = "c-alpha",
            vault_id = spaceA.id,
            updated_at = 4_000L,
            deleted = false,
            seq = 1L,
            payload = """{"type":"note","title":"Alpha Secret","tags":[],"content":{"type":"doc"}}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntil { model.card("c-alpha") != null }
        val alphaCard = assertNotNull(model.card("c-alpha"))

        // View Space B, then set replyingTo pointing at Alpha's card -> Space B's composer must NOT show or attach Alpha's quote.
        composeRule.runOnUiThread {
            model.page = Page.Journal(StreamFilter(vaultId = spaceB.id))
        }
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.runOnUiThread {
            model.startReply(alphaCard, quote = "Sensitive Alpha quote")
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Sensitive Alpha quote", substring = true).assertDoesNotExist()
        composeRule.onNode(hasSetTextAction()).performTextInput("Note in Beta")
        composeRule.onNodeWithContentDescription("Save").performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.index.live.any { it.vaultId == spaceB.id && it.displayTitle.contains("Note in Beta") }
        }
        val betaCard = model.index.live.first { it.vaultId == spaceB.id && it.displayTitle.contains("Note in Beta") }
        assertNull(betaCard.replyTo, "Cross-space replyTo from Space A must not leak into Space B")

        // From a cross-space view (`filter.vaultId == null`, e.g., Today), replying to Alpha's card routes the reply into Alpha, not Quick Notes.
        composeRule.runOnUiThread {
            model.page = Page.Journal(StreamFilter(status = StreamFilter.TodoStatus.today, across = true))
        }
        composeRule.waitForIdle()
        composeRule.runOnUiThread {
            model.startReply(alphaCard, quote = "Follow up on Alpha")
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Follow up on Alpha", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNode(hasSetTextAction()).performTextInput("Reply from All view")
        composeRule.onNodeWithContentDescription("Save").performClick()

        NotesUiTestEnv.waitUntilUi(composeRule) {
            model.index.live.any { it.displayTitle.contains("Reply from All view") }
        }
        val routedReply = model.index.live.first { it.displayTitle.contains("Reply from All view") }
        assertEquals(spaceA.id, routedReply.vaultId)
        assertEquals(alphaCard.id, routedReply.replyTo?.id)
    }
}
