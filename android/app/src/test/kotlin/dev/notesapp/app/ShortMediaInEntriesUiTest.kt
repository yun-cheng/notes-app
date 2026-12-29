package dev.notesapp.app

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Doc
import dev.notesapp.core.ShortMediaResolveResponse
import dev.notesapp.core.Vault
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicInteger

/** lurl.cc and ppt.cc links in ordinary entries show what they hold, as in feed posts. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class ShortMediaInEntriesUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Before
    fun setUp() {
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() = NotesUiTestEnv.tearDown(model, server)

    private fun shown(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().size
    private fun asked() = server.requests.count { it.second.contains("resolve-short-media") }

    /** The pause between two links runs on the test's clock, which only moves when told to. */
    private fun waitThroughPauses(until: () -> Boolean) = NotesUiTestEnv.waitUntilUi(composeRule) {
        composeRule.mainClock.advanceTimeBy(300)
        until()
    }

    private fun show(words: String, content: @Composable () -> Unit) {
        server.vaults.add(Vault(id = "v-chat", name = "Trip", owner_id = "u-demo", created_at = 2_000L))
        server.putRecord(
            "c-links", "v-chat",
            jobj("type" to j("note"), "title" to j(""), "createdAt" to j(1_766_000_000_000L), "tags" to jarr(emptyList()), "content" to Doc.fromText(words)).toString(),
        )
        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { model.card("c-links") != null }
        composeRule.setContent { NotesTheme { CompositionLocalProvider(LocalModel provides model) { Column { content() } } } }
        composeRule.waitForIdle()
    }

    @Test
    fun aMessagesLinkLoadsOnceAsked() {
        server.shortMediaHandler = { url, _, _ -> ShortMediaResolveResponse(status = "ok", url = url, host = "lurl.cc", title = "Beach photos", videos = listOf("https://cdn.lurl.cc/a.mp4")) }
        show("https://lurl.cc/Beach1") { AttachedFiles(model.card("c-links")!!) }
        assertEquals(0, asked())

        composeRule.onNodeWithText("Load preview").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { shown("Beach photos") == 1 }
        assertEquals("the video plays here, not in the browser", 0, shown("Play video ↗"))
    }

    @Test
    fun anOpenEntrysLinksLoadInTurnAndShareAPassword() {
        val now = AtomicInteger()
        val most = AtomicInteger()
        server.shortMediaHandler = { url, pwd, candidates ->
            most.accumulateAndGet(now.incrementAndGet(), ::maxOf)
            Thread.sleep(50)
            now.decrementAndGet()
            if (pwd == "9999" || "9999" in candidates) ShortMediaResolveResponse(status = "ok", url = url, host = "lurl.cc", title = "Open ${url.takeLast(1)}", unlockedWith = "9999")
            else ShortMediaResolveResponse(status = "password_required", url = url, host = "lurl.cc", passwordProtected = true)
        }
        show("https://lurl.cc/Album1 https://lurl.cc/Album2 https://lurl.cc/Album3") { EntryLinks(model.card("c-links")!!) }
        waitThroughPauses { shown("Unlock all (3)") == 3 }
        assertEquals(1, most.get())

        composeRule.onAllNodes(hasSetTextAction())[0].performTextInput("9999")
        composeRule.onAllNodesWithText("Unlock all (3)")[0].performClick()
        waitThroughPauses { shown("Open 1") == 1 && shown("Open 2") == 1 && shown("Open 3") == 1 }
    }

    @Test
    fun anEncryptedSpacesLinksAreNeverSent() {
        server.vaults.add(Vault(id = "v-secret", name = "Secret", owner_id = "u-demo", created_at = 2_000L, encryption = jobj("version" to j(1))))
        show("https://lurl.cc/Beach1") { ShortMediaCards(model.card("c-links")!!.copy(vaultId = "v-secret"), listOf("https://lurl.cc/Beach1"), autoLoad = true) {} }
        assertTrue(mayLoadShortMedia(model, "v-chat"))
        assertFalse(mayLoadShortMedia(model, "v-secret"))
        assertEquals(1, shown("lurl.cc/Beach1"))
        assertEquals(0, asked())
    }
}
