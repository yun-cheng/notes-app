package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CallSession
import dev.notesapp.core.Card
import dev.notesapp.core.CardRecord
import dev.notesapp.core.DetectedFace
import dev.notesapp.core.Doc
import dev.notesapp.core.FaceBox
import dev.notesapp.core.FeedReadOutbox
import dev.notesapp.core.FeedReads
import dev.notesapp.core.PeopleData
import dev.notesapp.core.PersonRecord
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.VaultKeys
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.str
import dev.notesapp.core.with
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class AndroidAuditAppRegressionTest {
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
        if (::model.isInitialized) NotesUiTestEnv.tearDown(model, server)
        else server.close()
    }

    @Test
    fun settingsReadFeedIdsPreserveOrderAndAccountPrefsAreIsolated() {
        Settings.init(context)
        // As an earlier version left them: in the order read, without their times.
        context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit()
            .putString("readFeedIdsOrdered:acc-order", (1..2000).joinToString("\n") { "card-$it" }).commit()
        val earlier = Settings.feedReadTimes("acc-order")
        assertEquals(2000, earlier.size)
        val marked = assertNotNull(FeedReads.markRead(earlier, "card-new", 1_766_900_000_000L))
        Settings.saveFeedReadTimes("acc-order", marked.times)
        val loaded = Settings.feedReadTimes("acc-order")
        assertEquals(2000, loaded.size)
        assertFalse("card-1" in loaded, "The post read longest ago is dropped first")
        assertEquals(1_766_900_000_000L, loaded["card-new"])
        Settings.saveFeedReadOutbox("acc-order", FeedReadOutbox().queue(marked.change).received(5L))
        assertEquals(marked.change, Settings.feedReadOutbox("acc-order").pending["card-new"])
        assertEquals(5L, Settings.feedReadOutbox("acc-order").cursor)

        Settings.bindAccount("acc-A")
        Settings.setPlaceChoice("v-secret", "on")
        assertEquals("on", Settings.placeChoices["v-secret"])

        Settings.bindAccount("acc-B")
        assertNull(Settings.placeChoices["v-secret"], "Account A's placeChoices must not leak into Account B")

        Settings.clearAccount("acc-order")
        assertTrue(Settings.feedReadTimes("acc-order").isEmpty())
        assertEquals(FeedReadOutbox(), Settings.feedReadOutbox("acc-order"))
    }

    @Test
    fun viewOnceAndPhotoPeopleStoreCleanUpAccountAndEncryptedVault() = runBlocking {
        ViewOnceState.init(context)
        ViewOnceState.switchAccount("acc-vo")
        val prefs = context.getSharedPreferences("view_once_state", Context.MODE_PRIVATE)
        prefs.edit().putStringSet("viewed:acc-vo", setOf("c1:100")).putStringSet("pending:acc-vo", setOf("c1")).commit()
        ViewOnceState.forgetAccount("acc-vo")
        assertFalse(prefs.contains("viewed:acc-vo"))
        assertFalse(prefs.contains("pending:acc-vo"))

        PhotoPeopleStore.init(context)
        PhotoPeopleStore.switchAccount("acc-pp")
        val faceEnc = DetectedFace("f1", "p-enc", "v-enc", FaceBox(0f, 0f, 1f, 1f), "", "person-1", "data:image/jpeg;base64,AA==")
        val facePub = DetectedFace("f2", "p-pub", "v-pub", FaceBox(0f, 0f, 1f, 1f), "", "person-2", "data:image/jpeg;base64,AA==")
        val seed = PeopleData(
            scanned = listOf("p-enc", "p-pub"),
            faces = listOf(faceEnc, facePub),
            people = listOf(
                PersonRecord("person-1", "Secret", false, "f1", 1L),
                PersonRecord("person-2", "Public", false, "f2", 1L),
            ),
        )
        val storeFile = File(context.filesDir, "people_acc-pp.json")
        storeFile.writeText(dev.notesapp.core.json.encodeToString(PeopleData.serializer(), seed))
        PhotoPeopleStore.detach()
        PhotoPeopleStore.switchAccount("acc-pp")
        assertEquals(2, PhotoPeopleStore.data.faces.size)

        PhotoPeopleStore.purgeVault("v-enc")
        assertEquals(1, PhotoPeopleStore.data.faces.size)
        assertEquals("v-pub", PhotoPeopleStore.data.faces.single().vaultId)
        assertFalse("p-enc" in PhotoPeopleStore.data.scanned)

        PhotoPeopleStore.forgetAccount("acc-pp")
        assertFalse(storeFile.exists(), "people_<account>.json must be deleted on forgetAccount")
        assertTrue(PhotoPeopleStore.data.faces.isEmpty())
    }

    @Test
    fun trashAndAwaitRefreshesStateAndPostsUndoToast() {
        val personalId = server.vaults.first().id
        server.seq++
        server.records["c-trash-await"] = CardRecord(
            id = "c-trash-await",
            vault_id = personalId,
            updated_at = 2_000L,
            deleted = false,
            seq = server.seq,
            payload = """{"type":"note","title":"Trash me","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Body"}]}]},"tags":[],"createdAt":2000}""",
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync(); model.refresh() }
        NotesUiTestEnv.waitUntil { model.card("c-trash-await") != null }

        NotesUiTestEnv.awaitMainIdle { model.trashAndAwait(listOf("c-trash-await")) }
        assertEquals(true, model.card("c-trash-await")?.deleted)
        assertEquals(true, model.toast?.undo)
    }

    @Test
    fun forwardEntriesPreservesFeedSentTranslationAndSkipsViewOnce() {
        val personalId = server.vaults.first().id
        val destVault = Vault(id = "v-dest", name = "Archive Box", owner_id = server.account.id, created_at = 2_000L)
        server.vaults.add(destVault)
        server.seq++
        server.records["c-rich-fwd"] = CardRecord(
            id = "c-rich-fwd",
            vault_id = personalId,
            updated_at = 2_000L,
            deleted = false,
            seq = server.seq,
            payload = jobj(
                "type" to j("note"),
                "title" to j("PTT Article"),
                "content" to Doc.fromText("Hello"),
                "tags" to jarr(emptyList()),
                "createdAt" to j(2_000L),
                "feed" to jobj("platform" to j("ptt"), "sourceName" to j("Gossiping")),
                "sentTranslation" to jobj("to" to j("en"), "pieces" to jarr(listOf(j("Hello EN")))),
                "customFuture" to j("preserved"),
            ).toString(),
        )
        server.seq++
        server.records["c-vo-fwd"] = CardRecord(
            id = "c-vo-fwd",
            vault_id = personalId,
            updated_at = 2_100L,
            deleted = false,
            seq = server.seq,
            payload = jobj(
                "type" to j("note"),
                "title" to j("Secret once"),
                "content" to Doc.fromText("Burn"),
                "tags" to jarr(emptyList()),
                "createdAt" to j(2_100L),
                "viewOnce" to j(true),
            ).toString(),
        )

        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync(); model.refresh() }
        NotesUiTestEnv.waitUntil { model.card("c-rich-fwd") != null && model.card("c-vo-fwd") != null }
        val c1 = model.card("c-rich-fwd")!!
        val c2 = model.card("c-vo-fwd")!!
        model.forwardEntries(listOf(c1, c2), destVault)
        NotesUiTestEnv.waitUntil {
            model.cards.any { it.vaultId == destVault.id }
        }
        val forwarded = model.cards.filter { it.vaultId == destVault.id }
        assertEquals(1, forwarded.size, "View-once card must not be forwarded")
        val copy = forwarded.single()
        assertNotNull(copy.payload["feed"])
        assertNotNull(copy.payload["sentTranslation"])
        assertEquals("preserved", copy.payload["customFuture"].str)
    }

    @Test
    fun pageForSpaceKeepsNewestSortForLockedFeedSpaceAndCallCleanupClearsActiveCalls() {
        val lockedFeed = Vault(
            id = "v-locked-feed",
            name = "Private News",
            owner_id = server.account.id,
            lock = "pin",
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
            created_at = 2_000L,
        )
        val page = Page.forSpace(lockedFeed, locked = true)
        assertTrue(page is Page.Journal)
        assertEquals(StreamFilter.Sort.Newest, page.filter.sort)

        model = NotesUiTestEnv.createModel(context, server)
        model.calls.activeCalls = listOf(
            CallSession(
                id = "c-ring",
                vaultId = server.vaults.first().id,
                vaultName = "Personal",
                kind = "voice",
                state = "ringing",
                createdBy = "u-other",
                creatorName = "Bob",
                createdAt = System.currentTimeMillis(),
            ),
        )
        assertNotNull(model.calls.incomingCall)
        model.calls.cleanup()
        assertTrue(model.calls.activeCalls.isEmpty())
        assertNull(model.calls.incomingCall)
    }

    @Test
    fun openVaultDrainsQueuedE2eeConflicts() {
        val made = VaultKeys.create("1357")
        val e2eeVault = Vault(
            id = "v-e2ee-unlock",
            name = "Secret Vault",
            owner_id = server.account.id,
            encryption = made.encryption,
            created_at = 2_000L,
        )
        server.vaults.add(e2eeVault)
        model = NotesUiTestEnv.createModel(context, server)

        NotesUiTestEnv.awaitMainIdle {
            // Encrypt a conflict pair while unlocked, then lock and queue it.
            model.repo.keyring.set(e2eeVault.id, made.key)
            val p1 = jobj("type" to j("note"), "title" to j("Offline Draft"), "content" to Doc.fromText("A"), "tags" to jarr(emptyList()), "createdAt" to j(1000L))
            val p2 = p1.with("title", j("Server Draft"))
            val loser = CardRecord("c-e2ee", e2eeVault.id, 1000L, false, 1L, model.repo.keyring.encode(p1, "c-e2ee", e2eeVault.id))
            val winner = CardRecord("c-e2ee", e2eeVault.id, 2000L, false, 2L, model.repo.keyring.encode(p2, "c-e2ee", e2eeVault.id))
            model.repo.keyring.forget(e2eeVault.id)
            model.repo.queueLockedConflict(loser, winner)

            // Unlock vault via openVault -> queued conflict must materialize.
            model.repo.keyring.set(e2eeVault.id, made.key)
            model.openVault(e2eeVault.id)
        }
        assertTrue(
            model.cards.any { it.vaultId == e2eeVault.id && it.title == "Offline Draft (conflict copy)" },
            "openVault must drain queued encrypted conflicts into the unlocked E2EE space",
        )
    }
}
