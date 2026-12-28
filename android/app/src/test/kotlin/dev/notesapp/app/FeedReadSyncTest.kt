package dev.notesapp.app

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedReadChange
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Read status and new-post counts going between an account's devices. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class FeedReadSyncTest {
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val feed = Vault(
        id = "v-feed-reads", name = "Feeds", owner_id = "u-demo", created_at = 2_000L,
        chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
    )

    @Before
    fun setUp() {
        server = FakeNotesHttpServer()
        server.vaults.add(feed)
        val now = System.currentTimeMillis()
        for (n in 1..3) putPost("post-$n", now - n * 1_000L)
        model = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext(), server)
        NotesUiTestEnv.waitUntil { model.card("post-3") != null }
        // A feed counts once it's been opened a first time.
        assertEquals(0, unread)
        model.markVaultSeen(feed.id, now - 20_000_000L, now - 10_000L)
    }

    @After
    fun tearDown() = NotesUiTestEnv.tearDown(model, server)

    /** Published long ago, but it reached the feed at [arrivedAt]. */
    private fun putPost(id: String, arrivedAt: Long) {
        val source = CardFeedSource(platform = "dcard", author = "Someone", importedAt = arrivedAt).json
        server.putRecord(
            id, feed.id,
            jobj(
                "type" to j("note"), "title" to j(id), "createdAt" to j(arrivedAt - 9_000_000L), "tags" to jarr(emptyList()),
                "content" to Doc.fromText("Body"), "feed" to source,
            ).toString(),
        )
    }

    private val unread get() = model.unreadCounts()[feed.id] ?: 0

    private fun sync() = assertTrue(NotesUiTestEnv.awaitMainIdle { model.syncFeedReads() })

    @Test
    fun readsGoToTheServerAndComeBackFromOtherDevices() {
        assertEquals(3, unread)
        model.markFeedCardRead("post-1")
        assertEquals(2, unread)
        sync()
        assertEquals(true, server.feedReads["post-1"]?.read)

        // Another device reads one post and marks the first unread again.
        val later = System.currentTimeMillis() + 5_000L
        server.feedReads["post-2"] = FeedReadChange("post-2", later, true)
        server.feedReads["post-1"] = FeedReadChange("post-1", later, false)
        sync()
        assertTrue("post-2" in model.readFeedIds)
        assertFalse("post-1" in model.readFeedIds)
        assertEquals(2, unread)
    }

    @Test
    fun aReadIsSentByItselfAMomentLater() {
        model.markFeedCardRead("post-3")
        NotesUiTestEnv.waitUntil {
            org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(200))
            server.feedReads["post-3"]?.read == true
        }
    }

    @Test
    fun visitingAFeedClearsItsCountUntilMoreArrive() {
        val seen = model.newestIn(feed.id)
        model.markVaultSeen(feed.id, seen.at, seen.feedAt)
        assertEquals(0, unread)
        putPost("post-new", System.currentTimeMillis() + 1_000L)
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntil { model.card("post-new") != null }
        assertEquals(1, unread)
        model.revisit(feed.id)
        assertEquals(0, unread)
    }
}
