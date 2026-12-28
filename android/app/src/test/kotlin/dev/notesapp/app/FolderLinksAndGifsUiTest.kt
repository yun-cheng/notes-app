package dev.notesapp.app

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.ChatFolder
import dev.notesapp.core.GifItem
import dev.notesapp.core.GifSearchResponse
import dev.notesapp.core.Vault
import dev.notesapp.core.str
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** What a folder's link lets people do, and GIFs past the first page. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FolderLinksAndGifsUiTest {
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
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
    }

    private fun texts(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().size
    private fun gifs(vararg ids: String) = ids.map { GifItem(id = it, title = it, previewUrl = "about:blank", url = "about:blank") }

    private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        composeRule.setContent { NotesTheme { CompositionLocalProvider(LocalModel provides model) { content() } } }
    }

    @Test
    fun aLinkCanLetPeopleOnlyViewAndSaysSo() {
        server.vaults.add(Vault(id = "v-trip", name = "Trip", owner_id = "u-demo", role = "owner", created_at = 2_000L))
        model = NotesUiTestEnv.createModel(context, server)
        show { Column { ShareFolderSection(ChatFolder(id = "f", name = "Trips", vaultIds = listOf("v-trip"))) } }

        composeRule.onNodeWithText("Can edit").performClick()
        composeRule.onNodeWithText("Can view and comment").performClick()
        composeRule.onNodeWithText("Create invite link").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { texts("1 space · Can view and comment · Used 1/5 time") == 1 }
        assertEquals("viewer", server.folderLinkRequests.single()["role"].str)
    }

    @Test
    fun loadMoreAddsTheNextPageOnce() {
        server.gifPages[""] = GifSearchResponse(configured = true, provider = "tenor", next = "p2", items = gifs("cat", "dog"))
        server.gifPages["p2"] = GifSearchResponse(configured = true, provider = "tenor", next = null, items = gifs("dog", "owl"))
        model = NotesUiTestEnv.createModel(context, server)
        show { GifPickerPane(onPickGif = {}) }

        NotesUiTestEnv.waitUntilUi(composeRule) { texts("Load more") == 1 }
        composeRule.onNodeWithText("Load more").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithContentDescription("owl").fetchSemanticsNodes().size == 1 }
        assertEquals(1, composeRule.onAllNodesWithContentDescription("dog").fetchSemanticsNodes().size)
        assertEquals(0, texts("Load more"))
    }
}
