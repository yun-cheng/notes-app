package dev.notesapp.app

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import kotlinx.serialization.json.JsonElement
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** An open post's ordinary links, each shown once, as its card, where a line ends with it; and its photos. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w412dp-h915dp-xhdpi")
class FeedPostLinksUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel

    @Before
    fun setUp() {
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        NotesUiTestEnv.tearDown(model, server)
        FeedAutoSummarizeCache.clear()
        FeedInteractionsStore.clear()
    }

    private fun paragraph(text: String) = jobj("type" to j("paragraph"), "content" to jarr(listOf(jobj("type" to j("text"), "text" to j(text)))))

    private fun open(vararg blocks: JsonElement, links: String? = null, images: List<String> = emptyList(), before: () -> Unit = {}) {
        val space = Vault(
            id = "v-links", name = "Feeds", owner_id = "u-demo", created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(space)
        val fields = mutableListOf(
            "type" to j("note"), "title" to j("A post"), "createdAt" to j(System.currentTimeMillis() - 60_000L), "tags" to jarr(emptyList()),
            "content" to jobj("type" to j("doc"), "content" to jarr(blocks.toList())),
            "feed" to CardFeedSource(platform = "rss", author = "Someone", url = "https://blog.example.org/post", images = images).json,
        )
        if (links != null) fields.add("preview" to jobj("links" to j(links)))
        server.putRecord("p", space.id, jobj(*fields.toTypedArray()).toString())
        model = NotesUiTestEnv.createModel(ApplicationProvider.getApplicationContext<Context>(), server)
        NotesUiTestEnv.waitUntil { model.card("p") != null }
        before()
        model.page = Page.FeedPost("p", space.id)
        composeRule.setContent {
            NotesTheme { CompositionLocalProvider(LocalModel provides model) { Root() } }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) { composeRule.onAllNodesWithText("The end.").fetchSemanticsNodes().isNotEmpty() }
    }

    private val cards get() = composeRule.onAllNodesWithTag("link-card-post")
    private fun count(text: String) = composeRule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().size

    @Test
    fun aLinkEndingALineIsItsCardOnceAndOneInASentenceStays() {
        open(
            paragraph("Worth a read https://news.example.com/story?utm_source=share"),
            paragraph("https://www.news.example.com/story/"),
            paragraph("As https://other.example.com/page says"),
            jobj("type" to j("bulletList"), "content" to jarr(listOf(
                jobj("type" to j("listItem"), "content" to jarr(listOf(paragraph("https://news.example.com/story")))),
            ))),
            paragraph("The end."),
        )
        assertEquals(1, cards.fetchSemanticsNodes().size)
        cards[0].assertHeightIsEqualTo(68.dp)
        assertEquals(0, count("https://news.example.com"))
        assertEquals(1, count("Worth a read"))
        assertEquals(1, count("As https://other.example.com/page says"))
        assertEquals("A list of only that link leaves no bullet", 0, count("•"))
    }

    @Test
    fun fourCardsAtMostThenAddresses() {
        open(*(1..6).map { paragraph("https://site$it.example.com/a") }.toTypedArray(), paragraph("The end."))
        assertEquals(4, cards.fetchSemanticsNodes().size)
        assertEquals(1, count("https://site5.example.com/a"))
        assertEquals(1, count("https://site6.example.com/a"))
    }

    @Test
    fun photosAreWholeAtMost620HighAndNoBiggerThanTheyAre() {
        val sizes = mapOf("tall" to (800 to 1600), "portrait" to (900 to 1200), "small" to (120 to 90))
        val urls = sizes.keys.map { "https://img.example.com/$it.jpg" }
        open(paragraph(urls.first()), paragraph("The end."), images = urls) {
            sizes.values.zip(urls).forEach { (size, url) ->
                FeedRemoteImages.keep(url, Bitmap.createBitmap(size.first, size.second, Bitmap.Config.ARGB_8888).asImageBitmap())
            }
        }
        val shown = composeRule.onAllNodesWithContentDescription("image", substring = true, useUnmergedTree = true)
            .fetchSemanticsNodes().map { with(composeRule.density) { it.size.width.toDp().value to it.size.height.toDp().value } }
        assertEquals(3, shown.size)
        assertEquals(620f, shown[0].second, 1f)
        shown.zip(sizes.values).forEach { (seen, real) -> assertEquals(real.first.toFloat() / real.second, seen.first / seen.second, 0.02f) }
        assertTrue("Portrait fills the column: ${shown[1]}", shown[1].first > 340f)
        assertEquals(120f, shown[2].first, 1f)
    }

    @Test
    fun aPhotoOpensTheViewerOverAllOfThePosts() {
        val urls = (1..3).map { "https://img.example.com/$it.jpg" }
        open(paragraph("The end."), images = urls) {
            for (url in urls) for (edge in listOf(POST_PHOTO_PIXELS, 2048)) FeedRemoteImages.keep(url, Bitmap.createBitmap(300, 200, Bitmap.Config.ARGB_8888).asImageBitmap(), edge)
        }
        composeRule.onAllNodesWithContentDescription("image", substring = true)[1].performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { count("2 / 3") == 1 }
        val photo = { composeRule.onAllNodesWithContentDescription("Photo", useUnmergedTree = true) }
        NotesUiTestEnv.waitUntilUi(composeRule) { photo().fetchSemanticsNodes().isNotEmpty() }
        photo()[0].performTouchInput { doubleClick() }
        composeRule.waitForIdle()
        photo()[0].performTouchInput { swipeLeft() }
        composeRule.waitForIdle()
        assertEquals("Zoomed, a swipe moves the photo", 1, count("2 / 3"))
        photo()[0].performTouchInput { doubleClick() }
        composeRule.waitForIdle()
        photo()[0].performTouchInput { swipeLeft() }
        NotesUiTestEnv.waitUntilUi(composeRule) { count("3 / 3") == 1 }
        composeRule.onAllNodesWithContentDescription("Close")[0].performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { count(" / 3") == 0 }
    }

    @Test
    fun aPostOpensOnItsPageWhereverItsOpenedFrom() {
        open(paragraph("The end."))
        val home = Page.Journal(dev.notesapp.core.StreamFilter())
        composeRule.runOnIdle { model.page = home }
        NotesUiTestEnv.waitUntilUi(composeRule) { count("The end.") == 0 }
        composeRule.runOnIdle { model.openEntry = "p" }
        NotesUiTestEnv.waitUntilUi(composeRule) { model.page == Page.FeedPost("p", "v-links") && model.openEntry == null }
        composeRule.runOnIdle { model.back() }
        assertEquals(home, model.page)
    }

    @Test
    fun withLinkCardsOffTheAddressStays() {
        open(paragraph("https://news.example.com/story"), paragraph("The end."), links = "off")
        assertTrue(cards.fetchSemanticsNodes().isEmpty())
        assertEquals(1, count("https://news.example.com/story"))
    }
}
