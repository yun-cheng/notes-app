package dev.notesapp.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Vault
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.serialization.json.JsonElement
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A group's one-line preview in the list of spaces, by someone who writes under another name there. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class SidebarPreviewTest {
    private val server = FakeNotesHttpServer()
    private var model: AppModel? = null

    @After
    fun tearDown() {
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
    }

    private fun entry(at: Long, author: String, vararg more: Pair<String, JsonElement?>) = jobj(
        "type" to j("note"), "title" to j("Hello"), "createdAt" to j(at), "tags" to jarr(emptyList()),
        "author" to jobj("id" to j(author), "name" to j("Name of $author")), *more,
    ).toString()

    @Test
    fun oneselfIsYouUnderAnAliasToo() {
        val pin = arrayOf("service" to j("pinned"), "replyTo" to jobj("id" to j("x"), "preview" to j("Lunch")))
        val last = mapOf(
            "own" to entry(3_000L, "alias"),
            "theirs" to entry(3_000L, "other"),
            "own-pin" to entry(3_000L, "alias", *pin),
            "their-pin" to entry(3_000L, "other", *pin),
        )
        for ((id, payload) in last) {
            server.vaults.add(Vault(id = id, name = id, owner_id = "u-demo", members = 4, created_at = 2_000L, my_alias_id = "alias"))
            server.putRecord("$id-1", id, entry(1_000L, "other"))
            server.putRecord("$id-2", id, entry(2_000L, "third"))
            server.putRecord("$id-3", id, payload)
        }
        val m = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext<Context>(), server)
        model = m
        NotesUiTestEnv.waitUntil { last.keys.all { m.card("$it-3") != null } }
        val previews = m.vaultPreviews()
        assertEquals("You: Hello", previews["own"]?.preview)
        assertEquals("Name of other: Hello", previews["theirs"]?.preview)
        assertEquals("You pinned “Lunch”", previews["own-pin"]?.preview)
        assertEquals("Name of other pinned “Lunch”", previews["their-pin"]?.preview)
    }
}
