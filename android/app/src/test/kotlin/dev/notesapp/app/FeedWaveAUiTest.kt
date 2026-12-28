package dev.notesapp.app

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import dev.notesapp.core.CardFeedSource
import dev.notesapp.core.DcardComment
import dev.notesapp.core.DcardQuotedPost
import dev.notesapp.core.DcardSubComment
import dev.notesapp.core.PttComment
import dev.notesapp.core.PttCommentsResponse
import dev.notesapp.core.ShortMediaResolveResponse
import dev.notesapp.core.SpaceFeedSettings
import dev.notesapp.core.StreamFilter
import dev.notesapp.core.Vault
import dev.notesapp.core.VaultChatSettings
import dev.notesapp.core.j
import dev.notesapp.core.jarr
import dev.notesapp.core.jobj
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class, qualifiers = "w411dp-h891dp")
class FeedWaveAUiTest {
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
    fun sidebarFeedsTabSeparatesFeedSpacesFromPersonal() {
        val feedVault = Vault(
            id = "v-ptt",
            name = "PTT Tech",
            owner_id = server.account.id,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        val sharedVault = Vault(
            id = "v-team",
            name = "Team Chat",
            owner_id = server.account.id,
            created_at = 2_000L,
            members = 2,
        )
        server.vaults.add(feedVault)
        server.vaults.add(sharedVault)

        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.Journal()

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Built-in Feeds tab appears and narrows spaces to Feed Spaces only
        composeRule.onNodeWithText("Feeds").assertIsDisplayed().performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("PTT Tech").assertIsDisplayed()
        composeRule.onAllNodesWithText("Personal").assertCountEquals(1) // only the folder pill, not the space row in Feeds

        // Switching to Personal tab excludes Feed Spaces
        composeRule.onNodeWithText("Personal").performClick()
        composeRule.waitForIdle()
        composeRule.onAllNodesWithText("PTT Tech").assertCountEquals(0)
        composeRule.onNodeWithText("Quick notes").assertIsDisplayed()
    }

    @Test
    fun groupedSpaceSettingsHubNavigatesFeedsReaderAndManagesSources() {
        val feedVault = Vault(
            id = "v-feeds",
            name = "Newsroom",
            owner_id = server.account.id,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)
        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.SpaceSettings(feedVault.id)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Grouped hub shows all 3 groups and rows
        composeRule.onNodeWithText("Feeds").assertIsDisplayed()
        composeRule.onNodeWithText("Sources & sync").assertIsDisplayed()
        composeRule.onNodeWithText("Reader").assertIsDisplayed()
        composeRule.onNodeWithText("Feed algorithm").assertIsDisplayed()
        composeRule.onNodeWithText("General").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("People & sharing").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Privacy & AI").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Just for you").performScrollTo().assertIsDisplayed()

        // Open Sources & sync -> add Push bridge -> reveals token -> rotate token -> pause
        composeRule.onNodeWithText("Sources & sync").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("+ Add feed source").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("+ Add feed source").performClick()
        composeRule.onNodeWithText("Advanced / Import").performClick()
        composeRule.onNodeWithText("Create bridge").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Copy token").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Done").performScrollTo().performClick()
        composeRule.onNodeWithText("Pause").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Resume").fetchSemanticsNodes().isNotEmpty()
        }

        // Clear feed posts stops after 1 call when hasMore == false (return@repeat regression)
        composeRule.onNodeWithText("Clear feed posts…").performScrollTo().performClick()
        composeRule.onNodeWithText("Clear posts").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            server.requests.any { it.second.endsWith("/feeds/clear") }
        }
        composeRule.waitForIdle()
        assertEquals(1, server.requests.count { it.second.endsWith("/feeds/clear") })

        // Go back to hub and open Reader -> toggle Calm mode -> persisted via PATCH /api/vaults/:id
        composeRule.onNodeWithContentDescription("Back").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Reader").performScrollTo().performClick()
        composeRule.onNodeWithText("Calm mode").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            server.vaults.firstOrNull { it.id == feedVault.id }?.chat?.feed?.calmMode == true
        }
        assertTrue(server.vaults.first { it.id == feedVault.id }.chat?.feed?.calmMode == true)
        composeRule.onNodeWithText("Soft-mute keywords (comma-separated)").performScrollTo()
        composeRule.onNodeWithText("spoilers, giveaway, promo").performScrollTo().performTextInput("spoiler, Giveaway，spoiler")
        // Pressed by its action: the last message still covers it, as time stands still here.
        composeRule.onNodeWithText("Save mufflers").performSemanticsAction(SemanticsActions.OnClick)
        NotesUiTestEnv.waitUntilUi(composeRule) { savedFeed(feedVault.id)?.mutedKeywords == listOf("spoiler", "Giveaway") }
        assertTrue(savedFeed(feedVault.id)?.calmMode == true)
    }

    private fun savedFeed(id: String) = model.vault(id)?.chat?.feed

    @Test
    fun followsDcardBoardsAndKeepsTheSpacesOtherSettings() {
        val space = Vault(
            id = "v-dc", name = "Dcard", owner_id = server.account.id, created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, mutedKeywords = listOf("spoiler"), dcardHotPrefetchLimit = 10)),
        )
        server.vaults.add(space)
        model = NotesUiTestEnv.createModel(context, server)
        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Column(Modifier.verticalScroll(rememberScrollState())) { model.vault(space.id)?.let { FeedSourcesSection(it) } }
                }
            }
        }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("+ Add feed source").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("+ Add feed source").performClick()
        composeRule.onNodeWithText("Dcard").performClick()
        composeRule.onNodeWithText("股票").performScrollTo().performClick()
        val typed = "Another board’s name or URL (e.g. photography)"
        composeRule.onNodeWithText(typed).performScrollTo().performTextInput("not a board!")
        composeRule.onNodeWithText("Create bridge").performScrollTo().performClick()
        composeRule.onNodeWithText("“board!” isn’t a valid", substring = true).assertExists()
        assertTrue(savedFeed(space.id)?.dcardBoards.isNullOrEmpty())

        composeRule.onNodeWithText("not a board!").performTextReplacement("photography")
        composeRule.onNodeWithText("Create bridge").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { savedFeed(space.id)?.dcardBoards == listOf("stock", "photography") }
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Save Dcard settings").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Slow click · Top 10 visible").assertExists()
        composeRule.onNodeWithText("科技業").performScrollTo().performClick()
        composeRule.onNodeWithText("Save Dcard settings").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) { savedFeed(space.id)?.dcardBoards == listOf("stock", "photography", "tech_job") }
        val kept = savedFeed(space.id)
        assertEquals(10, kept?.dcardHotPrefetchLimit)
        assertEquals(listOf("spoiler"), kept?.mutedKeywords)
    }

    @Test
    fun feedSpaceThreadsCardsAndFullPageDcardDetailWithCommentsAndShortMedia() {
        val feedVault = Vault(
            id = "v-dcard",
            name = "Taiwan Feeds",
            owner_id = server.account.id,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true, mutedKeywords = listOf("spoiler"))),
        )
        server.vaults.add(feedVault)

        val dcardFeed = CardFeedSource(
            platform = "dcard",
            source = "Dcard 科技業",
            author = "軟體工程師 @swe_tw",
            url = "https://www.dcard.tw/f/tech_job/p/255999001",
            externalId = "dcard:255999001",
            dcardForum = "tech_job",
            dcardForumName = "科技業",
            dcardLikeCount = 650,
            dcardCommentCount = 24,
            dcardCollectionCount = 40,
            dcardImpressions = 1_500_000L,
            dcardImpressionLabel = "150萬次曝光",
            dcardAuthorGender = "M",
            dcardTopics = listOf("面試", "轉職"),
            dcardQuotedPosts = listOf(
                DcardQuotedPost(
                    postId = "255888000",
                    url = "https://www.dcard.tw/f/tech_job/p/255888000",
                    title = "前篇薪資分享",
                    forum = "tech_job",
                ),
            ),
            dcardComments = listOf(
                DcardComment(
                    floor = 1,
                    author = "匿名",
                    content = "很實用的分享",
                    likeCount = 2,
                ),
                DcardComment(
                    floor = 2,
                    author = "原PO",
                    content = "置頂補充連結",
                    isHost = true,
                    isPinned = true,
                    likeCount = 30,
                    subCommentCount = 1,
                    subComments = listOf(
                        DcardSubComment(
                            subFloor = 1,
                            author = "小美 @mei",
                            content = "請問準備多久？",
                            gender = "F",
                            authorKey = "persona:mei",
                        ),
                    ),
                ),
                DcardComment(
                    floor = 3,
                    author = "大明 @ming",
                    content = "這篇值得收藏",
                    isPopular = true,
                    likeCount = 88,
                    authorKey = "persona:ming",
                ),
            ),
        )
        val dcardPayload = jobj(
            "type" to j("note"),
            "title" to j("2026 科技業轉職心得"),
            "createdAt" to j(System.currentTimeMillis() - 3_600_000L),
            "tags" to jarr(emptyList()),
            "content" to jobj(
                "type" to j("doc"),
                "content" to jarr(
                    listOf(
                        jobj(
                            "type" to j("paragraph"),
                            "content" to jarr(
                                listOf(
                                    jobj("type" to j("text"), "text" to j("整理了面試準備重點：https://lurl.cc/Demo99")),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            "feed" to dcardFeed.json,
        ).toString()
        server.putRecord("c-dcard-1", feedVault.id, dcardPayload)

        val mutedPayload = jobj(
            "type" to j("note"),
            "title" to j("Major spoiler alert"),
            "createdAt" to j(System.currentTimeMillis() - 7_200_000L),
            "tags" to jarr(emptyList()),
            "content" to jobj("type" to j("doc")),
            "feed" to CardFeedSource(platform = "ptt", pttBoard = "C_Chat", author = "user1").json,
        ).toString()
        server.putRecord("c-muted-1", feedVault.id, mutedPayload)

        server.shortMediaHandler = { url, pwd, _ ->
            if (pwd == "1221") {
                ShortMediaResolveResponse(status = "ok", url = url, host = "lurl.cc", title = "Interview Notes", unlockedWith = "1221")
            } else {
                ShortMediaResolveResponse(status = "password_required", url = url, host = "lurl.cc", passwordProtected = true)
            }
        }

        model = NotesUiTestEnv.createModel(context, server)
        model.page = Page.forSpace(feedVault, locked = false)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }
        composeRule.waitForIdle()

        // Feed Space defaults to Newest sort, renders Threads-style card with 紫爆 badge and muffled row
        assertEquals(StreamFilter.Sort.Newest, (model.page as Page.Journal).filter.sort)
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("2026 科技業轉職心得").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("2026 科技業轉職心得").assertIsDisplayed()
        composeRule.onNodeWithText("紫爆 150萬").assertIsDisplayed()
        composeRule.onNodeWithText("Muted (spoiler)", substring = true).assertIsDisplayed()

        // Single tap opens Full-Page Feed Post Detail
        composeRule.onNodeWithText("2026 科技業轉職心得").performClick()
        composeRule.waitForIdle()
        assertTrue(model.page is Page.FeedPost)
        assertTrue("c-dcard-1" in model.readFeedIds)

        // Quoted post, Dcard sections (Pinned by OP -> Popular comments -> All comments), nested B2-1 reply
        composeRule.onNodeWithText("前篇薪資分享").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Pinned by OP").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Popular comments").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("B2-1").performScrollTo().assertIsDisplayed()

        // Short-media password_required -> manual unlock with "1221"
        composeRule.onNodeWithText("Unlock").performScrollTo()
        composeRule.onNode(
            hasSetTextAction() and androidx.compose.ui.test.hasText("Enter password (e.g. 1221)"),
        ).performTextInput("1221")
        composeRule.onNodeWithText("Unlock").performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Unlocked · 1221").fetchSemanticsNodes().isNotEmpty()
        }

        // Dcard AI summary
        composeRule.onNodeWithText("Summarize").performScrollTo().performClick()
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Most commenters agree on the core takeaway.").fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun pttPostDetailReflowToggleAndMergedComments() {
        val feedVault = Vault(
            id = "v-ptt-2",
            name = "PTT Soft_Job",
            owner_id = server.account.id,
            created_at = 2_000L,
            chat = VaultChatSettings(feed = SpaceFeedSettings(enabled = true)),
        )
        server.vaults.add(feedVault)

        val longLine = "這是一段很長的批踢踢文章內容用來測試八十欄自動重排與原始斷行切換功能"
        val pttPayload = jobj(
            "type" to j("note"),
            "title" to j("[請益] Android 開發心得"),
            "createdAt" to j(System.currentTimeMillis() - 600_000L),
            "tags" to jarr(emptyList()),
            "content" to jobj(
                "type" to j("doc"),
                "content" to jarr(
                    listOf(
                        jobj(
                            "type" to j("paragraph"),
                            "content" to jarr(
                                listOf(
                                    jobj(
                                        "type" to j("text"),
                                        "text" to j(longLine),
                                        "marks" to jarr(listOf(jobj("type" to j("pttStyle"), "attrs" to jobj("fg" to j("f3"), "hl" to j(true))))),
                                    ),
                                    jobj("type" to j("hardBreak")),
                                    jobj("type" to j("text"), "text" to j("接續內容")),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            "feed" to CardFeedSource(
                platform = "ptt",
                pttBoard = "Soft_Job",
                pttPushLabel = "爆",
                pttPushScore = 100,
                author = "op_dev (OP)",
                url = "https://www.ptt.cc/bbs/Soft_Job/M.1700000000.A.001.html",
            ).json,
        ).toString()
        server.putRecord("c-ptt-1", feedVault.id, pttPayload)
        server.pttCommentsByCard["c-ptt-1"] = PttCommentsResponse(
            board = "Soft_Job",
            articleId = "M.1700000000.A.001",
            url = "https://www.ptt.cc/bbs/Soft_Job/M.1700000000.A.001.html",
            authorId = "op_dev",
            pushCount = 1,
            arrowCount = 1,
            netScore = 1,
            pushLabel = "1",
            comments = listOf(
                PttComment(tag = "推", userId = "alice", content = "寫得非常詳細很長很長很長很長很長很長很長很長", time = "12/21 10:00"),
                PttComment(tag = "→", userId = "alice", content = "補充推一個", time = "12/21 10:00"),
            ),
        )

        model = NotesUiTestEnv.createModel(context, server)
        NotesUiTestEnv.waitUntil { model.card("c-ptt-1") != null }
        model.page = Page.FeedPost("c-ptt-1", feedVault.id)

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    Root()
                }
            }
        }

        // Reflowed by default -> joined without newline
        composeRule.onNodeWithText("${longLine}接續內容").performScrollTo().assertIsDisplayed()

        // One person's lines in a row are one comment
        NotesUiTestEnv.waitUntilUi(composeRule) {
            composeRule.onAllNodesWithText("Comments (2)").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("alice").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Filter").assertDoesNotExist()

        // Toggle "Original line breaks" in overflow menu -> restores newline
        composeRule.onNodeWithContentDescription("More options").performClick()
        composeRule.onNodeWithText("Original line breaks").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("${longLine}\n接續內容").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun shortMediaCardFailsClosedWithoutServerCallWhenPreviewDisallowed() {
        model = NotesUiTestEnv.createModel(context, server)
        val match = dev.notesapp.core.ShortMediaLink.parse("https://lurl.cc/Secret99")!!

        composeRule.setContent {
            NotesTheme {
                CompositionLocalProvider(LocalModel provides model) {
                    ShortMediaLinkCard(
                        match = match,
                        postCreatedAt = System.currentTimeMillis(),
                        allowServerPreview = false,
                        onOpenPhoto = {},
                    )
                }
            }
        }
        composeRule.waitForIdle()

        composeRule.onNodeWithText("lurl.cc/Secret99").assertIsDisplayed()
        assertTrue(server.requests.none { it.second.contains("resolve-short-media") })
    }
}
