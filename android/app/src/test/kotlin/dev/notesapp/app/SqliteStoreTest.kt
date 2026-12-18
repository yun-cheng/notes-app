package dev.notesapp.app

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardRecord
import dev.notesapp.core.ChangeEntry
import dev.notesapp.core.Vault
import dev.notesapp.core.get
import dev.notesapp.core.parseJson
import dev.notesapp.core.str
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SqliteStoreTest {
    private lateinit var context: Context
    private lateinit var store: SqliteStore
    private val dbName = "test-sqlite-store.sqlite"

    private fun noteRecord(
        id: String,
        vaultId: String = "vault-u1",
        updatedAt: Long = 1_000L,
        deleted: Boolean = false,
        seq: Long = 0L,
        title: String = id,
    ) = CardRecord(
        id = id,
        vault_id = vaultId,
        updated_at = updatedAt,
        deleted = deleted,
        seq = seq,
        payload = """{"type":"note","title":"$title","tags":[],"content":{"type":"doc"}}""",
    )

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase(dbName)
        store = SqliteStore(context, dbName)
    }

    @After
    fun tearDown() {
        store.close()
        context.deleteDatabase(dbName)
    }

    @Test
    fun putDirtyProtectsAgainstRemoteAndMarkSyncedClearsOnlyMatchingTimestamp() {
        val local = noteRecord("c1", updatedAt = 2_000L, seq = 0L, title = "Local edit")
        store.putCards(listOf(local))
        assertEquals(listOf("c1"), store.listDirty().map { it.id })

        // Remote update must not clobber dirty local write.
        val remoteSame = noteRecord("c1", updatedAt = 3_000L, seq = 5L, title = "Server stale")
        val remoteNew = noteRecord("c2", updatedAt = 3_100L, seq = 6L, title = "From server")
        assertEquals(1, store.applyRemote(listOf(remoteSame, remoteNew)))
        assertEquals("Local edit", store.getCard("c1")?.payload?.let { parseJson(it)["title"].str })
        assertNotNull(store.getCard("c2"))

        // If updated_at changed while push was in flight, markSynced keeps card dirty and updates seq.
        store.markSynced("c1", updatedAt = 1_500L, seq = 7L)
        assertEquals(7L, store.getCard("c1")?.seq)
        assertEquals(listOf("c1"), store.listDirty().map { it.id })

        // Matching updated_at clears dirty flag.
        store.markSynced("c1", updatedAt = 2_000L, seq = 8L)
        assertTrue(store.listDirty().isEmpty())

        // forceRemote only overwrites when updated_at matches ifUpdatedAt.
        assertFalse(store.forceRemote(remoteSame, ifUpdatedAt = 9_999L))
        assertTrue(store.forceRemote(remoteSame.copy(seq = 9L), ifUpdatedAt = 2_000L))
        assertEquals(9L, store.getCard("c1")?.seq)
    }

    @Test
    fun recentCardsHandlesOver500AdditionalIdsWithoutSqliteBindLimitCrash() {
        // Insert 620 old cards and 3 newest cards; request recent(2, also = 600 old IDs) -> crosses 500 chunk boundary.
        val bulk = (1..620).map { i -> noteRecord("old-$i", updatedAt = i.toLong(), seq = i.toLong()) }
        store.putCards(bulk)
        val newest = (1..3).map { i -> noteRecord("new-$i", updatedAt = 10_000L + i, seq = 1_000L + i) }
        store.putCards(newest)

        val extraIds = (1..600).map { "old-$it" }
        val result = store.recentCards(n = 2, also = extraIds)
        val ids = result.map { it.id }.toSet()
        assertEquals(602, ids.size)
        assertTrue("new-3" in ids && "new-2" in ids)
        assertTrue("old-1" in ids && "old-600" in ids)
        assertFalse("new-1" in ids)
    }

    @Test
    fun vaultsMetaChangesAndClearWipeAccountData() = runBlocking {
        val v1 = Vault("vault-u1", "Quick notes", "u1", created_at = 1L)
        val v2 = Vault("v-team", "Team", "u2", created_at = 2L, role = "editor")
        store.putVaults(listOf(v1, v2))
        assertEquals(2, store.listVaults().size)
        store.replaceVaults(listOf(v1))
        assertEquals(listOf("vault-u1"), store.listVaults().map { it.id })

        store.setMeta("cursor", "42")
        assertEquals("42", store.getMeta("cursor"))

        val rec = noteRecord("c1", updatedAt = 1_000L, seq = 1L)
        store.putChange(ChangeEntry(at = 1_000L, until = 1_000L, group = "g1", cardId = "c1", before = null, after = rec, fields = listOf("title")))
        assertEquals(1, store.listChanges().size)

        store.clear()
        assertTrue(store.listCards().isEmpty())
        assertTrue(store.listDirty().isEmpty())
        assertTrue(store.listVaults().isEmpty())
        assertNull(store.getMeta("cursor"))
        assertTrue(store.listChanges().isEmpty())
    }

    @Test
    fun closedStoreRejectsStragglerWritesAndDoesNotResurrectDeletedDb() {
        store.putCards(listOf(noteRecord("c1", title = "Before close")))
        assertEquals(1, store.listCards().size)

        store.close()
        assertTrue(context.deleteDatabase(dbName))
        val dbFile = context.getDatabasePath(dbName)
        assertFalse(dbFile.exists())

        // Straggler reads/writes after close must safely no-op and never re-open or recreate the SQLite file.
        store.putCards(listOf(noteRecord("c2", title = "Straggler")))
        store.setMeta("cursor", "99")
        assertTrue(store.listCards().isEmpty())
        assertNull(store.getMeta("cursor"))
        assertFalse(dbFile.exists())
    }
}
