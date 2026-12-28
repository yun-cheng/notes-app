package dev.notesapp.app

import android.content.Context
import android.graphics.drawable.ColorDrawable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.Card
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.Doc
import dev.notesapp.core.FeedCardAi
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class AndroidDarkBarsPolishAndParity130135UiTest {

    @get:Rule
    val composeRule = createAndroidComposeRule<androidx.activity.ComponentActivity>()

    private lateinit var context: Context
    private lateinit var server: FakeNotesHttpServer
    private var model: AppModel? = null

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        FeedInteractionsStore.init(context)
        FeedInteractionsStore.clear(forgetDisk = true)
        FeedInteractionsStore.nowMsProvider = { System.currentTimeMillis() }
        FeedAutoSummarizeCache.clear()
        LinkPreviews.init(context)
        LinkPreviews.clear()
        server = FakeNotesHttpServer()
    }

    @After
    fun tearDown() {
        model?.let { NotesUiTestEnv.tearDown(it, server) } ?: server.close()
        FeedInteractionsStore.clear(forgetDisk = true)
        FeedInteractionsStore.nowMsProvider = { System.currentTimeMillis() }
        FeedAutoSummarizeCache.clear()
        LinkPreviews.clear()
    }

    @Test
    fun notesThemeSyncsActivityWindowBackgroundAndSystemBarsWithoutRecompositionLoop() {
        var dark by mutableStateOf(false)
        var counter by mutableIntStateOf(0)
        var compositions = 0

        composeRule.setContent {
            compositions++
            NotesTheme(dark = dark, syncActivityBars = true) {
                Text("count=$counter")
            }
        }
        composeRule.waitForIdle()
        val window = composeRule.activity.window
        val ctrl = WindowCompat.getInsetsController(window, window.decorView)

        assertEquals(android.graphics.Color.TRANSPARENT, window.statusBarColor)
        assertEquals(android.graphics.Color.TRANSPARENT, window.navigationBarColor)
        assertEquals(LightPalette.bg.toArgb(), (window.decorView.background as? ColorDrawable)?.color)
        assertTrue(ctrl.isAppearanceLightStatusBars)
        assertTrue(ctrl.isAppearanceLightNavigationBars)

        // Toggle to Dark mode: window background switches to DarkPalette.bg and icons switch to light.
        dark = true
        composeRule.waitForIdle()
        assertEquals(DarkPalette.bg.toArgb(), (window.decorView.background as? ColorDrawable)?.color)
        assertFalse(ctrl.isAppearanceLightStatusBars)
        assertFalse(ctrl.isAppearanceLightNavigationBars)

        // Unrelated state update must recompose cleanly without an inset recomposition loop.
        val before = compositions
        counter = 1
        composeRule.waitForIdle()
        assertTrue("Expected bounded recomposition count, got ${compositions - before}", compositions - before <= 3)

        // Toggle back to Light mode.
        dark = false
        composeRule.waitForIdle()
        assertEquals(LightPalette.bg.toArgb(), (window.decorView.background as? ColorDrawable)?.color)
        assertTrue(ctrl.isAppearanceLightStatusBars)
        assertTrue(ctrl.isAppearanceLightNavigationBars)
    }

    @Test
    fun linkCardAndLinkPreviewsNeverUnfurlDestructiveDeleteUrls() {
        model = NotesUiTestEnv.createModel(context, server)
        val deleteUrl = "https://drrop.cc/d/secretDeleteToken123"
        val preCount = server.requests.count { it.second.substringBefore('?') == "/api/unfurl" }

        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model!!) {
                    LinkCard(url = deleteUrl, compact = false, preview = true)
                }
            }
        }
        composeRule.waitForIdle()

        val directRes = runBlocking { LinkPreviews.preview(deleteUrl, model!!.api) }
        assertNull(directRes)
        assertEquals(
            "Destructive drrop.cc/d/ URL must NEVER trigger /api/unfurl",
            preCount,
            server.requests.count { it.second.substringBefore('?') == "/api/unfurl" },
        )
    }

    @Test
    fun feedPostCardExpandsTwoTierDetailSummaryInlineWithoutOpeningPost() {
        val feedVault = Vault(
            id = "v-feed",
            name = "Tech Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val cardPayload = jobj(
            "type" to j("note"),
            "title" to j("Gemma 4 architecture deep dive"),
            "createdAt" to j(System.currentTimeMillis() - 60_000L),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("Long article body explaining architecture choices."),
            "feed" to CardFeedSource(
                platform = "rss",
                source = "Eng Blog",
                author = "Alice",
                url = "https://example.com/gemma4",
            ).json,
        ).toString()
        server.putRecord("c-ai-1", feedVault.id, cardPayload)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-ai-1") != null }
        val card: Card = m.card("c-ai-1")!!
        val ai = FeedCardAi(
            cardId = card.id,
            vaultId = feedVault.id,
            lang = "en",
            summary = "Concise one-line TL;DR",
            detailSummary = "Key takeaway 1: faster attention.\nKey takeaway 2: lower memory.",
        )

        var opened = 0
        var expandedCount = 0
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model!!) {
                    FeedPostCard(
                        card = card,
                        vault = feedVault,
                        isRead = false,
                        calmMode = false,
                        liveCommentCount = 0,
                        onOpen = { opened++ },
                        onFilterSource = {},
                        onFilterCategory = {},
                        onFilterTag = {},
                        onFilterTopic = {},
                        aiSummary = ai,
                        allowAiExpand = true,
                        onExpandSummary = { expandedCount++ },
                    )
                }
            }
        }
        composeRule.waitForIdle()

        // Collapsed state shows full unclamped summary and no redundant "Read full post →".
        composeRule.onNodeWithText("Concise one-line TL;DR").assertIsDisplayed()
        composeRule.onNodeWithText("Read full post →").assertDoesNotExist()

        // Tap summary expands detailSummary inline WITHOUT navigating into the full post and emits expand_summary once.
        composeRule.onNodeWithContentDescription("Expand AI summary").performClick()
        composeRule.waitForIdle()
        assertEquals(0, opened)
        assertEquals(1, expandedCount)
        composeRule.onNodeWithText("Key takeaway 1: faster attention.", substring = true).assertIsDisplayed()
        composeRule.onNodeWithText("Read full post →").assertDoesNotExist()

        // Collapsing does not emit expand_summary again.
        composeRule.onNodeWithContentDescription("Collapse AI summary").performClick()
        composeRule.waitForIdle()
        assertEquals(1, expandedCount)

        // Tapping the post title (unmerged bounds so we don't click the center of the card over the summary row) opens the full post.
        composeRule.onNodeWithText("Gemma 4 architecture deep dive", useUnmergedTree = true).performClick()
        composeRule.waitForIdle()
        assertEquals(1, opened)
    }

    @Test
    fun feedPostAiSummaryDisplaysBothSummaryAndDetailSummary() {
        val feedVault = Vault(
            id = "v-feed-detail",
            name = "Tech Feeds",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        val cardPayload = jobj(
            "type" to j("note"),
            "title" to j("Post title"),
            "createdAt" to j(System.currentTimeMillis() - 60_000L),
            "tags" to jarr(emptyList()),
            "content" to Doc.fromText("Body text."),
            "feed" to CardFeedSource(platform = "rss", url = "https://example.com/post").json,
        ).toString()
        server.putRecord("c-detail-1", feedVault.id, cardPayload)
        val m = NotesUiTestEnv.createModel(context, server)
        model = m
        NotesUiTestEnv.waitUntil { m.card("c-detail-1") != null }
        val card = m.card("c-detail-1")!!

        // Seed a 1-tier summary in FeedAutoSummarizeCache and a richer 2-tier summary in FeedInteractionsStore:
        // the 2-tier summary must NOT be shadowed by the 1-tier cache entry.
        FeedAutoSummarizeCache.putCachedCardAiBatch(
            model!!.accountId,
            listOf(
                FeedCardAi(
                    cardId = card.id,
                    vaultId = feedVault.id,
                    lang = "",
                    summary = "Top-level summary sentence",
                    detailSummary = "",
                ),
            ),
        )
        FeedInteractionsStore.putCardAiBatch(
            model!!.accountId,
            listOf(
                FeedCardAi(
                    cardId = card.id,
                    vaultId = feedVault.id,
                    lang = "",
                    summary = "Top-level summary sentence",
                    detailSummary = "Expanded bullet detail paragraph",
                ),
            ),
        )

        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                CompositionLocalProvider(LocalModel provides model!!) {
                    FeedPostAiSummary(card = card, cloudAiAllowed = true)
                }
            }
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Top-level summary sentence").assertIsDisplayed()
        composeRule.onNodeWithText("Expanded bullet detail paragraph").assertIsDisplayed()
    }

    @Test
    fun swrFeedCacheHonors30sTtlPersistsOpenSpacesAndExcludesPrivateSpacesOnWarmupAndEviction() {
        val openFeed = Vault(
            id = "v-open-feed",
            name = "Open News",
            owner_id = "u-demo",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        val lockedFeed = Vault(
            id = "v-locked-feed",
            name = "Locked News",
            owner_id = "u-demo",
            lock = "pin",
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        val cloudOffFeed = Vault(
            id = "v-cloudoff-feed",
            name = "No AI News",
            owner_id = "u-demo",
            cloud_translate = false,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.addAll(listOf(openFeed, lockedFeed, cloudOffFeed))
        server.feedCardAiByCard["c-open-1"] = FeedCardAi(
            cardId = "c-open-1",
            vaultId = openFeed.id,
            lang = "en",
            summary = "Cached SWR summary",
            detailSummary = "Cached SWR detail",
        )
        model = NotesUiTestEnv.createModel(context, server)
        val accId = model!!.accountId

        var fakeNow = 1_700_000_000_000L
        FeedInteractionsStore.nowMsProvider = { fakeNow }

        // Reset warmup/cache so we measure exact calls under our controlled clock.
        FeedInteractionsStore.clear(accId, forgetDisk = true)
        val baseDigestCalls = server.requests.count { it.second.substringBefore('?') == "/api/feeds/digest" }

        runBlocking {
            // Boot warmup hydrates ONLY open Cloud-AI Feed Space (never locked or cloud_translate=false).
            FeedInteractionsStore.warmOpenFeedSpaces(
                accountId = accId,
                api = model!!.api,
                vaults = listOf(openFeed, lockedFeed, cloudOffFeed),
                viewOnly = false,
            )
        }
        val afterWarmCalls = server.requests.count { it.second.substringBefore('?') == "/api/feeds/digest" }
        assertEquals(baseDigestCalls + 1, afterWarmCalls)
        assertEquals("Cached SWR detail", FeedInteractionsStore.cardAiOf(accId, "c-open-1")?.detailSummary)

        // Second call within 30s TTL is a zero-network hit.
        fakeNow += 15_000L
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                accountId = accId,
                api = model!!.api,
                vaultId = openFeed.id,
                isVaultAllowed = { it == openFeed.id },
                mayPersist = { it == openFeed.id },
            )
        }
        assertEquals(afterWarmCalls, server.requests.count { it.second.substringBefore('?') == "/api/feeds/digest" })

        // Past TTL revalidates from server.
        fakeNow += FeedInteractionsStore.FEED_DIGEST_FRESH_MS
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                accountId = accId,
                api = model!!.api,
                vaultId = openFeed.id,
                isVaultAllowed = { it == openFeed.id },
                mayPersist = { it == openFeed.id },
            )
        }
        assertEquals(afterWarmCalls + 1, server.requests.count { it.second.substringBefore('?') == "/api/feeds/digest" })

        // Cold-restart RAM clear (keeping disk) restores cached summaries from disk on next hydration.
        FeedInteractionsStore.clear(accId, forgetDisk = false)
        assertNull(FeedInteractionsStore.cardAiOf(accId, "c-open-1"))
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                accountId = accId,
                api = model!!.api,
                vaultId = openFeed.id,
                isVaultAllowed = { it == openFeed.id },
                mayPersist = { it == openFeed.id },
            )
        }
        assertNotNull(FeedInteractionsStore.cardAiOf(accId, "c-open-1"))

        // Language switch invalidates the 30s TTL immediately, drops stale-language summaries from RAM & disk,
        // and sends `lang` query param on /api/feeds/digest for Auto-language users.
        FeedInteractionsStore.updateProfile(accId, FeedInteractionsStore.profileOf(accId).copy(lang = "zh-Hant"))
        assertNull(FeedInteractionsStore.cardAiOf(accId, "c-open-1"))
        val afterLangSwitchPrefs = context.getSharedPreferences("feed_digest_cache", Context.MODE_PRIVATE)
            .getString("cache:$accId", null).orEmpty()
        assertFalse("Stale English summary must be stripped from disk cache after switching to zh-Hant", afterLangSwitchPrefs.contains("Cached SWR detail"))
        assertTrue("Persisted profile.lang must update to zh-Hant", afterLangSwitchPrefs.contains("zh-Hant"))
        val beforeLangRefetch = server.requests.count { it.second.substringBefore('?') == "/api/feeds/digest" }
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                accountId = accId,
                api = model!!.api,
                vaultId = openFeed.id,
                isVaultAllowed = { it == openFeed.id },
                mayPersist = { it == openFeed.id },
            )
        }
        val digestReqs = server.requests.filter { it.second.substringBefore('?') == "/api/feeds/digest" }
        assertEquals(beforeLangRefetch + 1, digestReqs.size)
        assertTrue("Expected /api/feeds/digest request to include fallback lang param", digestReqs.last().second.contains("lang="))

        // Cold-boot prunePersistedScopes removes scopes no longer in allowedVaultIds.
        FeedInteractionsStore.prunePersistedScopes(accId, emptySet())
        val prunedPrefs = context.getSharedPreferences("feed_digest_cache", Context.MODE_PRIVATE)
            .getString("cache:$accId", null).orEmpty()
        assertFalse("Pruned vault must be removed from disk cache", prunedPrefs.contains(openFeed.id))

        // Re-seed & verify evictVaults scrubs BOTH RAM and disk so a subsequent RAM clear cannot resurrect it.
        fakeNow += 40_000L
        runBlocking {
            FeedInteractionsStore.ensureHydrated(
                accountId = accId,
                api = model!!.api,
                vaultId = openFeed.id,
                isVaultAllowed = { it == openFeed.id },
                mayPersist = { it == openFeed.id },
            )
        }
        FeedInteractionsStore.evictVaults(accId, setOf(openFeed.id))
        assertNull(FeedInteractionsStore.cardAiOf(accId, "c-open-1"))
        val rawPrefs = context.getSharedPreferences("feed_digest_cache", Context.MODE_PRIVATE)
            .getString("cache:$accId", null).orEmpty()
        assertFalse("Evicted vault must be scrubbed from disk cache", rawPrefs.contains(openFeed.id))
    }

    @Test
    fun spaceScopedTrailIsolatesBackWithinActiveSpaceAndNeverJumpsAcrossSpaces() {
        val spaceA = Page.Journal(StreamFilter(vaultId = "v-a"))
        val postA1 = Page.FeedPost(cardId = "p-1", vaultId = "v-a")
        val postA2 = Page.FeedPost(cardId = "p-2", vaultId = "v-a")
        val settingsA = Page.SpaceSettings("v-a")
        val spaceB = Page.Journal(StreamFilter(vaultId = "v-b"))
        val tagView = Page.Journal(StreamFilter(tagId = "t-work"))

        // Within Space A: Space A -> Post 1 -> Quoted Post 2 builds intra-space trail.
        val t1 = trailAfter(emptyList(), spaceA, postA1)
        assertEquals(listOf(spaceA), t1)
        val t2 = trailAfter(t1, postA1, postA2)
        assertEquals(listOf(spaceA, postA1), t2)

        // Space A -> SpaceSettings(A) preserves Space A on trail.
        assertEquals(listOf(spaceA), trailAfter(emptyList(), spaceA, settingsA))

        // Returning to a Space root from a sub-page (via TopBar fallback or sidebar tap) clears trail
        // so pressing Back from the Space root never loops back into the sub-page.
        assertEquals(emptyList<Page>(), trailAfter(t1, postA1, spaceA))
        assertEquals(emptyList<Page>(), trailAfter(emptyList(), postA1, spaceA))
        assertEquals(emptyList<Page>(), trailAfter(listOf(spaceA), settingsA, spaceA))

        // Switching from Post 2 in Space A directly to Space B resets trail (no cross-space Back jump!).
        assertEquals(emptyList<Page>(), trailAfter(t2, postA2, spaceB))
        assertEquals(emptyList<Page>(), trailAfter(listOf(spaceA), spaceA, spaceB))

        // Jumping from Space A to a `#tag` pill keeps Space A on trail so Back returns cleanly.
        assertEquals(listOf(spaceA), trailAfter(emptyList(), spaceA, tagView))

        // Switching from Space A to a top-level cross-space view (Search/Settings) clears trail.
        assertEquals(emptyList<Page>(), trailAfter(t1, postA1, Page.Search))
        assertEquals(emptyList<Page>(), trailAfter(emptyList(), spaceA, Page.Settings))
    }

    @OptIn(ExperimentalLayoutApi::class)
    @Test
    fun cropAspectPresetsWrapCleanlyWithinTabletPanelWidth() {
        val labels = listOf("Crop", "Free", "Original", "1:1", "4:3", "3:2", "16:9", "3:4")
        composeRule.setContent {
            NotesTheme(syncActivityBars = false) {
                Box(Modifier.width(340.dp)) {
                    FlowRow(
                        Modifier.padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (lbl in labels) {
                            Text(lbl, modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp))
                        }
                    }
                }
            }
        }
        composeRule.waitForIdle()
        val maxRightPx = with(composeRule.density) { 340.dp.toPx() }
        for (lbl in labels) {
            val node = composeRule.onNodeWithText(lbl).assertIsDisplayed().fetchSemanticsNode()
            assertTrue(
                "Chip '$lbl' clipped past 340dp right edge (${node.boundsInRoot.right} > $maxRightPx)",
                node.boundsInRoot.right <= maxRightPx + 1f,
            )
        }
    }
}
