package dev.notesapp.app

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedBriefing
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.arr
import dev.notesapp.core.get
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import dev.notesapp.core.str
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Feed AI by how private a space is: a PIN keeps it off the screen while locked and off the disk always. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FeedPrivacyTiersTest {
    @get:Rule
    val composeRule = createComposeRule()

    private val context = ApplicationProvider.getApplicationContext<Context>()
    private lateinit var server: FakeNotesHttpServer
    private lateinit var model: AppModel
    private val open = feed("v-open", "Open feed")
    private val secret = feed("v-secret", "Secret feed").copy(lock = "pin")

    private fun feed(id: String, name: String) = Vault(
        id = id, name = name, owner_id = "u-demo", role = "owner", created_at = 2_000L,
        chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
    )

    @Before
    fun setUp() {
        server = FakeNotesHttpServer()
        server.vaults.addAll(listOf(open, secret))
        for (v in listOf(open, secret)) {
            server.putRecord(
                "c-${v.id}", v.id,
                jobj(
                    "type" to j("note"), "title" to j("Post in ${v.name}"), "createdAt" to j(System.currentTimeMillis() - 30_000L),
                    "tags" to jarr(emptyList()), "content" to Doc.fromText("Body"),
                    "feed" to CardFeedSource(platform = "rss", author = "Bob", url = "https://example.com/${v.id}").json,
                ).toString(),
            )
            server.feedCardAiByCard["c-${v.id}"] =
                FeedCardAi(cardId = "c-${v.id}", vaultId = v.id, lang = "en", summary = "Summary of ${v.id}")
        }
        server.feedMorningBriefing = FeedBriefing(
            scopeKey = """["24h","all","all","en"]""", windowKey = "24h", headline = "This morning", cardCount = 1,
        )
        model = NotesUiTestEnv.createModel(context, server)
        FeedInteractionsStore.clear(model.accountId, forgetDisk = true)
    }

    @After
    fun tearDown() {
        FeedInteractionsStore.clear(model.accountId, forgetDisk = true)
        NotesUiTestEnv.tearDown(model, server)
    }

    private fun hydrate(vaultId: String?, privateSpaces: () -> List<String> = { model.unlockedPrivateFeeds }) = runBlocking {
        FeedInteractionsStore.ensureHydrated(
            accountId = model.accountId, api = model.api, vaultId = vaultId, force = true,
            isVaultAllowed = model::mayUseFeedAi, mayPersist = model::mayKeepFeedAi, privateSpaces = privateSpaces,
        )
    }

    private fun unlock() = runBlocking { model.openVault(secret.id) }
    private fun summary(v: Vault) = FeedInteractionsStore.cardAiOf(model.accountId, "c-${v.id}")
    private val disk
        get() = context.getSharedPreferences("feed_digest_cache", Context.MODE_PRIVATE)
            .getString("cache:${model.accountId}", null).orEmpty()
    private val lastDigest get() = server.requests.last { it.second.substringBefore('?') == "/api/feeds/digest" }.second

    @Test
    fun aPinFeedHasAiOnlyWhileUnlockedAndNoneOfItOnDisk() {
        hydrate(null)
        assertNull(summary(secret))
        assertNotNull(summary(open))
        assertTrue(lastDigest, Regex("[?&]private=(&|$)").containsMatchIn(lastDigest))

        unlock()
        hydrate(open.id)
        hydrate(secret.id)
        assertEquals("Summary of v-secret", summary(secret)?.summary)
        assertTrue(lastDigest, "private=v-secret" in lastDigest)
        assertTrue(disk, "Summary of v-open" in disk)
        assertFalse(disk, "v-secret" in disk)

        model.lock(secret.id)
        assertNull(summary(secret))
        assertNotNull(summary(open))
        assertNull(FeedInteractionsStore.latestMorningBriefingOf(model.accountId))
    }

    @Test
    fun anAnswerArrivingAfterLockingIsDropped() {
        unlock()
        // Locked between asking and the answer, which still has the space's summary.
        var locked = false
        hydrate(null) {
            model.unlockedPrivateFeeds.also { if (!locked) { locked = true; model.lock(secret.id) } }
        }
        assertTrue(locked)
        assertNull(summary(secret))
        assertNotNull(summary(open))
    }

    @Test
    fun givingAFeedAPinTakesItsSummariesOffTheDisk() {
        hydrate(open.id)
        assertTrue(disk, "Summary of v-open" in disk)
        assertNotNull(FeedInteractionsStore.latestMorningBriefingOf(model.accountId))

        server.vaults[server.vaults.indexOfFirst { it.id == open.id }] = open.copy(lock = "pin")
        NotesUiTestEnv.awaitMainIdle { model.sync?.sync() }
        NotesUiTestEnv.waitUntil { model.vault(open.id)?.isPrivate == true && "v-open" !in disk }
        assertNull(FeedInteractionsStore.latestMorningBriefingOf(model.accountId))
    }

    @Test
    fun aBriefingOverAllFeedsGoesAsOneItCoversIsLocked() {
        unlock()
        hydrate(null)
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model) {
                    FeedNewsroomSheet(
                        vault = null, cards = listOfNotNull(model.card("c-v-open")), initialWindowKey = "24h",
                        onDismiss = {}, onOpenCard = {}, onFilterLabel = {},
                    )
                }
            }
        }
        // The morning one never covers a PIN space, so it isn't used while one is unlocked.
        NotesUiTestEnv.waitUntilUi(composeRule) { server.briefingRequests.size == 1 }
        assertEquals(listOf("v-secret"), server.briefingRequests[0]["privateSpaces"].arr?.map { it.str })
        NotesUiTestEnv.waitUntilUi(composeRule) { shows("Weekly AI Engineering Roundup") }
        assertFalse(shows("This morning"))

        model.lock(secret.id)
        NotesUiTestEnv.waitUntilUi(composeRule) { server.briefingRequests.size == 2 }
        assertEquals(emptyList<String?>(), server.briefingRequests[1]["privateSpaces"].arr?.map { it.str })
    }

    private fun shows(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
}
